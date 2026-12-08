/**
 * #3766 fleet form of `rig seat restart`: plan this daemon's Claude Code seats in bulk, apply the plan's digest, follow
 * the run, cancel it. The daemon owns the run; this only asks for it and follows it, so Ctrl-C or a dropped connection
 * ends the following, never the run.
 */
import { requestMayHaveArrived, type DaemonClient } from "../client.js";

export interface FleetCliOptions {
  rig?: string[];
  allRigs?: boolean;
  runtime?: string;
  waitForIdle?: string;
  apply?: string;
  cancel?: string;
  /** The read-only preview flag. The permission hook allows a command carrying it, so it never acts here. */
  plan?: boolean;
  follow?: string;
  detach?: boolean;
  reason?: string;
  operator?: string;
  json?: boolean;
}

export interface FleetCliContext {
  client: DaemonClient;
  /** The seat running this command (`OPENRIG_SESSION_NAME`), left out of the plan by default. */
  caller: string | null;
  /** Poll interval while following; tests shorten it. */
  pollMs?: number;
  /** Ends the following on Ctrl-C; tests pass their own signal. */
  signal?: AbortSignal;
}

type Json = Record<string, unknown>;
type Row = { seat: string; rigName: string; verdict: string; reasons: string[]; unknown: string[]; refusal: { code: string; message: string } | null;
  versions: { runningBefore: string | null; target: string | null } | null; activity: { state: string } | null; readiness: { state: string } | null;
  childProcesses: Array<{ name: string }>; singleSeatCommand: string | null;
  lastRestart?: { outcome: string; finishedAt: string; fleetRun?: string } | null };
type Result = { seat: string; kind: string; detail: string; versions?: { runningBefore: string | null; target: string | null; observedAfter: string | null };
  verify?: { cutover: string; conversation: string } | null; recovery?: { step?: string; command?: string } };

const OK_KINDS = new Set(["restarted", "nothing_to_change", "not_running", "not_included"]);
const PLAN_TIMEOUT_MS = 300_000;

function fail(opts: FleetCliOptions, error: Json, code = 1): void {
  if (opts.json) console.log(JSON.stringify(error, null, 2));
  else {
    console.error(String(error["message"]));
    if (error["guidance"]) console.error(String(error["guidance"]));
  }
  process.exitCode = code;
}

function selection(opts: FleetCliOptions, caller: string | null): Json {
  const wait = opts.waitForIdle === undefined ? null : Number(opts.waitForIdle);
  return { rigs: opts.rig ?? [], allRigs: opts.allRigs === true, ...(opts.runtime ? { runtime: opts.runtime } : {}),
    ...(caller ? { caller } : {}), ...(wait !== null ? { waitForIdle: wait } : {}) };
}

/** `rig seat restart --rig <rig> | --all-rigs --keep-conversation [...]` */
export async function runFleetRestart(opts: FleetCliOptions, ctx: FleetCliContext): Promise<void> {
  const modes = [opts.apply !== undefined, opts.cancel !== undefined, opts.follow !== undefined].filter(Boolean).length;
  if (modes > 1) return fail(opts, { ok: false, code: "invalid_options", message: "--apply, --cancel and --follow are separate steps; pass one." });
  if (opts.plan && (opts.apply !== undefined || opts.cancel !== undefined)) {
    return fail(opts, { ok: false, code: "invalid_options", message: "--plan only previews; --apply and --cancel act. Pass one." });
  }
  if (opts.detach && opts.apply === undefined) {
    return fail(opts, { ok: false, code: "invalid_options", message: "--detach goes with --apply: it returns the run's handle without following it." });
  }
  // A safe integer too: a larger one isn't exact, and one past a double's range is Infinity, which JSON sends as null (no wait).
  if (opts.waitForIdle !== undefined && !(/^[1-9]\d*$/.test(opts.waitForIdle) && Number.isSafeInteger(Number(opts.waitForIdle)))) {
    return fail(opts, { ok: false, code: "invalid_wait", message: "--wait-for-idle takes a whole number of seconds above 0." });
  }
  // A blank handle would reach the daemon as no handle, which cancels whichever run is active: the CLI names its run.
  if (opts.cancel !== undefined && !opts.cancel.trim()) {
    return fail(opts, { ok: false, code: "invalid_options", message: "--cancel takes the run's handle (fleet-…), as the apply printed it." });
  }
  if (opts.cancel !== undefined) return cancel(opts, ctx);
  if (opts.follow !== undefined) return follow(opts, ctx, opts.follow);
  if (!opts.allRigs && !(opts.rig?.length)) {
    return fail(opts, { ok: false, code: "no_rigs_selected", message: "Name the rigs to restart (--rig <rig>, repeatable) or pass --all-rigs." });
  }
  if (opts.apply !== undefined) return apply(opts, ctx);
  const res = await ctx.client.post<Json>("/api/seat/restart-fleet-plan", selection(opts, ctx.caller), { timeoutMs: PLAN_TIMEOUT_MS });
  if (res.status >= 400) return fail(opts, res.data, res.status >= 500 ? 2 : 1);
  const plan = res.data["plan"] as Json;
  if (opts.json) { console.log(JSON.stringify(res.data, null, 2)); return; }
  printPlan(plan);
}

