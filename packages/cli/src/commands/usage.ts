// 51-08 A4 — `rig usage`: the CLI face of the ONE telemetry projection
// (PM decision 4; the daemon's /api/telemetry/usage/* routes). Facts only:
// tokens/hour, window velocities, honest-unknown rail — thresholds and
// judgments belong to the consumer (the oversight detector).
import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";

/** Parse a human duration (`90m`, `1h`, `2d`, bare hours `1.5`) into hours.
 *  Returns null on anything unparseable — the caller renders the teaching error. */
export function parseWindowToHours(raw: string): number | null {
  const m = /^(\d+(?:\.\d+)?)([mhd])?$/.exec(raw.trim());
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = m[2] ?? "h";
  if (unit === "m") return n / 60;
  if (unit === "d") return n * 24;
  return n;
}

interface TopPayload {
  ranked: Array<{
    seatSession: string;
    tokensPerHour: number;
    tokensDelta: number;
    resets: number;
    spanHours: number;
    samples: number;
    windows: Array<{ window: string; usedPercentFirst: number | null; usedPercentLast: number | null; percentPerHour: number | null }>;
  }>;
  unknown: Array<{ seatSession: string; reason: string }>;
  totalRankedSeats: number;
  windowHours: number;
}

interface CostPayload {
  seats: Array<Record<string, unknown> & { seatSession: string; status: string }>;
  note: string;
}

interface ContextSample {
  seatSession: string;
  capturedAt: string;
  nodeId: string | null;
  source: string | null;
  nativeSessionId?: string | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  currentRig?: { id: string; name: string } | null;
}

const COMPARE_SAMPLE_LIMIT = 20_000;

function observedBurn(rows: ContextSample[]) {
  const previous = new Map<string, { at: string; input: number; output: number }>();
  let tokens = 0;
  let pairs = 0;
  let resets = 0;
  for (const row of rows) {
    const { totalInputTokens: input, totalOutputTokens: output, capturedAt: at } = row;
    if (input === null || output === null) continue;
    const key = JSON.stringify([row.nodeId, row.source, row.nativeSessionId ?? null]);
    const prior = previous.get(key);
    previous.set(key, { at, input, output });
    if (!prior) continue;
    if (input < prior.input || output < prior.output) {
      resets += 1;
    } else if (prior.at <= at) {
      tokens += (input - prior.input) + (output - prior.output);
      pairs += 1;
    }
  }
  const status = pairs > 0 ? "observed" : rows.length === 0 ? "no_samples" : "insufficient_samples";
  return { status, tokens: pairs > 0 ? tokens : null, samples: rows.length, pairs, resets };
}

function tokenChange(previous: number | null, current: number | null) {
  const deltaTokens = previous === null || current === null ? null : current - previous;
  const percentChange = deltaTokens !== null && previous !== null && previous > 0 ? (deltaTokens / previous) * 100 : null;
  return { deltaTokens, percentChange };
}

function compareSamples(rows: ContextSample[], split: string) {
  const bySeat = new Map<string, { identity: ContextSample; previous: ContextSample[]; current: ContextSample[] }>();
  for (const row of rows) {
    const key = JSON.stringify([row.nodeId, row.seatSession]);
    let seat = bySeat.get(key);
    if (!seat) {
      seat = { identity: row, previous: [], current: [] };
      bySeat.set(key, seat);
    }
    (row.capturedAt < split ? seat.previous : seat.current).push(row);
  }
  return Array.from(bySeat.values(), (seat) => {
    const { seatSession, nodeId, currentRig = null } = seat.identity;
    const previous = observedBurn(seat.previous);
    const current = observedBurn(seat.current);
    return { seatSession, nodeId, currentRig, previous, current, ...tokenChange(previous.tokens, current.tokens) };
  }).sort((a, b) => a.seatSession.localeCompare(b.seatSession) || (a.nodeId ?? "").localeCompare(b.nodeId ?? ""));
}

type SeatComparison = ReturnType<typeof compareSamples>[number];

