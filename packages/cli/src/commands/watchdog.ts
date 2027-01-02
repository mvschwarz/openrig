import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Command } from "commander";
import { labelReadRigScope, readRigScope } from "../read-rig-scope.js";
import { sessionRigOf } from "../session-name.js";
import { DaemonClient } from "../client.js";
import { positiveIntArg, wakeDurationSeconds } from "../cli-error.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/**
 * `rig watchdog` — coordination primitive Watchdog (PL-004 Phase C).
 *
 * Backed by `/api/watchdog`. Operates only via the daemon HTTP API.
 *
 * Per PRD § Watchdog: scheduler is daemon-native and joins the
 * supervision tree. Phase D includes workflow-keepalive alongside the
 * Phase C watchdog policies.
 */

export interface WatchdogDeps extends StatusDeps {}

async function withClient<T>(
  deps: WatchdogDeps,
  fn: (client: DaemonClient) => Promise<T>,
): Promise<T | undefined> {
  const status = await getDaemonStatus(deps.lifecycleDeps);
  if (!daemonStatusGuard(status)) return undefined;
  const client = deps.clientFactory(getDaemonUrl(status));
  return fn(client);
}

/**
 * Decimal megabytes to bytes, moving the decimal point six places in the
 * typed digits instead of multiplying in floating point: 4.1 MB is 4,100,000
 * bytes, where `4.1 * 1_000_000` is 4099999.9999999995. A value with a
 * nonzero digit past the sixth fractional place is a fraction of a byte and
 * gives NaN, even when it would round to a whole number as a double.
 */
function megabytesToBytes(raw: string): number {
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(raw.trim());
  if (!match) return Number(raw) * 1_000_000;
  const [, sign, whole, fraction = ""] = match;
  if (fraction.replace(/0+$/, "").length > 6) return Number.NaN;
  return Number(`${sign}${whole}${fraction.padEnd(6, "0").slice(0, 6)}`);
}

/** The daemon's watchdog job states (its `WATCHDOG_JOB_STATES`). */
const WATCHDOG_JOB_STATES = ["active", "stopped", "terminal"];

function printResult(json: boolean, body: unknown, status: number): void {
  if (json) {
    console.log(JSON.stringify(body));
  } else {
    console.log(JSON.stringify(body, null, 2));
  }
  if (status >= 400) process.exitCode = status >= 500 ? 2 : 1;
}

/** A cadence flag read as it always has been (`parseInt`). When the value as typed is not the
 *  number sent, say so on stderr, before the daemon answers, so stdout and exit codes are unchanged. */