function printPlan(plan: Json): void {
  console.log(`Fleet restart plan, digest ${String(plan["digest"])}: ${String(plan["selection"])}. Nothing was stopped or restarted.`);
  const rows = plan["rows"] as Row[];
  if (rows.length === 0) console.log("  (no Claude Code seats)");
  for (const row of rows) {
    const what = row.verdict === "would_restart"
      ? `would restart: ${[...row.reasons, ...row.unknown].join("; ") || "a change"}`
      : row.verdict === "nothing_to_change" ? "nothing to change"
      : row.verdict === "not_running" ? `not running (${row.refusal?.code}): its next launch uses the installed version`
      : row.verdict === "not_included" ? `not included: runs this command; on its own: ${row.singleSeatCommand}`
      : `refused, ${row.refusal?.code}: ${row.refusal?.message}`;
    const context = [
      row.activity ? `activity ${row.activity.state}` : null,
      row.readiness ? `readiness ${row.readiness.state}` : null,
      row.childProcesses.length ? `${row.childProcesses.length} child process(es)` : null,
      row.lastRestart ? `last restart ${row.lastRestart.outcome}${row.lastRestart.fleetRun ? ` in run ${row.lastRestart.fleetRun}` : ""}` : null,
    ].filter(Boolean).join(", ");
    console.log(`  ${row.rigName}  ${row.seat}  ${what}${context ? `  [${context}]` : ""}`);
  }
  const caller = plan["caller"] as { note: string } | null;
  if (caller) console.log(caller.note);
  for (const note of plan["notes"] as string[]) console.log(`- ${note}`);
  for (const run of (plan["runs"] as Array<{ handle: string; state: string; current: { seat: string; doing: string } | null }>) ?? []) {
    console.log(`Run ${run.handle} is ${run.state}${run.current?.seat ? `: ${run.current.seat}, ${run.current.doing}` : ""}. Follow it: rig seat restart --follow ${run.handle}`);
  }
  console.log(`To run exactly this plan: ${String(plan["suggestedApply"])}`);
  if (!plan["waitForIdle"]) console.log(`To restart only seats confirmed idle, plan again with --wait-for-idle 1800 (one deadline for the whole run).`);
}

async function apply(opts: FleetCliOptions, ctx: FleetCliContext): Promise<void> {
  if (!opts.reason?.trim()) {
    return fail(opts, { ok: false, code: "missing_reason", message: "A fleet restart requires --reason; without --apply the command only plans." });
  }
  let res;
  try {
    res = await ctx.client.post<Json>("/api/seat/restart-fleet", { ...selection(opts, ctx.caller), digest: opts.apply, reason: opts.reason,
      ...(opts.operator ? { operator: opts.operator } : {}) }, { timeoutMs: 30_000 });
  } catch (err) {
    if (!requestMayHaveArrived(err)) throw err;
    return lostReply(opts, ctx);
  }
  if (res.status >= 400) return fail(opts, res.data, res.status >= 500 ? 2 : 1);
  const run = res.data["run"] as Json;
  if (!opts.json) {
    console.log(res.data["following"]
      ? `This plan's run ${String(run["handle"])} was already accepted; following it.`
      : `Accepted as run ${String(run["handle"])}${run["state"] === "waiting" ? `: ${String(run["message"])}` : "."}`);
    console.log(followHints(String(run["handle"])));
  }
  if (opts.detach) {
    if (opts.json) console.log(JSON.stringify(res.data, null, 2));
    return;
  }
  return follow(opts, ctx, String(run["handle"]));
}

function followHints(handle: string): string {
  return `Ctrl-C ends the following, not the run. Follow again: rig seat restart --follow ${handle}. Cancel: rig seat restart --cancel ${handle}.`;
}

/** Maintainer's answer 2: the apply's answer was lost, so it may have been accepted. Ask once, read-only, which runs this
 *  daemon holds, and follow the one for this digest; never apply again. */