function groupWindow(members: SeatComparison[], window: "previous" | "current") {
  let observedTokens: number | null = null;
  let observedMembers = 0;
  let resets = 0;
  for (const member of members) {
    const burn = member[window];
    resets += burn.resets;
    if (burn.tokens !== null) {
      observedTokens = (observedTokens ?? 0) + burn.tokens;
      observedMembers += 1;
    }
  }
  return { observedTokens, observedMembers, resets };
}

function compareGroups(seats: SeatComparison[]) {
  const groups = new Map<string, { rig: NonNullable<SeatComparison["currentRig"]>; members: SeatComparison[] }>();
  for (const seat of seats) {
    const rig = seat.currentRig;
    if (!rig) continue;
    let group = groups.get(rig.id);
    if (!group) {
      group = { rig, members: [] };
      groups.set(rig.id, group);
    }
    group.members.push(seat);
  }
  return Array.from(groups.values(), ({ rig, members }) => {
    const previous = groupWindow(members, "previous");
    const current = groupWindow(members, "current");
    const change = tokenChange(previous.observedMembers === members.length ? previous.observedTokens : null,
      current.observedMembers === members.length ? current.observedTokens : null);
    members.sort((a, b) => (b.current.tokens ?? -1) - (a.current.tokens ?? -1));
    const share = (tokens: number | null, total: number | null) =>
      tokens !== null && total !== null && total > 0 ? (tokens / total) * 100 : null;
    return {
      rig, previous, current, ...change,
      members: members.map((seat, i) => ({
        ...seat,
        currentRank: seat.current.tokens === null ? null : i + 1,
        previousSharePercent: share(seat.previous.tokens, previous.observedTokens),
        currentSharePercent: share(seat.current.tokens, current.observedTokens),
      })),
    };
  }).sort((a, b) => a.rig.name.localeCompare(b.rig.name) || a.rig.id.localeCompare(b.rig.id));
}

function changeText({ deltaTokens, percentChange }: ReturnType<typeof tokenChange>): string {
  if (deltaTokens === null) return "unknown";
  const delta = `${deltaTokens > 0 ? "+" : ""}${deltaTokens.toLocaleString()} tokens`;
  return percentChange === null ? `${delta} (% unavailable: zero previous burn)`
    : `${delta} (${percentChange > 0 ? "+" : ""}${percentChange.toFixed(1)}%)`;
}

function groupWindowText(window: ReturnType<typeof groupWindow>, memberCount: number): string {
  const tokens = window.observedTokens === null ? "unknown" : `${window.observedTokens.toLocaleString()} observed tokens`;
  return `${tokens} [${window.observedMembers}/${memberCount} members observed, ${window.resets} resets]`;
}

function observedBurnText(burn: ReturnType<typeof observedBurn>): string {
  const value = burn.tokens !== null ? `${burn.tokens.toLocaleString()} tokens`
    : burn.status === "no_samples" ? "unknown (no samples)" : "unknown (no comparable samples)";
  const resets = burn.resets ? `, ${burn.resets} resets` : "";
  return `${value} [${burn.samples} samples, ${burn.pairs} pairs${resets}]`;
}

function seatComparisonText(seat: SeatComparison, identity: string): string {
  return `${seat.seatSession} [${identity}]  previous: ${observedBurnText(seat.previous)}  current: ${observedBurnText(seat.current)}  change: ${changeText(seat)}`;
}

const tok = (t: unknown): string => {
  const v = t as { input?: number | null; output?: number | null } | undefined;
  return `tokens in ${v?.input ?? "?"} / out ${v?.output ?? "?"}`;
};

/** A real estimate below a cent prints as "<$0.01", never "$0.00" (which reads as zero); JSON keeps the exact value. */
export function formatUsd(value: number): string {
  return value > 0 && value < 0.005 ? "<$0.01" : `$${value.toFixed(2)}`;
}