function cadenceSeconds(flag: string, value: string): number {
  const seconds = Number.parseInt(value, 10);
  if (Number.isNaN(seconds)) console.error(`Warning: ${flag} '${value}' is not a number.`);
  else if (Number(value) !== seconds) console.error(`Warning: ${flag} '${value}' is being interpreted as ${seconds} seconds.`);
  return seconds;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** `--until` as the daemon takes it: a duration from now (the --wake-after form), or a time it resolves (an ISO time with an
 *  offset, or HH:MM in this machine's timezone). A value of digits and letters is a duration, so 7d is refused here. */
function untilArg(value: string): { forSeconds: number } | { until: string; timezone: string } {
  const text = value.trim();
  if (/^\d+[a-z]*$/i.test(text)) return { forSeconds: wakeDurationSeconds(text) };
  return { until: text, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone };
}

function compactWatchdogJob(job: Record<string, unknown>): Record<string, unknown> {
  return {
    jobId: job.jobId,
    policy: job.policy,
    targetSession: job.targetSession,
    intervalSeconds: job.intervalSeconds,
    lastEvaluationAt: job.lastEvaluationAt,
    lastFireAt: job.lastFireAt,
    actionable: job.actionable,
    lastActionableAt: job.lastActionableAt,
    state: job.state,
    registeredAt: job.registeredAt,
    terminalReason: job.terminalReason,
    bindingState: job.bindingState,
    ...(job.pausedAt ? { pausedAt: job.pausedAt, pausedUntil: job.pausedUntil } : {}),
    // A job whose stored spec the daemon can't use: kept in the compact list, since it's what needs fixing.
    ...(job.invalid !== undefined ? { invalid: job.invalid } : {}),
  };
}

export function watchdogCommand(depsOverride?: WatchdogDeps): Command {
  const cmd = new Command("watchdog").description(
    "Coordination Watchdog — daemon-native scheduler for reminders, artifact gates, workflow health, idle gates, and context usage",
  );
  const getDeps = (): WatchdogDeps =>
    depsOverride ?? {
      lifecycleDeps: realDeps(),
      clientFactory: (url: string) => new DaemonClient(url),
    };

  cmd
    .command("register")
    .description(
      "Register a watchdog; queue block --wake-watchdog attaches its job id. " +
      "Context transcripts measured 113K–153K tokens/MB. The margin is the protection " +
      "because prompt-bound consumers act only at turn boundaries",
    )
    .option("--spec <path>", "YAML spec file (required except for context-usage-threshold)")
    .requiredOption("--policy <policy>", "Policy name (one of: periodic-reminder, artifact-pool-ready, edge-artifact-required, workflow-keepalive, idle-gate-qitem, context-usage-threshold, idle-lead-notice)")
    .requiredOption("--target-session <session>", "Canonical <member>@<rig> target")
    .requiredOption("--interval-seconds <n>", "Evaluation interval (positive integer)")
    .requiredOption("--registered-by <session>", "Registering session (for audit)")
    .option("--threshold-bytes <n>", "(context-usage-threshold) transcript byte threshold")
    .option("--threshold-mb <n>", "(context-usage-threshold) transcript threshold in decimal MB")
    .option("--threshold-tokens <n>", "(context-usage-threshold) sampled-context token threshold; triggers from the seat's own usage sample")
    .option("--threshold-percent <n>", "(context-usage-threshold) percent of the seat's context window; triggers from the seat's own usage sample; samples without a percentage, including current Pi samples, cannot trigger it (use --threshold-tokens)")
    .option("--threshold-compactions <n>", "(context-usage-threshold) fire once per occupant when its own observed compactions since its launch reach n (a count of what the daemon observed, a lower bound; Claude and Pi, unknown for others)")
    .option("--threshold-floor-tokens <n>", "(context-usage-threshold) fire once per occupant when the first context reading after its latest own compaction reaches n absolute tokens (unknown until that reading exists)")
    .option("--watched-file <path>", "(context-usage-threshold) explicit transcript file; recorded context path is the fallback")
    .option("--requires-job <jobId>", "(context-usage-threshold) require this earlier job's receipt for the same occupant")
    .option("--message <text>", "(context-usage-threshold) message delivered when the threshold fires")
    .option("--active-wake-interval-seconds <n>", "(pool-ready-specific) wake-up cadence when actionable artifacts exist")
    .option("--scan-interval-seconds <n>", "(pool-ready-specific) artifact pool scan cadence")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Recurring reminder for an agent (not a person's one-shot queue watch):
  Save periodic-reminder.yaml:
    policy: periodic-reminder
    target:
      session: worker@my-team
    message: "Finish the current action, then check the pending work."

  rig watchdog register --spec periodic-reminder.yaml --policy periodic-reminder \\
    --target-session worker@my-team --interval-seconds 600 \\
    --registered-by coordinator@my-team

All five flags above are required for periodic-reminder. At registration,
--policy selects the policy; a YAML policy field is not the selector.
YAML target.session takes precedence over --target-session; keep them aligned.
Put the reminder message in YAML. --message is only a context-usage-threshold shortcut.
For a person's one-shot watch, use rig queue block --wake-after instead.

Transcript density varies by session shape; do not tune a context threshold near the context wall.

Count and floor watches (context-usage-threshold; off unless you register one):
  rig watchdog register --policy context-usage-threshold --target-session worker@my-team \\
    --interval-seconds 300 --registered-by coordinator@my-team --threshold-compactions 3
  --threshold-compactions N: the watched seat's current occupant has had N compactions the daemon observed (its own, since
    its launch; a lower bound, and unknown for runtimes that don't report them). --threshold-floor-tokens N: the first
    context reading after its latest compaction is N absolute tokens or more (may include restore work; unknown until
    that reading exists). Each acts once per occupant (a notice not yet delivered is tried again on each scan), sends a notice and, if the spec
    declares a continuity_action, runs that first, and is armed again for the next occupant after a handover. Register it from the owner or orchestrator
    seat: a watch registered by the watched seat itself ends at that seat's handover.
    A seat adopted or attached without a recorded OpenRig launch (never launched or handed over by OpenRig) has no launch to count
    from: the watch tells it so once per occupant and does not act (an OpenRig launch followed by an adoption counts from that launch).
    A watch registered after N is already reached fires on its first scan. Registering again makes a new watch with no
    memory of the old one's notice, and rig watchdog update changes a watch's message and interval, not its unit or its spec.

The returned job id can be attached to a deliberate park with: rig queue block <qitemId> --on <blocker> --continuation <what-resumes> --wake-watchdog <jobId>`)
    .action(async (opts: {
      spec?: string;
      policy: string;
      targetSession: string;
      intervalSeconds: string;
      registeredBy: string;
      activeWakeIntervalSeconds?: string;
      scanIntervalSeconds?: string;
      thresholdBytes?: string;
      thresholdMb?: string;
      thresholdTokens?: string;
      thresholdPercent?: string;
      thresholdCompactions?: string;
      thresholdFloorTokens?: string;
      watchedFile?: string;
      requiresJob?: string;
      message?: string;
      json?: boolean;
    }) => {
      const deps = getDeps();
      let specYaml: string;
      const isContextUsageThreshold = opts.policy === "context-usage-threshold";
      if (!opts.spec && !isContextUsageThreshold) {
        console.error("--spec is required unless --policy is context-usage-threshold");
        process.exitCode = 1;
        return;
      }
      const byteFlagCount =
        Number(opts.thresholdBytes !== undefined) + Number(opts.thresholdMb !== undefined);
      const unitFlagCount =
        Number(opts.thresholdTokens !== undefined) + Number(opts.thresholdPercent !== undefined) +
        Number(opts.thresholdCompactions !== undefined) + Number(opts.thresholdFloorTokens !== undefined);
      if (byteFlagCount + unitFlagCount > 1) {
        console.error(
          "Use only one of --threshold-bytes, --threshold-mb, --threshold-tokens, --threshold-percent, --threshold-compactions, or --threshold-floor-tokens",
        );
        process.exitCode = 1;
        return;
      }
      const thresholdBytes = opts.thresholdBytes !== undefined
        ? Number(opts.thresholdBytes)
        : opts.thresholdMb !== undefined
          ? megabytesToBytes(opts.thresholdMb)
          : undefined;
      if (
        isContextUsageThreshold &&
        thresholdBytes !== undefined &&
        (!Number.isInteger(thresholdBytes) || thresholdBytes <= 0)
      ) {
        console.error("Context threshold must resolve to a positive whole number of bytes");
        process.exitCode = 1;
        return;
      }
      const thresholdTokens = opts.thresholdTokens !== undefined
        ? Number(opts.thresholdTokens)
        : undefined;
      if (
        isContextUsageThreshold &&
        thresholdTokens !== undefined &&
        (!Number.isInteger(thresholdTokens) || thresholdTokens <= 0)
      ) {
        console.error("--threshold-tokens must be a positive whole number of tokens");
        process.exitCode = 1;
        return;
      }
      const thresholdPercent = opts.thresholdPercent !== undefined
        ? Number(opts.thresholdPercent)
        : undefined;
      if (
        isContextUsageThreshold &&
        thresholdPercent !== undefined &&
        (!Number.isFinite(thresholdPercent) || thresholdPercent <= 0 || thresholdPercent > 100)
      ) {
        console.error("--threshold-percent must be a number from 0 (exclusive) to 100");
        process.exitCode = 1;
        return;
      }
      const thresholdCompactions = opts.thresholdCompactions !== undefined ? Number(opts.thresholdCompactions) : undefined;
      if (isContextUsageThreshold && thresholdCompactions !== undefined && (!Number.isSafeInteger(thresholdCompactions) || thresholdCompactions <= 0)) {
        console.error("--threshold-compactions must be a positive whole number of compactions");
        process.exitCode = 1;
        return;
      }
      const thresholdFloorTokens = opts.thresholdFloorTokens !== undefined ? Number(opts.thresholdFloorTokens) : undefined;
      if (isContextUsageThreshold && thresholdFloorTokens !== undefined && (!Number.isSafeInteger(thresholdFloorTokens) || thresholdFloorTokens <= 0)) {
        console.error("--threshold-floor-tokens must be a positive whole number of tokens");
        process.exitCode = 1;
        return;
      }
      if (
        isContextUsageThreshold &&
        !opts.spec &&
        thresholdBytes === undefined &&
        thresholdTokens === undefined &&
        thresholdPercent === undefined &&
        thresholdCompactions === undefined &&
        thresholdFloorTokens === undefined
      ) {
        console.error(
          "Context threshold requires one of --threshold-bytes, --threshold-mb, --threshold-tokens, --threshold-percent, --threshold-compactions, or --threshold-floor-tokens when --spec is omitted",
        );
        process.exitCode = 1;
        return;
      }
      const watchedFilePath = opts.watchedFile ? resolve(opts.watchedFile) : undefined;
      if (opts.spec) {
        try {
          specYaml = readFileSync(opts.spec, "utf-8");
        } catch (err) {
          console.error(`Failed to read spec file ${opts.spec}: ${err instanceof Error ? err.message : err}`);
          process.exitCode = 1;
          return;
        }
      } else {
        specYaml = [
          "policy: context-usage-threshold",
          "target:",
          `  session: ${JSON.stringify(opts.targetSession)}`,
          ...(opts.message ? [`message: ${JSON.stringify(opts.message)}`] : []),
          "context:",
          ...(thresholdBytes !== undefined
            ? [`  threshold_bytes: ${thresholdBytes}`]
            : thresholdTokens !== undefined
              ? [`  threshold_tokens: ${thresholdTokens}`]
              : thresholdCompactions !== undefined
                ? [`  threshold_compactions: ${thresholdCompactions}`]
                : thresholdFloorTokens !== undefined
                  ? [`  threshold_floor_tokens: ${thresholdFloorTokens}`]
                  : [`  threshold_percent: ${thresholdPercent}`]),
          ...(watchedFilePath ? [`  watched_file: ${JSON.stringify(watchedFilePath)}`] : []),
          ...(opts.requiresJob ? [`  requires: ${JSON.stringify(opts.requiresJob)}`] : []),
          "",
        ].join("\n");
      }
      const intervalSeconds = cadenceSeconds("--interval-seconds", opts.intervalSeconds);
      const activeWakeIntervalSeconds = opts.activeWakeIntervalSeconds
        ? cadenceSeconds("--active-wake-interval-seconds", opts.activeWakeIntervalSeconds)
        : undefined;
      const scanIntervalSeconds = opts.scanIntervalSeconds
        ? cadenceSeconds("--scan-interval-seconds", opts.scanIntervalSeconds)
        : undefined;
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>("/api/watchdog/register", {
          policy: opts.policy,
          specYaml,
          targetSession: opts.targetSession,
          intervalSeconds,
          activeWakeIntervalSeconds,
          scanIntervalSeconds,
          watchedFilePath,
          thresholdBytes,
          thresholdTokens,
          thresholdPercent,
          thresholdCompactions,
          thresholdFloorTokens,
          requiresJobId: opts.requiresJob,
          registeredBySession: opts.registeredBy,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("list")
    .description("List watchdog jobs (default: active + compact + at most 100)")
    .option("-a, --all", "Include stopped and terminal history")
    .option("--full", "Show complete per-job fields, including specYaml")
    .option("--limit <n>", "Result limit (default: 100 unless --full or --policy is set)", positiveIntArg)
    .option("--state <states>", "Only jobs in these states (active, stopped, terminal; comma-separated), chosen by the daemon")
    .option("--target <session>", "Only jobs that target this session, chosen by the daemon")
    .option("--rig <name>", "Jobs targeted at or registered by this rig (default: current rig, unless --target is given)")
    .option("-A, --all-rigs", "Show jobs across all rigs")
    .option("--policy <name>", "Only jobs with this exact policy name, chosen by the daemon")
    .option("--json", "JSON output for agents (compact unless --full)")
    .addHelpText("after", `
Default: active jobs, compact fields, at most 100 records.
Use --all for stopped/terminal history and --full for spec fields such as pool ceilings.
The daemon applies --state, --target, --rig and --policy; the default asks it for active jobs in the current rig.
--target skips the inferred rig; an explicit --rig always wins over --all-rigs and combines with --target.
With --policy, every matching job is shown unless you set --limit. Use --full to include specYaml.
The pre-0.5.8 complete array remains available with: rig watchdog list --all-rigs --all --full
The HTTP API also pages: GET /api/watchdog/list?state=<states>&target=<session>&rig=<name>&policy=<name>&limit=<n>&after=<jobId> returns { jobs, nextAfter }.`)
    .action(async (opts: { all?: boolean; full?: boolean; limit?: number; state?: string; target?: string; rig?: string; allRigs?: boolean; policy?: string; json?: boolean }) => {
      // The default asks for active jobs; --all with no filter keeps the complete array.
      // Keep local filtering for older daemons that ignore some or all filters.
      const states = opts.state ?? (opts.all ? undefined : "active");
      const wanted = states?.split(",").map((s) => s.trim()).filter(Boolean);
      // A state name that matches no job gets the daemon's own answer here, before asking, so an older daemon (which
      // ignores the query) can't turn a misspelling into an empty list.
      const unknown = (wanted ?? []).filter((s) => !WATCHDOG_JOB_STATES.includes(s));
      if (unknown.length > 0) {
        printResult(opts.json ?? false,
          { error: "state_invalid", message: "state must be one of active, stopped or terminal", states: unknown }, 400);
        return;
      }
      const stateFilter = wanted !== undefined && wanted.length > 0 ? wanted : undefined;
      const rig = readRigScope(opts, opts.target === undefined);
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const query = new URLSearchParams();
        if (states !== undefined) query.set("state", states);
        if (opts.target !== undefined) query.set("target", opts.target);
        if (rig !== undefined) query.set("rig", rig);
        if (opts.policy !== undefined) query.set("policy", opts.policy);
        const qs = query.toString();
        const res = await client.get<unknown>(`/api/watchdog/list${qs ? `?${qs}` : ""}`);
        const page = isRecord(res.data) && Array.isArray(res.data.jobs) ? res.data.jobs : res.data;
        if (res.status >= 400 || !Array.isArray(page)) {
          printResult(opts.json ?? false, res.data, res.status);
          return;
        }
        const matching = page.filter((job) => isRecord(job)
          && (stateFilter === undefined || stateFilter.includes(String(job.state)))
          && (opts.target === undefined || job.targetSession === opts.target)
          && (rig === undefined
            || (typeof job.targetSession === "string" && sessionRigOf(job.targetSession) === rig)
            || (typeof job.registeredBySession === "string" && sessionRigOf(job.registeredBySession) === rig))
          && (opts.policy === undefined || job.policy === opts.policy));
        // Limit after local filtering so the CLI can still prioritize actionable jobs.
        const limit = opts.limit ?? (opts.full || opts.policy !== undefined ? undefined : 100);
        if (limit !== undefined && matching.length > limit) {
          console.error(
            `Showing ${limit} of ${matching.length} matching watchdog jobs; ` +
            (opts.policy !== undefined
              ? "omit --limit for every matching job."
              : "use --full for every matching job or --all --full for complete history."),
          );
        }
        const bounded = limit === undefined
          ? matching
          : [...matching]
              .sort((a, b) =>
                Number(isRecord(b) && b.actionable === true) -
                Number(isRecord(a) && a.actionable === true))
              .slice(0, limit);
        const body = opts.full
          ? bounded
          : bounded.map((job) => isRecord(job) ? compactWatchdogJob(job) : job);
        printResult(opts.json ?? false, labelReadRigScope(body, rig, opts.json ?? false), res.status);
      });
    });

  cmd
    .command("show <jobId>")
    .description("Show one watchdog job")
    .option("--json", "JSON output for agents")
    .action(async (jobId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/watchdog/${encodeURIComponent(jobId)}`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("status <jobId>")
    .description("Show one watchdog job + recent evaluation history + its quiet count since the daemon started")
    .option("--json", "JSON output for agents")
    .action(async (jobId: string, opts: { json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.get<unknown>(`/api/watchdog/${encodeURIComponent(jobId)}/status`);
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("fulfill <jobId>")
    .description("Record that one occurrence of a scheduled reminder was fulfilled elsewhere (another agent covered the duty), with its evidence. That occurrence's retries stop and its phase is counted once; the job keeps its owner, target, interval and next due time. It records work done, never a delivered reminder: the occurrence's earlier tries stay as they were, and one that was delivered, or whose delivery is unknown, still says so")
    .requiredOption("--occurrence <id>", "The occurrence: its id, or its watchdog-occurrence-… id (rig watchdog status shows the recent ones)")
    .requiredOption("--evidence <text>", "What shows the duty was done (a path, a row, a link)")
    .requiredOption("--reason <text>", "Why it was fulfilled elsewhere")
    .option("--completed-at <time>", "When the duty was done (default: now)")
    .option("--actor <seat>", "Who records it, when not run from a seat (a seat's own identity is used when there is one)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", "\nExample:\n  rig watchdog fulfill <job-id> --occurrence watchdog-occurrence-<id> \\\n    --evidence \"journal written and read back at /home/<date>/journals/<workstream>\" --reason \"the seat was at a prompt; the lead covered it\"\n\nA stopped or paused job stays so. For an occurrence being sent right now, the record is kept beside that send: the send isn't recalled, its own result is recorded as it comes, and the occurrence isn't tried again.")
    .action(async (jobId: string, opts: { occurrence: string; evidence: string; reason: string; completedAt?: string; actor?: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<{ said?: string; message?: string }>(`/api/watchdog/${encodeURIComponent(jobId)}/fulfill`, {
          occurrence: opts.occurrence, evidence: opts.evidence, reason: opts.reason,
          ...(opts.completedAt !== undefined ? { completedAt: opts.completedAt } : {}), ...(opts.actor !== undefined ? { actor: opts.actor } : {}),
        });
        if (opts.json) printResult(true, res.data, res.status);
        else {
          if (res.status < 400 && res.data?.said) console.log(res.data.said);
          else printResult(false, res.data, res.status);
          if (res.status >= 400) process.exitCode = res.status >= 500 ? 2 : 1;
        }
      });
    });

  cmd
    .command("stop <jobId>")
    .description("Stop a watchdog job (operator-stopped; scheduler skips it). A stopped job stays stopped and can't be turned back on from the CLI (update refuses it). To stop it only for a while, use rig watchdog pause, which rig watchdog resume undoes. For a seat-pool job, registering the same target again adds a new active job beside the stopped one, which runs the pool until a daemon start retires it (the stopped job wins)")
    .option("--reason <text>", "Stop reason (free-form; recorded in terminal_reason)")
    .option("--json", "JSON output for agents")
    .action(async (jobId: string, opts: { reason?: string; json?: boolean }) => {
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/watchdog/${encodeURIComponent(jobId)}/stop`, {
          reason: opts.reason,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("update <jobId>")
    .description(
      "Change an active watchdog job's interval, spec or message in place, keeping its job id (so a queue " +
      "attachment still holds), its registration, history and every field you don't name. A new interval takes " +
      "effect immediately, measured from the job's last evaluation (or its registration if it has never run), " +
      "and the last-evaluation and fire records are not rewritten. A stopped or finished job is refused, not " +
      "restarted; so are a change of policy, target or registering agent, and a spec invalid for the job's policy. " +
      "A paused job stays paused; a new interval applies from when it resumes",
    )
    .option("--interval-seconds <n>", "New evaluation interval (positive integer)")
    .option("--message <text>", "New message; the rest of the spec stays as written")
    .option("--spec <path>", "Path to a YAML spec file that replaces the job's spec")
    .option("--json", "JSON output for agents")
    .action(async (jobId: string, opts: { intervalSeconds?: string; message?: string; spec?: string; json?: boolean }) => {
      if (opts.intervalSeconds === undefined && opts.message === undefined && opts.spec === undefined) {
        console.error("Give at least one of --interval-seconds, --message or --spec");
        process.exitCode = 1;
        return;
      }
      let specYaml: string | undefined;
      if (opts.spec) {
        try {
          specYaml = readFileSync(opts.spec, "utf-8");
        } catch (err) {
          console.error(`Failed to read spec file ${opts.spec}: ${err instanceof Error ? err.message : err}`);
          process.exitCode = 1;
          return;
        }
      }
      const intervalSeconds = opts.intervalSeconds !== undefined
        ? cadenceSeconds("--interval-seconds", opts.intervalSeconds)
        : undefined;
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(`/api/watchdog/${encodeURIComponent(jobId)}/update`, {
          intervalSeconds,
          message: opts.message,
          specYaml,
        });
        printResult(opts.json ?? false, res.data, res.status);
      });
    });

  cmd
    .command("pause [jobId]")
    .description("Pause a watchdog job and keep it (id, history, target and queue attachments); it doesn't fire until resumed by hand or at --until")
    .option("--until <when>", "When to resume on its own: a duration (90m, 12h, 72h), HH:MM (this machine's local time), or an ISO time with an offset", untilArg)
    .option("--rig <rig>", "Pause every plain reminder that wakes a seat in this rig")
    .option("--session <seat>", "Pause every plain reminder that wakes this seat")
    .option("--reason <text>", "Why it is paused (kept on the job)")
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
On resume (rig watchdog resume, or at --until) its schedule starts again from that moment: it next fires one
interval later, and the runs it missed while paused are not replayed, except that a wake already marked on it wakes
its owner once at the next pass. The answer says when it next fires.

--until takes a duration from now (90m, 12h, 72h: the --wake-after form), HH:MM (its next occurrence in the local
time of the machine running this command) or an ISO time with an offset (2026-12-26T09:00:00-05:00). Pausing a paused
job again replaces its end time.

--rig and --session pause only plain reminders (periodic-reminder) that wake that rig's seats or that seat, whether
registered with rig watchdog register or declared in the rig spec. They leave running, and list with the reason:
recovery and delivery jobs (every other policy), queue timers and waits (rig queue block), a reminder that is a blocked
row's wake, a delivery drain's review reminder, and jobs already paused. Pause one of those by its id if you mean to;
the answer then names what that job does. OpenRig never pauses a job on its own.

--rig matches a recipient written member@rig. A recipient on another host, written member@rig@host, is not matched
by --rig rig: pause it by --session member@rig@host or by id.

Examples:
  rig watchdog pause <jobId> --until 66h --reason "team parked until the usage window resets"
  rig watchdog pause --rig my-team --until 72h
  rig watchdog resume --rig my-team`)
    .action(async (jobId: string | undefined, opts: { until?: Record<string, unknown>; rig?: string; session?: string; reason?: string; json?: boolean }) => {
      const given = [jobId, opts.rig, opts.session].filter((v) => v !== undefined).length;
      if (given !== 1) {
        console.error("Give one of <jobId>, --rig <rig> or --session <seat>");
        process.exitCode = 1;
        return;
      }
      const body = {
        ...(opts.until ?? {}),
        ...(opts.reason !== undefined ? { reason: opts.reason } : {}),
        ...(opts.rig !== undefined ? { rig: opts.rig } : {}),
        ...(opts.session !== undefined ? { session: opts.session } : {}),
      };
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(
          jobId !== undefined ? `/api/watchdog/${encodeURIComponent(jobId)}/pause` : "/api/watchdog/pause", body);
        printResult(opts.json ?? false, res.data, res.status);
        if (jobId === undefined && res.status < 400 && isRecord(res.data) && res.data.matched === 0) {
          console.error(`No active watchdog job wakes ${opts.rig !== undefined ? `a seat in rig ${opts.rig}` : opts.session}`);
        }
      });
    });

  cmd
    .command("resume [jobId]")
    .description("Turn a paused job back on, by id, or with --rig/--session every paused job that selector would pause (a plain reminder paused by its id is resumed too; a job the selector wouldn't pause, such as a recovery, delivery or queue job paused by its id, is listed as still paused: resume it by id). Its schedule starts from now: it next fires one interval later, and the runs it missed are not replayed, except that a wake already marked on it wakes its owner once. The answer says when")
    .option("--rig <rig>", "Resume every paused plain reminder that wakes a seat in this rig; other paused jobs there are listed as still paused")
    .option("--session <seat>", "Resume every paused plain reminder that wakes this seat; other paused jobs are listed as still paused")
    .option("--json", "JSON output for agents")
    .action(async (jobId: string | undefined, opts: { rig?: string; session?: string; json?: boolean }) => {
      const given = [jobId, opts.rig, opts.session].filter((v) => v !== undefined).length;
      if (given !== 1) {
        console.error("Give one of <jobId>, --rig <rig> or --session <seat>");
        process.exitCode = 1;
        return;
      }
      const deps = getDeps();
      await withClient(deps, async (client) => {
        const res = await client.post<unknown>(
          jobId !== undefined ? `/api/watchdog/${encodeURIComponent(jobId)}/resume` : "/api/watchdog/resume",
          { ...(opts.rig !== undefined ? { rig: opts.rig } : {}), ...(opts.session !== undefined ? { session: opts.session } : {}) });
        printResult(opts.json ?? false, res.data, res.status);
        if (jobId === undefined && res.status < 400 && isRecord(res.data) && res.data.matched === 0) {
          console.error(`No paused watchdog job wakes ${opts.rig !== undefined ? `a seat in rig ${opts.rig}` : opts.session}`);
        }
      });
    });

  return cmd;
}
