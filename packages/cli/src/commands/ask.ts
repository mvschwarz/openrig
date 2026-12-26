import { randomUUID } from "node:crypto";
import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { resolveIdentitySource } from "./whoami.js";
import { runWake, DEFAULT_WAKE_TIMEOUT_MS, defaultWakeRunner, defaultWakeFileLocator, seatClaudeHomeNote, type WakeRunner } from "../ask-wake.js";

interface NativeWakeReceipt { requestId: string; stage: string; erasedAt?: string; reconciliation?: string; result?: { kind?: string; completion?: string; answer?: string | null } }
/** Where a seat's Claude home comes from, in words. */
const CLAUDE_HOME_SOURCE: Record<string, string> = { member: "the member's env:", rig: "the rig's env:",
  "account-switch": "its account switch", daemon_environment: "the daemon's environment" };

/** The Claude home a seat declares, from the existing runtime-home read. Null when it can't be read, so the wake's report
 *  never fails for it; it waits only for that one read, on the failure path. */
async function readSeatClaudeHome(client: DaemonClient, seat: string): Promise<{ home: string | null; source: string } | null> {
  try {
    const res = await client.get<{ home?: unknown; source?: unknown; variable?: unknown }>(`/api/seat/runtime-home/${encodeURIComponent(seat)}`);
    if (res.status >= 400 || res.data?.variable !== "CLAUDE_CONFIG_DIR") return null;
    const source = typeof res.data.source === "string" ? res.data.source : "";
    return { home: typeof res.data.home === "string" ? res.data.home : null, source: CLAUDE_HOME_SOURCE[source] ?? "its configuration" };
  } catch { return null; }
}

async function askLiveRunner(client: DaemonClient, seat: string, question: string, timeoutMs: number, json: boolean): Promise<boolean> {
  try {
    const view = await client.get<{ inputRoute?: string; nativeInput?: { wake?: boolean }; seat_ref?: string; rig_id?: string; rig_name?: string;
      logical_id?: string; runtime?: string | null; session_status?: string | null; runner?: boolean; error?: unknown }>(`/api/seat/status/${encodeURIComponent(seat)}`);
    const legacyStatus = !("inputRoute" in view.data) && !("error" in view.data)
      && [view.data.seat_ref, view.data.rig_id, view.data.rig_name, view.data.logical_id].every(value => typeof value === "string" && value.length > 0)
      && (typeof view.data.runtime === "string" || view.data.runtime === null)
      && (typeof view.data.session_status === "string" || view.data.session_status === null) && typeof view.data.runner === "boolean";
    if (view.status >= 200 && view.status < 300 && (view.data.inputRoute === "typed" || legacyStatus)) return false;
    if (view.status < 200 || view.status >= 300 || view.data.inputRoute !== "native") throw new Error("Seat input route is unavailable; no wake submitted.");
  } catch (error) {
    if (json) console.log(JSON.stringify({ unavailable: true, error: (error as Error).message }));
    else console.error(`Wake unavailable: ${(error as Error).message}`);
    process.exitCode = 2;
    return true;
  }
  const requestId = `wake-${randomUUID()}`, path = `/api/seat/command/${encodeURIComponent(seat)}`;
  let receipt: NativeWakeReceipt | undefined;
  const matchingReceipt = (value: NativeWakeReceipt) => {
    if (value.requestId !== requestId) throw new Error("Native wake receipt names another request");
    return value;
  };
  const show = (extra: Record<string, unknown> = {}) => {
    if (json) console.log(JSON.stringify({ requestId, ...(receipt ? { receipt } : {}), ...extra }));
    else if (receipt?.result?.completion === "completed" && typeof receipt.result.answer === "string") console.log(receipt.result.answer);
    else console.error(`Native wake ${requestId}: ${String(extra.error ?? (extra.timedOut ? "caller wait timed out; native work remains recorded" : receipt?.result?.completion ?? receipt?.stage ?? "outcome unavailable"))}`);
  };
  try {
    const submitted = await client.post<{ runnerReceipt?: NativeWakeReceipt; error?: string; reason?: string }>(path, { requestId, type: "wake", question });
    if (submitted.data.runnerReceipt) receipt = matchingReceipt(submitted.data.runnerReceipt);
    if (submitted.status >= 400) { show({ error: submitted.data.error ?? submitted.data.reason ?? "native wake refused" }); process.exitCode = 2; return true; }
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (receipt?.reconciliation === "receiver_state_lost") { show({ unavailable: true, error: "native receiver state was lost; outcome remains uncertain" }); process.exitCode = 2; return true; }
      if (receipt?.erasedAt) { show({ unavailable: true, error: "native request content was erased" }); process.exitCode = 2; return true; }
      if (receipt && ["completed", "rejected"].includes(receipt.stage)) {
        show(); if (receipt.result?.kind !== "wake" || receipt.result.completion !== "completed" || typeof receipt.result.answer !== "string") process.exitCode = 2;
        return true;
      }
      if (Date.now() >= deadline) { show({ timedOut: true }); process.exitCode = 2; return true; }
      const lookup = await client.get<{ receipt?: NativeWakeReceipt }>(`${path}?requestId=${encodeURIComponent(requestId)}`);
      if (lookup.status >= 400 || !lookup.data.receipt) throw new Error("Retained native result is unavailable; refresh this request ID");
      receipt = matchingReceipt(lookup.data.receipt);
      if (!["completed", "rejected"].includes(receipt.stage)) await new Promise(resolve => setTimeout(resolve, Math.min(100, Math.max(0, deadline - Date.now()))));
    }
  } catch (error) { show({ unavailable: true, error: (error as Error).message }); process.exitCode = 2; return true; }
}