/** A Pi seat: the model-priced estimate summed over its own persisted entries, with what isn't in it named. */
function piCostLine(seat: CostPayload["seats"][number]): string {
  const w = (seat["window"] ?? {}) as { piSessionId?: string; since?: string | null; asOf?: string | null };
  const e = (seat["entries"] ?? {}) as { own?: number; ownWithoutCost?: number; errorOrAborted?: number;
    inherited?: { count: number; costUsd: number | null }; unknownOrigin?: { count: number; costUsd: number | null } };
  const t = (seat["tokens"] ?? {}) as { input?: number; output?: number };
  const extras = [
    e.ownWithoutCost ? `${e.ownWithoutCost} entr${e.ownWithoutCost === 1 ? "y" : "ies"} without a cost` : "",
    e.errorOrAborted ? `${e.errorOrAborted} error/aborted turn${e.errorOrAborted === 1 ? "" : "s"} included` : "",
    e.inherited?.count ? `${e.inherited.count} inherited from the fork, not counted${e.inherited.costUsd !== null ? ` (${formatUsd(e.inherited.costUsd)})` : ""}` : "",
    e.unknownOrigin?.count ? `${e.unknownOrigin.count} of unknown origin, not counted${e.unknownOrigin.costUsd !== null ? ` (${formatUsd(e.unknownOrigin.costUsd)})` : ""}` : "",
  ].filter(Boolean).join("; ");
  const head = seat.status === "reported"
    ? `${formatUsd(Number(seat["costUsd"]))} model-priced estimate (Pi persisted entries, ${e.own ?? 0} own entries) for Pi session ${w.piSessionId}${w.since ? ` since ${w.since}` : ""}${w.asOf ? `, last ${w.asOf}` : ""}`
    : `cost: not reported (${seat["reason"]}) for Pi session ${w.piSessionId}`;
  const charge = providerChargeText(seat["providerCharge"]);
  return `${seat.seatSession}  ${head}${extras ? `; ${extras}` : ""}${charge ? `; ${charge}` : ""}  tokens in ${t.input ?? "?"} / out ${t.output ?? "?"}`;
}

/** OpenRouter's actual charge, beside the estimate: never summed with it, and named when it isn't there. */
function providerChargeText(raw: unknown): string {
  if (!raw || typeof raw !== "object") return "";
  const c = raw as { status?: string; costUsd?: number; estimateForChargedUsd?: number | null;
    requests?: { covered?: number; charged?: number; pending?: number; unavailable?: { count: number; reasons: Record<string, number> };
      notCovered?: { count: number } }; accountContext?: { credentialSources?: string[]; workspaceIds?: string[] } };
  const q = c.requests ?? {};
  const top = (reasons: Record<string, number> | undefined) => Object.entries(reasons ?? {}).sort((a, b) => b[1] - a[1])[0]?.[0];
  const notCovered = q.notCovered?.count ? `, ${q.notCovered.count} not covered` : "";
  switch (c.status) {
    case "reported":
    case "partial": {
      const beside = c.estimateForChargedUsd !== null && c.estimateForChargedUsd !== undefined ? `, Pi estimate for them ${formatUsd(c.estimateForChargedUsd)}` : "";
      const rest = [q.pending ? `${q.pending} pending` : "", q.unavailable?.count ? `${q.unavailable.count} unavailable (${top(q.unavailable.reasons)})` : ""].filter(Boolean).join(", ");
      const who = c.accountContext?.credentialSources?.length ? ` via ${c.accountContext.credentialSources.join(", ")}` : "";
      return `OpenRouter charge ${formatUsd(Number(c.costUsd))} USD for ${q.charged} of ${q.covered} requests${who}${beside}${rest ? `; ${rest}` : ""}${notCovered} (provider-reported, not added to the estimate)`;
    }
    case "pending": return `OpenRouter charge pending for ${q.pending} request${q.pending === 1 ? "" : "s"}${notCovered}`;
    case "unavailable": return `OpenRouter charge unavailable (${top(q.unavailable?.reasons)})${notCovered}`;
    case "none": return q.covered ? `OpenRouter charge not looked up (usage.pi_openrouter_charge off, or not run yet)${notCovered}` : (q.notCovered?.count ? `OpenRouter charge: ${q.notCovered.count} request${q.notCovered.count === 1 ? "" : "s"} not covered` : "");
    default: return "";
  }
}

