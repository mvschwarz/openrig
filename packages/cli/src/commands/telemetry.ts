import { Command } from "commander";
import { DaemonClient } from "../client.js";
import { getDaemonStatus, getDaemonUrl, daemonStatusGuard } from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
interface ReadOptions {
    cursor?: string;
    start?: string;
    limit?: string;
    node?: string;
    rig?: string;
    qitem?: string;
    json?: boolean;
}
interface Page {
    stream: string;
    rows: unknown[];
    page: {
        scanned: number;
        returned: number;
        through: string;
        hasMore: boolean;
        nextCursor: string | null;
        restartCursor: string | null;
    };
    coverage: {
        status: string;
        gaps: Array<{
            code: string;
        }>;
        gapCount: number;
    };
}
interface OverheadShares { total: number; P: number; C: number; O: number; H: number; overhead: number }
interface OverheadReading {
    rig: { name: string };
    window: { since: string; until: string | null };
    observedAt: string;
    team: { shares: OverheadShares | null; seatsMeasured: number; seatsRough: number; tally: { calls: Record<string, number> } };
    seats: Array<{ logicalId: string; runtime: string | null; status: string; reason: string | null; rough: boolean; shares: OverheadShares | null; tally: { calls: Record<string, number> } | null;
        transcripts?: { read: number; unreadable: number; truncated?: boolean } }>;
    coverage: { seats: number; measured: number; noCalls: number; unknown: number };
}
const pct = (x: number) => `${Math.round(x * 100)}%`;
const callsOf = (t: { calls: Record<string, number> } | null) => (t ? Object.values(t.calls).reduce((a, b) => a + b, 0) : 0);
/** The human reading: the team's share, then one line per seat; a seat that couldn't be measured says why, never 0%, and a seat
 *  read only in part (a record it couldn't read, or more sessions than one read looks through) says so beside its number. */