interface AskRigInfo {
  name: string;
  status: string;
  nodeCount: number;
  runningCount: number;
  uptime: string | null;
}

interface AskSeatEvidence {
  name: string;
  generations: number;
  hits: Array<{ generation: number; text: string }>;
  degraded?: { reason: string; message: string };
  advisory?: string;
}

interface AskSessionEvidence {
  token: string;
  found: boolean;
  path?: string;
  excerpts: string[];
  degraded?: { reason: string; message: string };
  advisory?: string;
}

interface CliKnownTenure {
  generation: number;
  sessionId: number;
  tokenPresent: boolean;
  createdAt: string;
}

type WakeResolution =
  | { resolved: true; token: string; runtime: "claude" | "codex"; sessionId: number }
  | { resolved: false; reason: string; known: CliKnownTenure[] };

/** Parse a --wake seat target with an optional trailing @<generation>. A seat is
 *  `member@rig` (one @); `member@rig@2` means generation 2. Only a purely-numeric
 *  final @-segment is treated as the generation. */
function parseSeatGen(target: string): { seat: string; generation?: number } {
  const parts = target.split("@");
  const last = parts[parts.length - 1]!;
  if (parts.length >= 3 && /^\d+$/.test(last)) {
    return { seat: parts.slice(0, -1).join("@"), generation: Number(last) };
  }
  return { seat: target };
}

interface AskResult {
  question: string;
  rig: AskRigInfo | null;
  evidence: {
    backend: string;
    excerpts: string[];
    chatExcerpts?: string[];
  };
  seat?: AskSeatEvidence;
  session?: AskSessionEvidence;
  insufficient: boolean;
  guidance?: string;
}

/** Largest delay a Node timer honours (2^31-1 ms); execFile's timeout uses one. */
const MAX_WAKE_TIMEOUT_MS = 2_147_483_647;

interface AskCommandDeps extends StatusDeps {
  identityResolver?: typeof resolveIdentitySource;
  wakeRunner?: WakeRunner;
  wakeFileLocator?: (token: string) => { path: string; sizeBytes: number } | null;
}