/** One labelled line per seat. Never prints a dollar figure the route didn't report. */
export function costLine(seat: CostPayload["seats"][number]): string {
  if (seat["runtime"] === "pi") return piCostLine(seat);
  const w = (seat["window"] ?? {}) as { nativeSessionId?: string | null; since?: string; asOf?: string | null };
  if (seat.status === "reported") {
    const stale = seat["stale"] ? `, STALE (${seat["ageSeconds"] ?? "?"}s old; kept as history)` : "";
    const resets = Number(seat["resets"]) > 0 ? `, ${seat["resets"]} reset${seat["resets"] === 1 ? "" : "s"}` : "";
    return `${seat.seatSession}  ${formatUsd(Number(seat["costUsd"]))} client-side estimate (Claude statusline) for session ${w.nativeSessionId} since ${w.since}, as of ${w.asOf}${resets}${stale}  ${tok(seat["tokens"])}`;
  }
  if (seat.status === "absent") return `${seat.seatSession}  cost: not reported (${seat["reason"]})  ${tok(seat["tokens"])}`;
  if (seat.status === "no-cost-method") return `${seat.seatSession}  ${tok(seat["tokens"])}  cost: ${seat["note"]}`;
  return `${seat.seatSession}  cost: unknown (${seat["reason"]})`;
}