async function lostReply(opts: FleetCliOptions, ctx: FleetCliContext): Promise<void> {
  let runs: Array<{ handle: string; digest: string; state: string }> | null = null;
  try {
    const res = await ctx.client.post<Json>("/api/seat/restart-fleet-plan", selection(opts, ctx.caller), { timeoutMs: PLAN_TIMEOUT_MS });
    if (res.status < 400) runs = ((res.data["plan"] as Json | undefined)?.["runs"] as typeof runs) ?? [];
  } catch {
    // The daemon still can't be asked: say so below.
  }
  const run = runs?.find((r) => r.digest === opts.apply);
  if (run) {
    if (!opts.json) {
      console.log(`The daemon's answer was lost, but it holds run ${run.handle} for this plan (${run.state}); following it, not applying again.`);
      console.log(followHints(run.handle));
    }
    if (opts.detach) {
      if (opts.json) console.log(JSON.stringify({ ok: true, following: true, run }, null, 2));
      return;
    }
    return follow(opts, ctx, run.handle);
  }
  return fail(opts, { ok: false, code: "apply_outcome_unknown",
    message: "The daemon's answer was lost; the run may have been accepted.",
    guidance: runs === null
      ? "Don't apply again. The daemon couldn't be asked which runs it holds: plan again (the same command without --apply) to see them, and follow one with rig seat restart --follow <handle>."
      : "Don't apply again. This daemon holds no waiting or running run for this digest: it wasn't accepted, or it has already ended. "
        + "Plan again (the same command without --apply): a seat a run restarted shows its last restart with the run's handle, and rig seat restart --follow <handle> shows that run's results." });
}

async function cancel(opts: FleetCliOptions, ctx: FleetCliContext): Promise<void> {
  const res = await ctx.client.post<Json>("/api/seat/restart-fleet-cancel", { handle: opts.cancel });
  if (res.status >= 400) return fail(opts, res.data, res.status >= 500 ? 2 : 1);
  if (opts.json) { console.log(JSON.stringify(res.data, null, 2)); return; }
  const run = res.data["run"] as Json;
  console.log(`Run ${String(run["handle"])}: ${String(run["message"])}`);
}

/** Follow a run until it ends: each seat's result as it lands, and what the run is waiting for. */
async function follow(opts: FleetCliOptions, ctx: FleetCliContext, handle: string): Promise<void> {
  const printed = new Set<string>();
  let doing = "";
  const interrupt = ctx.signal ? null : interruptSignal();
  const signal = ctx.signal ?? interrupt!.signal;
  try { for (;;) {
    let res;
    try {
      res = await ctx.client.get<Json>(`/api/seat/restart-fleet/${encodeURIComponent(handle)}`);
    } catch {
      // A read-only GET: whether it never arrived (the daemon down) or its answer was lost, following again is the step.
      return fail(opts, { ok: false, code: "follow_lost", message: `Lost the daemon while following run ${handle}; a run it accepted goes on in the daemon.`,
        guidance: `Follow again: rig seat restart --follow ${handle}` });
    }
    if (res.status >= 400) return fail(opts, res.data, res.status >= 500 ? 2 : 1);
    const run = res.data["run"] as Json;
    const results = run["results"] as Result[];
    if (!opts.json) {
      for (const result of results) {
        const key = `${result.seat}:${result.kind}`;
        if (printed.has(key)) continue;
        printed.add(key);
        printResult(result);
      }
      const current = run["current"] as { seat: string; doing: string } | null;
      const now = current ? `${current.seat ? `${current.seat}: ` : ""}${current.doing}` : "";
      if (now && now !== doing && run["state"] !== "ended") console.log(`  … ${now}`);
      doing = now;
    }
    if (run["state"] === "ended") {
      const ok = run["outcome"] === "completed" && results.every((r) => OK_KINDS.has(r.kind));
      if (opts.json) console.log(JSON.stringify(res.data, null, 2));
      else {
        console.log(`Run ${handle} ${String(run["outcome"] ?? "ended")}: ${String(run["message"])}`);
        if (run["plan"]) { console.log(""); printPlan(run["plan"] as Json); }
        if (run["notKnown"]) console.log(String(run["notKnown"]));
      }
      process.exitCode = ok ? 0 : 1;
      return;
    }
    if (signal.aborted) {
      // The run's result isn't known yet: not 0, which says every seat ended well. 130 is Ctrl-C's usual code.
      if (!opts.json) console.log(`Stopped following; run ${handle} goes on in the daemon. Follow again: rig seat restart --follow ${handle}`);
      process.exitCode = 130;
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ctx.pollMs ?? 2_000);
      signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
    });
  } } finally { interrupt?.dispose(); }
}

function printResult(result: Result): void {
  const versions = result.versions ? ` (${result.versions.runningBefore ?? "unknown"} → ${result.versions.observedAfter ?? result.versions.target ?? "unknown"})` : "";
  const verify = result.verify ? `; cutover ${result.verify.cutover}, conversation ${result.verify.conversation}` : "";
  console.log(`  ${result.seat}: ${result.kind}${versions}${verify}. ${result.detail}`);
  if (result.recovery?.step) console.log(`    Next: ${result.recovery.step}`);
  if (result.recovery?.command) console.log(`    Command: ${result.recovery.command}`);
}

/** Ctrl-C while following ends the following (the run goes on in the daemon); the handler is removed afterwards. */
function interruptSignal(): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController();
  const onInterrupt = () => controller.abort();
  process.once("SIGINT", onInterrupt);
  return { signal: controller.signal, dispose: () => { process.removeListener("SIGINT", onInterrupt); } };
}