const partialOf = (s: OverheadReading["seats"][number]): string | null => {
    const t = s.transcripts;
    if (!t) return null;
    const bits = [t.unreadable > 0 ? `${t.unreadable} unreadable` : "", t.truncated ? "oldest sessions not read" : ""].filter(Boolean);
    return bits.length ? `partial (${bits.join(", ")})` : null;
};
/** A first read of a rig with long transcripts takes seconds (it reads each file once, then only what is appended). */
const OVERHEAD_TIMEOUT_MS = 30_000;
export function overheadLines(r: OverheadReading): string[] {
    const out = [`${r.rig.name}: coordination overhead since ${r.window.since}${r.window.until ? ` until ${r.window.until}` : ""} (read ${r.observedAt})`];
    const t = r.team.shares;
    out.push(t ? `team ${pct(t.overhead)} of model cost on coordination (C ${pct(t.C)}, O ${pct(t.O)}; P ${pct(t.P)}, H ${pct(t.H)}) over ${callsOf(r.team.tally)} calls, ${r.team.seatsMeasured} seat(s)${r.team.seatsRough ? `, ${r.team.seatsRough} Codex (rough)` : ""}`
        : callsOf(r.team.tally) > 0
            ? `team: ${callsOf(r.team.tally)} calls over ${r.team.seatsMeasured} seat(s), no cost recorded, so no share to give`
            : "team: not measurable yet (no model calls read in this window)");
    for (const s of r.seats) {
        if (s.shares)
            out.push(`  ${s.logicalId}: ${pct(s.shares.overhead)} (C ${pct(s.shares.C)}, O ${pct(s.shares.O)}, P ${pct(s.shares.P)}, H ${pct(s.shares.H)}) ${callsOf(s.tally)} calls${s.rough ? ", rough" : ""}${partialOf(s) ? `, ${partialOf(s)}` : ""}`);
        else
            out.push(`  ${s.logicalId}: ${s.status === "no_calls" ? "no model calls in this window" : s.status === "measured" ? `${callsOf(s.tally)} calls, no cost recorded` : `not measurable (${s.reason ?? "unknown"})`}${s.status !== "unknown" && partialOf(s) ? `, ${partialOf(s)}` : ""}`);
    }
    const partial = r.seats.filter((s) => s.status !== "unknown" && partialOf(s)).length;
    out.push(`coverage: ${r.coverage.measured} measured, ${r.coverage.noCalls} without calls, ${r.coverage.unknown} unknown, of ${r.coverage.seats}${partial ? `; ${partial} read in part` : ""}`);
    out.push("the whole reading (per-seat tallies, the window's buckets, the method): add --json");
    return out;
}
/** Thin, single-page consumer: a printed cursor is never automatically followed. */
export function telemetryCommand(depsOverride?: StatusDeps): Command {
    const command = new Command("telemetry").description("Read retained metadata one bounded page at a time, with explicit history gaps, or one rig's coordination overhead (counts only)");
    const read = async (path: string, opts: ReadOptions) => {
        const deps = depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };
        const daemon = await getDaemonStatus(deps.lifecycleDeps);
        if (!daemonStatusGuard(daemon, { json: opts.json }))
            return;
        const params = new URLSearchParams();
        for (const [key, value] of Object.entries({ cursor: opts.cursor, start: opts.start, limit: opts.limit, nodeId: opts.node, rigId: opts.rig, qitemId: opts.qitem })) {
            if (value !== undefined)
                params.set(key, value);
        }
        const response = await deps.clientFactory(getDaemonUrl(daemon)).get<Page & {
            error?: string;
        }>(`/api/telemetry/v1/${path}?${params.toString()}`);
        if (opts.json)
            console.log(JSON.stringify(response.data, null, 2));
        else if (response.status >= 400)
            console.error(response.data.error ?? "Telemetry read unavailable");
        else {
            const { rows, page, coverage } = response.data;
            console.log(`${response.data.stream}: ${page.returned} returned, ${page.scanned} scanned; coverage ${coverage.status}; through ${page.through}`);
            for (const row of rows)
                console.log(JSON.stringify(row));
            for (const entry of coverage.gaps)
                console.log(`Gap: ${entry.code}`);
            if (coverage.gapCount > coverage.gaps.length)
                console.log(`Additional gaps: ${coverage.gapCount - coverage.gaps.length}`);
            if (page.hasMore)
                console.log("More retained metadata remains; this command read one page.");
            if (page.nextCursor)
                console.log(`Next cursor: ${page.nextCursor}`);
            if (page.restartCursor)
                console.log(`Fresh-start cursor (previous history unverified): ${page.restartCursor}`);
        }
        if (response.status >= 400)
            process.exitCode = response.status >= 500 ? 2 : 1;
    };
    const paging = (cmd: Command) => cmd.option("--cursor <token>", "Opaque cursor from this stream and filter")
        .option("--limit <n>", "Source-row cap, at most 128")
        .option("--json", "Return the complete versioned page and coverage envelope");
    paging(command.command("events").description("Event metadata only; no payload content"))
        .option("--start <mode>", "latest (default) or retained, for a new window")
        .option("--node <id>", "Filter the bounded source page by immutable node ID")
        .option("--rig <id>", "Filter the bounded source page by immutable rig ID")
        .action((opts: ReadOptions) => read("events", opts));
    paging(command.command("transitions").description("Active and archived queue-transition metadata"))
        .option("--start <mode>", "latest (default) or retained, for a new window")
        .option("--qitem <id>", "Filter the bounded source page by exact queue item ID")
        .action((opts: ReadOptions) => read("queue-transitions", opts));
    command.command("overhead")
        .description("Coordination overhead for one rig: the share of its seats' model spend that went on coordinating, from their transcripts (counts only)")
        .requiredOption("--rig <name>", "Rig name or immutable rig ID")
        .option("--since <iso>", "Window start, ISO UTC (default: when the rig started)")
        .option("--until <iso>", "Window end, ISO UTC (default: now)")
        .option("--buckets <n>", "Also split the window into n buckets for the team's share over time (1-96; in --json's `series`)")
        .option("--json", "Return the complete reading: per seat, team, coverage and method")
        .action(async (opts: { rig: string; since?: string; until?: string; buckets?: string; json?: boolean }) => {
        const deps = depsOverride ?? { lifecycleDeps: realDeps(), clientFactory: (url: string) => new DaemonClient(url) };
        const daemon = await getDaemonStatus(deps.lifecycleDeps);
        if (!daemonStatusGuard(daemon, { json: opts.json }))
            return;
        const params = new URLSearchParams({ rig: opts.rig });
        for (const [key, value] of Object.entries({ since: opts.since, until: opts.until, buckets: opts.buckets })) {
            if (value !== undefined)
                params.set(key, value);
        }
        const response = await deps.clientFactory(getDaemonUrl(daemon)).get<OverheadReading & { error?: string }>(`/api/telemetry/overhead?${params.toString()}`, { timeoutMs: OVERHEAD_TIMEOUT_MS });
        if (opts.json)
            console.log(JSON.stringify(response.data, null, 2));
        else if (response.status >= 400)
            console.error(response.data.error ?? "Coordination overhead unavailable");
        else
            for (const line of overheadLines(response.data))
                console.log(line);
        if (response.status >= 400)
            process.exitCode = response.status >= 500 ? 2 : 1;
    });
    paging(command.command("tenures").argument("<node-id>").description("Newest retained occupant tenures for one immutable node (default 32)"))
        .action((node: string, opts: ReadOptions) => read(`nodes/${encodeURIComponent(node)}/tenures`, opts));
    return command;
}