export function askCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("ask")
    .description("Search rig transcript history with a natural language question")
    .argument("<rig>", "Rig name to search")
    .argument("<question>", "Question to search for in transcripts")
    .option("--json", "JSON output for agents")
    .option("--seat <session-name>", "Scope the search to ONE seat's transcript across every generation that sat in it (cross-generation archaeology)")
    .option("--session <token>", "Search ONE specific session's JSONL by its session token (read-only)")
    .option("--wake <target>", "EXECUTES: explicitly native seats use their live run channel; typed seats or runtime IDs/titles use a one-shot Claude/Codex wake (runtime cost; explicit, never an implicit escalation from search)")
    .option("--runtime <runtime>", "one-shot runtime for typed --wake targets or raw tokens: claude (default) or codex")
    .option("--wake-timeout <seconds>", "bounded wake timeout in seconds (default 180)")
    .addHelpText("after", `
rig ask is one verb for information about the PAST, three ways to reach it:
  1. rig ask <rig> "<q>"                    search the whole rig's transcripts
  2. rig ask <rig> "<q>" --seat <seat>      scope to ONE seat, across every
                                            generation that sat in it (L1, read-only)
  3. rig ask <rig> "<q>" --session <token>  search ONE session's JSONL by
                                            token — "I have the token, find it" (L2, read-only)
  4. rig ask <rig> "<q>" --wake <target>
                                            WAKE the selected native seat's live run
                                            for its dedicated answer, or resume a typed
                                            Claude/Codex target once, back to cold
                                            (L3, EXECUTES)

Wake seat targets must include the rig: member@rig or member@rig@N (1 = newest tenure).
Values without @ go unchanged to the runtime as a session ID or title; a bare member
name is not resolved within <rig>.

Levels 1-2 are read-only archaeology (cheap, safe). Level 3 (--wake) EXECUTES an
agent — the only level with runtime cost. The answer is snapshot testimony:
checked, not believed.

Examples:
  rig ask my-rig "what decisions were made about deployment?"
  rig ask my-rig "what did we decide" --seat dev-planner@my-rig
  rig ask my-rig "SECRET_MARKER" --session 3f2a-...-9c1
  rig ask my-rig "summarize the gateway plan" --wake dev-planner@my-rig
  rig ask my-rig "summarize the previous plan" --wake dev-planner@my-rig@2
  rig ask my-rig "summarize the gateway plan" --wake 3f2a-...-9c1

Exit codes:
  0  Success
  1  Daemon not running, the rig is unknown or ambiguous, or --runtime or
     --wake-timeout is invalid
  2  Failed to fetch data from daemon; the --wake seat has no such tenure or
     no current native wake capability; a typed target isn't Claude/Codex or
     has no resume token; or the wake failed or timed out`);

  const getDeps = (): AskCommandDeps => (depsOverride as AskCommandDeps | undefined) ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd.action(async (rig: string, question: string, opts: { json?: boolean; seat?: string; session?: string; wake?: string; runtime?: string; wakeTimeout?: string }) => {
    const deps = getDeps();

    // L3 — WAKE: EXECUTES. An explicitly native seat uses its live run channel;
    // typed seats resolve through the daemon and raw tokens wake CLI-locally. Explicit
    // --wake only — never an implicit escalation from a failed L1/L2 search, and
    // an unresolvable seat REFUSES with teaching (never a guessed wake).
    if (opts.wake) {
      const target = opts.wake;
      // execFile throws on a NaN, infinite or fractional timeout, and Node timers run a
      // delay above 2^31-1 ms after 1ms, so validate the milliseconds before any call.
      const timeoutMs = opts.wakeTimeout ? Math.round(Math.max(1, Number(opts.wakeTimeout)) * 1000) : undefined;
      if (timeoutMs !== undefined && !(timeoutMs <= MAX_WAKE_TIMEOUT_MS)) {
        console.error(`--wake-timeout must be a number of seconds from 1 to ${Math.floor(MAX_WAKE_TIMEOUT_MS / 1000)}; got '${opts.wakeTimeout}'`);
        process.exitCode = 1;
        return;
      }

      let token = target;
      let runtime = opts.runtime ?? "claude";
      let seatClient: DaemonClient | undefined;
      let seatRef: string | undefined;

      if (target.includes("@")) {
        const status = await getDaemonStatus(deps.lifecycleDeps);
        // B8-1b chokepoint (missed-site fix): the shared guard renders the epistemic
        // 3-part; the wake-specific escape hatch rides as a supplementary tip.
        if (!daemonStatusGuard(status)) {
          console.error("  tip: seat resolution needs the daemon — or pass a raw session token to --wake.");
          return;
        }
        const client = deps.clientFactory(getDaemonUrl(status));
        const { seat, generation } = parseSeatGen(target);
        if (generation === undefined && await askLiveRunner(client, seat, question, timeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS, opts.json ?? false)) return;
        const res = await client.post<WakeResolution>("/api/wake-resolve", { seat, generation });
        if (res.status >= 400) {
          console.error(`Failed to resolve seat (HTTP ${res.status}). Check daemon status with: rig status`);
          process.exitCode = 2;
          return;
        }
        const resolution = res.data;
        if (!resolution.resolved) {
          console.error(resolution.reason);
          if (resolution.known && resolution.known.length > 0) {
            console.error("Known tenures for this seat (newest first):");
            for (const t of resolution.known) {
              console.error(`  gen ${t.generation}: session ${t.sessionId}${t.tokenPresent ? "" : " (no resume token)"}  ${t.createdAt}`);
            }
          }
          process.exitCode = 2;
          return;
        }
        token = resolution.token;
        runtime = resolution.runtime;
        seatClient = client;
        seatRef = seat;
      }

      if (runtime === "claude-code") runtime = "claude";
      if (runtime !== "claude" && runtime !== "codex") {
        console.error(`Wake runtime '${runtime || "unknown"}' is not supported. Supported runtimes are claude and codex.`);
        process.exitCode = 1;
        return;
      }

      const runner = deps.wakeRunner ?? defaultWakeRunner;
      const fileLocator = deps.wakeFileLocator ?? defaultWakeFileLocator;
      const outcome = await runWake({ runner, fileLocator }, { question, token, runtime, timeoutMs });
      // A seat-resolved Claude wake that didn't answer: a seat with its own Claude home keeps its sessions there, which
      // this shell's `claude` doesn't read. Say so with the exact variable; nothing is chosen for the person.
      if ((outcome.timedOut || outcome.failed) && runtime === "claude" && seatClient && seatRef) {
        const note = seatClaudeHomeNote(await readSeatClaudeHome(seatClient, seatRef), process.env.CLAUDE_CONFIG_DIR || undefined);
        if (note) outcome.message = `${outcome.message} ${note}`;
      }

      if (opts.json) {
        console.log(JSON.stringify(outcome));
        if (outcome.timedOut || outcome.failed) process.exitCode = 2;
        return;
      }
      if (outcome.advisory) console.log(`⚠ ${outcome.advisory}`);
      if (outcome.timedOut || outcome.failed) {
        console.error(outcome.message);
        process.exitCode = 2;
        return;
      }
      console.log(`Woke ${runtime} session ${target} — snapshot answer (checked, not believed):`);
      console.log("");
      console.log(outcome.answer && outcome.answer.length > 0 ? outcome.answer : "(no answer returned)");
      return;
    }

    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return;

    const client = deps.clientFactory(getDaemonUrl(status));
    const identity = (deps.identityResolver ?? resolveIdentitySource)({});
    const res = await client.post<AskResult>("/api/ask", {
      rig,
      question,
      nodeId: identity?.nodeId,
      sessionName: identity?.sessionName,
      seat: opts.seat,
      session: opts.session,
    });

    if (res.status >= 400) {
      console.error(`Failed to query rig (HTTP ${res.status}). Check daemon status with: rig status`);
      process.exitCode = 2;
      return;
    }

    const result = res.data;
    // The daemon answers rig: null only when the rig name matched no rig or
    // more than one. Exit 1 like rig send/transcript/release do for a missing
    // target, so a script or agent can tell a mistyped rig from "no matches".
    if (!result.rig) process.exitCode = 1;

    if (opts.json) {
      console.log(JSON.stringify(result));
      return;
    }

    // Human-readable output
    console.log(`Question: ${result.question}`);
    console.log("");

    if (result.rig) {
      console.log(`Rig: ${result.rig.name}  [${result.rig.status}]  ${result.rig.runningCount}/${result.rig.nodeCount} nodes  uptime: ${result.rig.uptime ?? "—"}`);
    } else {
      console.log(`Rig: ${rig}  [not found]`);
    }

    if (result.seat) {
      console.log(`Seat: ${result.seat.name}  (${result.seat.generations} generation(s) searched)`);
      if (result.seat.advisory) {
        console.log(`  ⚠ ${result.seat.advisory}`);
      }
    }

    if (result.session) {
      const loc = result.session.found ? (result.session.path ?? "found") : "not found";
      console.log(`Session: ${result.session.token}  [${loc}]`);
      if (result.session.advisory) {
        console.log(`  ⚠ ${result.session.advisory}`);
      }
    }

    console.log(`Search: ${result.evidence.backend}`);
    console.log("");

    if (result.guidance) {
      console.log(result.guidance);
      console.log("");
    }

    if (result.evidence.excerpts.length > 0) {
      const heading = result.evidence.backend === "structured"
        ? `Structured Answer (${result.evidence.excerpts.length} items):`
        : `Transcript Evidence (${result.evidence.excerpts.length} matches):`;
      console.log(heading);
      for (const excerpt of result.evidence.excerpts) {
        console.log(`  - ${excerpt}`);
      }
    }

    if (result.evidence.chatExcerpts && result.evidence.chatExcerpts.length > 0) {
      if (result.evidence.excerpts.length > 0) {
        console.log("");
      }
      console.log(`Chat Evidence (${result.evidence.chatExcerpts.length} matches):`);
      for (const excerpt of result.evidence.chatExcerpts) {
        console.log(`  - ${excerpt}`);
      }
    }

    if (
      result.evidence.excerpts.length === 0 &&
      (!result.evidence.chatExcerpts || result.evidence.chatExcerpts.length === 0) &&
      !result.guidance
    ) {
      console.log("No transcript evidence found.");
    }
  });

  return cmd;
}