export function usageCommand(depsOverride?: StatusDeps): Command {
  const cmd = new Command("usage").description(
    "Per-seat token telemetry over time (series, top-N burn and window comparison)",
  );
  const getDeps = (): StatusDeps =>
    depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };

  async function getClient(deps: StatusDeps): Promise<DaemonClient | null> {
    const status = await getDaemonStatus(deps.lifecycleDeps);
    if (!daemonStatusGuard(status)) return null;
    return deps.clientFactory(getDaemonUrl(status));
  }

  function handleHttpError(res: { status: number; data: unknown }, label: string, json?: boolean): boolean {
    if (res.status < 400) return false;
    if (json) {
      console.log(JSON.stringify(res.data, null, 2));
    } else {
      const p = (res.data ?? {}) as { error?: unknown };
      console.error(p.error ?? `${label} failed (HTTP ${res.status})`);
    }
    process.exitCode = res.status >= 500 ? 2 : 1;
    return true;
  }

  cmd
    .command("top")
    .description("top-N seats by token burn over the window")
    .option("--window <duration>", "look-back window (90m, 1h, 2d, or bare hours)", "1h")
    .option("--top <n>", "cap the ranking to N seats")
    .option("--json", "machine-readable (verbatim route payload)")
    .action(async (opts: { window: string; top?: string; json?: boolean }) => {
      const hours = parseWindowToHours(opts.window);
      if (hours === null) {
        console.error(
          `invalid --window "${opts.window}" — accepted forms: 90m, 1h, 2d, or bare hours like 1.5`,
        );
        process.exitCode = 1;
        return;
      }
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) return;
      const params = new URLSearchParams({ window_hours: String(hours) });
      if (opts.top !== undefined) params.set("top", opts.top);
      const res = await client.get<TopPayload>(`/api/telemetry/usage/top?${params.toString()}`);
      if (handleHttpError(res, "usage top", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      const body = res.data;
      if (body.ranked.length === 0 && body.unknown.length === 0) {
        console.log(`no usage samples in the last ${opts.window} — the series is empty`);
        return;
      }
      console.log(`TOP TOKEN BURN — last ${opts.window} (${body.totalRankedSeats} seats ranked)`);
      for (const [i, r] of body.ranked.entries()) {
        const winPart = r.windows
          .map((w) => `${w.window}: ${w.usedPercentLast ?? "?"}%${w.percentPerHour !== null ? ` (${w.percentPerHour >= 0 ? "+" : ""}${w.percentPerHour.toFixed(1)}%/h)` : ""}`)
          .join("  ");
        const resetPart = r.resets > 0 ? `  resets:${r.resets}` : "";
        console.log(
          `${i + 1}. ${r.seatSession}  ${Math.round(r.tokensPerHour).toLocaleString()} tok/h  (${r.tokensDelta.toLocaleString()} over ${r.spanHours.toFixed(1)}h, ${r.samples} samples)${resetPart}${winPart ? `  ${winPart}` : ""}`,
        );
      }
      for (const u of body.unknown) {
        console.log(`?  ${u.seatSession}  unknown (${u.reason})`); // honest rail — never a 0 row
      }
    });

  cmd
    .command("compare")
    .description("compare observed token burn per seat and rig across two adjacent windows")
    .option("--window <duration>", "length of each window (90m, 1h, 2d, or bare hours)", "1h")
    .option("--seat <session>", "filter to one seat session")
    .option("--json", "machine-readable comparison with null for unknown values")
    .action(async (opts: { window: string; seat?: string; json?: boolean }) => {
      const hours = parseWindowToHours(opts.window);
      const windowMs = Math.round((hours ?? 0) * 3_600_000);
      const end = Date.now();
      const start = new Date(end - 2 * windowMs);
      if (windowMs < 1 || !Number.isFinite(start.getTime())) {
        console.error(`invalid --window "${opts.window}" — use a duration of at least 1 ms within the supported date range, such as 90m, 1h, or 2d`);
        process.exitCode = 1;
        return;
      }
      const client = await getClient(getDeps());
      if (!client) return;
      const since = start.toISOString();
      const split = new Date(end - windowMs).toISOString();
      const until = new Date(end).toISOString();
      const params = new URLSearchParams({
        lane: "context", since, until, limit: String(COMPARE_SAMPLE_LIMIT + 1), include_rig: "true",
      });
      if (opts.seat) params.set("seat", opts.seat);
      const res = await client.get<{ rows: ContextSample[] }>(`/api/telemetry/usage/series?${params}`);
      if (handleHttpError(res, "usage compare", opts.json)) return;
      if (res.data.rows.length > COMPARE_SAMPLE_LIMIT) {
        const error = `usage compare found more than ${COMPARE_SAMPLE_LIMIT} samples — use a shorter --window or an individual --seat`;
        if (opts.json) console.log(JSON.stringify({ error }, null, 2));
        else console.error(error);
        process.exitCode = 1;
        return;
      }
      const seats = compareSamples(res.data.rows, split);
      const attribution = res.data.rows.some((row) => row.currentRig === undefined) ? "unavailable" : "current_registry";
      const groups = compareGroups(seats);
      if (opts.json) {
        console.log(JSON.stringify({
          previous: { since, until: split }, current: { since: split, until }, attribution, groups, seats,
        }, null, 2));
        return;
      }
      console.log(`OBSERVED TOKEN BURN — previous [${since}, ${split}), current [${split}, ${until})`);
      if (seats.length === 0) console.log("no context samples in either window");
      if (attribution === "unavailable") console.log("Rig attribution unavailable from this daemon.");
      if (groups.length) {
        console.log("RIGS (current membership, seats sampled in either window)");
        for (const group of groups) {
          const count = group.members.length;
          console.log(`${group.rig.name} [${group.rig.id}]  previous: ${groupWindowText(group.previous, count)}  current: ${groupWindowText(group.current, count)}  change: ${changeText(group)}`);
          for (const seat of group.members) {
            const share = (value: number | null) => value === null ? "unknown" : `${value.toFixed(1)}%`;
            const rank = seat.currentRank === null ? "?" : String(seat.currentRank);
            console.log(`  ${rank}. ${seatComparisonText(seat, seat.nodeId!)}  share of observed tokens: ${share(seat.previousSharePercent)} → ${share(seat.currentSharePercent)}`);
          }
        }
      }
      const unassigned = seats.filter((seat) => seat.currentRig === null);
      if (unassigned.length) console.log("SEATS WITHOUT RIG ATTRIBUTION");
      for (const seat of unassigned) {
        const rig = attribution === "unavailable" ? "rig unknown" : "unassigned";
        const identity = [rig, seat.nodeId].filter(Boolean).join(", ");
        console.log(seatComparisonText(seat, identity));
      }
    });

  cmd
    .command("cost")
    .description("what each seat's harness reports about cost, beside tokens: kind, source, window and coverage")
    .option("--seat <session>", "one seat session")
    .option("--json", "machine-readable (verbatim route payload)")
    .addHelpText("after", `
Claude seats show the statusline's cost.total_cost_usd: a client-side estimate, cumulative for one
native session since its last reset (not an invoice). Codex seats show tokens and that the inspected
method reports no cost. A missing figure reads as missing and an old one as stale, never as $0; no
subscription window is shown in dollars. Earlier cost values stay in rig usage series --lane context --json.
With usage.pi_cost_facts on (default off), Pi seats show Pi's model-priced estimate summed over
their own persisted session entries, each counted once; entries a fork copied in are shown apart and
not counted, and an entry without a cost is named, not counted as zero.
With usage.pi_openrouter_charge on as well (default off), OpenRouter's actual charge for those requests
is shown beside the estimate (never added to it), when the seat's OpenRouter key is the one OpenRig
forwarded; requests it can't charge are counted with the reason. Changes to either Pi switch take
effect when the seat next launches or resumes; a running seat keeps its launch selection. Outcomes
recorded while the switches were on stay visible.`)
    .action(async (opts: { seat?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) return;
      const params = new URLSearchParams();
      if (opts.seat) params.set("seat", opts.seat);
      const res = await client.get<CostPayload>(`/api/telemetry/usage/cost${params.size ? `?${params.toString()}` : ""}`);
      if (handleHttpError(res, "usage cost", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      const body = res.data;
      if (body.seats.length === 0) {
        console.log("no usage samples yet: no seat has reported tokens or cost");
        return;
      }
      for (const seat of body.seats) console.log(costLine(seat));
      console.log(body.note);
    });

  cmd
    .command("series")
    .description("raw per-seat usage samples, oldest first")
    .option("--seat <session>", "filter to one seat session")
    .option("--lane <lane>", "context | provider_window")
    .option("--since <iso>", "absolute lower bound on captured_at (inclusive)")
    .option("--until <iso>", "absolute upper bound on captured_at (exclusive)")
    .option("--limit <n>", "max rows")
    .option("--json", "machine-readable (verbatim route payload)")
    .action(async (opts: { seat?: string; lane?: string; since?: string; until?: string; limit?: string; json?: boolean }) => {
      const deps = getDeps();
      const client = await getClient(deps);
      if (!client) return;
      const params = new URLSearchParams();
      if (opts.seat) params.set("seat", opts.seat);
      if (opts.lane) params.set("lane", opts.lane);
      if (opts.since) params.set("since", opts.since);
      if (opts.until) params.set("until", opts.until);
      if (opts.limit) params.set("limit", opts.limit);
      const qs = params.toString();
      const res = await client.get<{ rows: Array<Record<string, unknown>>; advisories?: string[] }>(
        `/api/telemetry/usage/series${qs ? `?${qs}` : ""}`,
      );
      if (handleHttpError(res, "usage series", opts.json)) return;
      if (opts.json) {
        console.log(JSON.stringify(res.data, null, 2));
        return;
      }
      // An advisory (e.g. a bound that isn't a date or time) goes to stderr, so stdout stays the series.
      for (const advisory of res.data.advisories ?? []) console.error(`note: ${advisory}`);
      const rows = res.data.rows;
      if (rows.length === 0) {
        console.log("no samples match — the series is empty for this filter");
        return;
      }
      for (const r of rows) {
        const lane = r.lane === "provider_window"
          ? `${r.window} ${r.windowUsedPercent ?? "?"}%`
          : `tokens ${(r.totalInputTokens as number | null) ?? "?"}/${(r.totalOutputTokens as number | null) ?? "?"} used ${(r.usedPercentage as number | null) ?? "?"}%`;
        console.log(`${r.capturedAt}  ${r.seatSession}  [${r.lane}] ${lane}`);
      }
    });

  return cmd;
}
