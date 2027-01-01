import { Command } from "commander";
import { resolveEffectiveHost } from "../host-selection.js";
import { DaemonClient, DaemonConnectionError, DaemonResponseError } from "../client.js";
import { getDaemonStatus, getDaemonUrl , daemonStatusGuard} from "../daemon-lifecycle.js";
import { realDeps } from "./daemon.js";
import type { StatusDeps } from "./status.js";
import { loadHostRegistry, resolveHost, hostDisplayTarget } from "../host-registry.js";
import { emitCrossHostError, emitRemoteHttpFailure } from "../cross-host-cli-helpers.js";
import { requestMayHaveArrived, runRemoteHttpOp } from "../remote-host-ops.js";
import { resolveContextRef, walkSizedWarning } from "../context-resolve.js";
import { resolveSenderSession, SENDER_FALLBACK } from "../sender-identity.js";
import { anyHeld, heldSuffix, refuseEmptyMessage } from "./send.js";
import { readMessageFile, TEXT_FILE_HELP } from "../prose-input.js";
import { writeCheckAdvisoryLines, writeCheckRefusalLine } from "../write-check-output.js";

/**
 * OPR.0.4.6.MH4 C3 — the cross-host broadcast deadline, named at the call
 * site (arch delivery-lane note (a)): the remote route responds only after
 * the ORIGIN daemon's per-target fan-out loop completes, so a many-seat rig
 * needs more than the 5s read-class default.
 */
const BROADCAST_REMOTE_TIMEOUT_MS = 30_000;

/**
 * The local broadcast deadline. The daemon answers after its sequential per-recipient fan-out, which
 * takes about 0.5 to 2 s per seat, so the 5 s read-class default cut a 91-seat rig after 2 to 5 seats.
 * This covers about 150 seats at 2 s each; --timeout <seconds> sets it per run (local and --host).
 */
const BROADCAST_LOCAL_TIMEOUT_MS = 300_000;

export interface BroadcastDeps extends StatusDeps {
  /** Test seam: inject a registry loader so no real ~/.openrig is touched. */
  hostRegistryLoader?: () => ReturnType<typeof loadHostRegistry>;
}

export function broadcastCommand(depsOverride?: BroadcastDeps): Command {
  const cmd = new Command("broadcast").description("Send a message to multiple agent sessions");
  const getDeps = (): BroadcastDeps => depsOverride ?? {
    lifecycleDeps: realDeps(),
    clientFactory: (url: string) => new DaemonClient(url),
  };

  cmd
    .argument("[text]", "Message text to broadcast (optional with --context; or --text-file)")
    .option("--text-file <path>", TEXT_FILE_HELP)
    .option("--rig <name>", "Broadcast to all sessions in a rig")
    .option("--pod <name>", "Broadcast to matching pod names across all rigs unless --rig is set")
    .option("--force", "Back-compat no-op: a mid-task/busy pane already sends-with-advisory by default; --force never bypasses the interactive-prompt/permission guard")
    .option("--host <id>", "Broadcast on a remote host declared in ~/.openrig/hosts.yaml (http hosts only — CLI-direct to the remote daemon's fan-out)")
    .option("--context <ref>", "Broadcast a context pack by its path-like ref (e.g. packs/fleet-update). Resolved content is fanned out; an oversized ref is flagged 'walk-sized'.")
    .option("--timeout <seconds>", `How long to wait for the per-recipient results (default: ${BROADCAST_LOCAL_TIMEOUT_MS / 1000} s locally, ${BROADCAST_REMOTE_TIMEOUT_MS / 1000} s with --host)`)
    .option("--json", "JSON output for agents")
    .addHelpText("after", `
Examples:
  rig broadcast --rig my-rig "Checkpoint review complete. Resume work."
  rig broadcast --pod dev "New task spec at docs/planning/next-task.md"
  rig broadcast "System maintenance in 5 minutes."
  rig broadcast --rig my-rig "message" --json
  rig broadcast --host vps-b --rig remote-rig "coordinate the remote factory"

Without --rig or --pod, broadcasts to ALL running tmux sessions plus any attached external_cli nodes across all rigs.
Unsupported external_cli targets are returned as explicit per-target failures in the result.

--host broadcasts on a remote host declared in ~/.openrig/hosts.yaml,
CLI-direct against that daemon's shipped broadcast fan-out (http-registered
hosts, e.g. pair-registered; an ssh-registered host fails with the structured
transport-requirement error). The REMOTE daemon resolves --rig/--pod on ITS
topology and its per-target results print verbatim — a partial fan-out exits
non-zero exactly as a local one does. The positional is message text (never
parsed as a target), so broadcast takes --host or the persisted host
selection, not the agent@rig@host sugar.

A held recipient ("retained, not delivered"; rig seat held-messages lists it)
makes the broadcast exit 1, as a failed one does. The summary counts it as
held, not delivered ("1/3 delivered, 1 held"), and the other recipients'
sends stand. A nonzero exit is not blanket permission to resend: a lost
response may have delivered, and a retained draft-only attempt may still have
recovery pending. Inspect the recorded outcome before deciding what to do.

The daemon answers once it has tried every recipient. If this command stops
waiting first, the daemon keeps going through the recipients (an older daemon
stops the ones it had not started): check each recipient's outcome with
rig queue outbox-list <your seat> before any retry, since retrying the whole
broadcast can duplicate the message.`)
    .action(async (text: string | undefined, opts: { textFile?: string; rig?: string; pod?: string; force?: boolean; host?: string; context?: string; timeout?: string; json?: boolean }) => {
      // OPR.0.4.6.MH4 C3 — explicit --host > persisted selection. Broadcast
      // has NO session-target operand (the positional is message text, which
      // must never be sugar-parsed), so the §4 sugar does not apply here.
      opts.host = resolveEffectiveHost(opts.host);
      if (opts.textFile !== undefined) {
        const fileText = await readMessageFile(opts.textFile, text, undefined, Boolean(opts.json));
        if (fileText === undefined) return;
        text = fileText;
      }
      const deps = getDeps();

      // Atom 6b: --context is a LOCAL broadcast in v1 (cross-host --context is a
      // follow-on); the message is optional when --context supplies the payload.
      if (opts.context && opts.host) {
        console.error("--context is supported on a LOCAL broadcast in v1 (not with --host).");
        process.exitCode = 1;
        return;
      }
      if (text === undefined && !opts.context) {
        console.error("Provide a message to broadcast (or --context <ref>).");
        process.exitCode = 1;
        return;
      }
      if (!opts.context && refuseEmptyMessage(text!, "broadcast", Boolean(opts.json))) return;
      const timeoutMs = parseTimeoutMs(opts.timeout);
      if (timeoutMs === null) {
        console.error(`--timeout must be a positive number of seconds, at most ${MAX_TIMEOUT_S} (got '${opts.timeout}'). Nothing was sent.`);
        process.exitCode = 1;
        return;
      }

      // P18 DELIVER-AND-LABEL — the seat boundary no longer refuses. Resolve the broadcasting seat from the
      // seat env; when it is unresolvable the broadcast STILL proceeds carrying the honest `<unknown sender>`
      // marker (so the anti-storm scale header is always present — no session-less storm), delivered-and-
      // labelled rather than refused. `seatSender` is `string | undefined`, threaded to both dispatch paths.
      // Mirrors the daemon half, which delivers-and-labels the header-absent write (no 401).
      const seatSender = resolveSenderSession();

      // --- Cross-host path (CLI-direct POST to the remote daemon's shipped
      // /api/transport/broadcast; its own fan-out engine resolves the
      // TargetSpec on ITS topology; daemon untouched). ---
      if (opts.host) {
        // text is validated-defined here: --context is rejected with --host, and
        // the (no text && no context) guard above requires it on the host path.
        await runCrossHostBroadcast(opts.host, text!, opts, deps, seatSender, timeoutMs);
        return;
      }

      const status = await getDaemonStatus(deps.lifecycleDeps);

      if (!daemonStatusGuard(status)) return;

      const client = deps.clientFactory(getDaemonUrl(status));

      // Atom 6b: --context resolves a pack ref to its whole content (all-or-nothing
      // — a missing member aborts before any fan-out) and delivers it. A message +
      // --context fans out the message then the context, blank-line separated.
      let payload = text ?? "";
      if (opts.context) {
        let resolved;
        try {
          resolved = await resolveContextRef(client, opts.context);
        } catch (err) {
          console.error((err as Error).message);
          process.exitCode = 1;
          return;
        }
        payload = text && text.length > 0 ? `${text}\n\n${resolved.text}` : resolved.text;
        const warn = walkSizedWarning(resolved);
        if (warn && !opts.json) console.log(`Advisory: ${warn}`);
      }
      if (refuseEmptyMessage(payload, "broadcast", Boolean(opts.json))) return;
      const body: Record<string, unknown> = { text: payload, force: opts.force };
      if (opts.rig) body.rig = opts.rig;
      if (opts.pod) body.pod = opts.pod;
      // Send/broadcast header (ruling 03c35295): identify the broadcasting seat so the daemon fan-out
      // WRAPS each recipient with the scale header ("broadcast to <rig> (N seats)" / topology) instead
      // of delivering raw — a recipient tells it was a broadcast header-alone (the anti-storm teeth).
      // P18: `seatSender` is the broadcasting seat, or the `<unknown sender>` fall-open when unresolvable —
      // the marker is ALWAYS present so its PRESENCE stays the anti-storm signal to WRAP each recipient with
      // the scale header. Its VALUE is ignored daemon-side (the fan-out derives From: from the transport
      // header). An env-less broadcast delivers-and-labels rather than refusing.
      body.envelopeSender = seatSender ?? SENDER_FALLBACK;

      let res;
      try {
        res = await client.post<Record<string, unknown>>("/api/transport/broadcast", body, { timeoutMs: timeoutMs ?? BROADCAST_LOCAL_TIMEOUT_MS });
      } catch (err) {
        // A timeout, or a connection lost after the request may have arrived: the fan-out may be running. A 2xx
        // answer that could not be read came after the fan-out ended (the route answers 2xx only then). A non-2xx
        // one (the daemon's plain-text 500 when the route throws) may come from a fan-out that stopped partway.
        if (!(err instanceof DaemonResponseError) && !(err instanceof DaemonConnectionError && requestMayHaveArrived(err))) throw err;
        const how = !(err instanceof DaemonResponseError) ? "running" : err.status >= 200 && err.status < 300 ? "ended" : "failed";
        renderLocalBroadcastTimeout(err as Error, seatSender, Boolean(opts.json), how);
        process.exitCode = 1;
        return;
      }

      if (opts.json) {
        console.log(JSON.stringify(res.data));
        const results = ((res.data as Record<string, unknown>)["results"] as Array<{ ok: boolean; outcome?: string }> | undefined) ?? [];
        if (res.status >= 400 || (res.data["indeterminateNative"] as number) > 0 || results.some((r) => !r.ok) || anyHeld(results)) process.exitCode = 1;
        return;
      }

      if (res.status >= 400) {
        const error = (res.data as Record<string, unknown>)["error"] as string | undefined;
        console.error(writeCheckRefusalLine(res.data) ?? error ?? `Broadcast failed (HTTP ${res.status})`);
        process.exitCode = 1;
        return;
      }

      renderBroadcastResults(res.data as Record<string, unknown>);
    });

  return cmd;
}

/**
 * OPR.0.4.6.MH4 C3 — cross-host broadcast over http, CLI-DIRECT to the
 * remote daemon's shipped POST /api/transport/broadcast (zero daemon-side
 * changes). The body is the LOCAL shape verbatim ({text, force, rig?,
 * pod?}); the ORIGIN daemon's own fan-out engine resolves the TargetSpec on
 * ITS topology and returns per-target results, printed VERBATIM — per-target
 * honesty is passthrough, never summarized; a partial fan-out exits non-zero
 * exactly as the local path does. Deadline: BROADCAST_REMOTE_TIMEOUT_MS
 * (named — a full fan-out outlives the read-class default).
 */
async function runCrossHostBroadcast(
  hostId: string,
  text: string,
  opts: { rig?: string; pod?: string; force?: boolean; json?: boolean },
  deps: BroadcastDeps,
  seatSender: string | undefined = undefined,
  timeoutMs: number | undefined = undefined,
): Promise<void> {
  const loader = deps.hostRegistryLoader ?? loadHostRegistry;
  const registry = loader();
  if (!registry.ok) {
    emitCrossHostError(hostId, "registry-load-failed", registry.error, opts.json);
    return;
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) {
    emitCrossHostError(hostId, "unknown-host", resolved.error, opts.json);
    return;
  }
  const host = resolved.host;

  const body: Record<string, unknown> = { text, force: opts.force };
  if (opts.rig) body.rig = opts.rig;
  if (opts.pod) body.pod = opts.pod;
  // P21 cross-host broadcast fix + P18: ADD the enveloped-fan-out marker (a rebuild once dropped it, so the
  // remote rendered RAW while the local path wrapped). `seatSender` is the origin seat, or the
  // `<unknown sender>` fall-open when unresolvable — the marker is ALWAYS present. The DaemonClient
  // auto-stamps X-OpenRig-Session=origin env on this POST (client.ts:171, P18 chokepoint), so the remote
  // derives From: from the transport; the marker VALUE is ignored. No extra-headers stamp (that would be a
  // second origin of an already-stamped header).
  body.envelopeSender = seatSender ?? SENDER_FALLBACK;

  const result = await runRemoteHttpOp(hostId, "POST", "/api/transport/broadcast", body, deps, {
    timeoutMs: timeoutMs ?? BROADCAST_REMOTE_TIMEOUT_MS,
  });

  // The remote records the per-recipient rows under the sender the request carried: for --host, the origin triple
  // member@rig@<origin host> when this host's id is known, and outbox-list there doesn't widen a name that isn't its seat.
  const recordedSender = result.sender ?? seatSender;
  const hint = result.ok || !result.outcomeUnknown ? undefined : recordedSender
    ? `the broadcast may still be running on ${host.id}. Don't retry the whole broadcast: that can duplicate the message. A missing receipt is not proof of non-delivery: check each recipient's outcome in ${recordedSender}'s outbox on ${host.id} (on that host: rig queue outbox-list ${recordedSender} --limit 1000) before resending only to the ones recorded as failed.`
    : `the broadcast may still be running on ${host.id}. Don't retry the whole broadcast: that can duplicate the message. It had no sender identity, so that host keeps no per-recipient record of it: check the recipients there with rig capture <seat> --host ${host.id} before resending to any.`;

  if (opts.json) {
    console.log(JSON.stringify({
      cross_host: { host: host.id, target: hostDisplayTarget(host), transport: "http" },
      result,
      ...(hint ? { hint } : {}),
    }));
    const results = ((result.data as Record<string, unknown> | undefined)?.["results"] as Array<{ ok: boolean; outcome?: string }> | undefined) ?? [];
    if (!result.ok || ((result.data as Record<string, unknown> | undefined)?.["indeterminateNative"] as number) > 0 || results.some((r) => !r.ok) || anyHeld(results)) process.exitCode = 1;
    return;
  }

  if (!result.ok) {
    { const refused = writeCheckRefusalLine(result.data); if (refused) console.error(refused); }
    emitRemoteHttpFailure(host.id, hostDisplayTarget(host), result, false, hint);
    return;
  }

  console.log(`[via host=${host.id} (${hostDisplayTarget(host)})]`);
  renderBroadcastResults((result.data ?? {}) as Record<string, unknown>);
}

/** The largest --timeout a timer holds (setTimeout's 2^31 - 1 ms); a larger delay would fire at once. */
const MAX_TIMEOUT_S = Math.floor(2_147_483_647 / 1000);

function parseTimeoutMs(value: string | undefined): number | undefined | null {
  if (value === undefined) return undefined;
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > MAX_TIMEOUT_S) return null;
  return Math.ceil(seconds * 1000);
}

/**
 * A local broadcast this command stopped waiting for. `rig broadcast` sends no waitForIdleMs, so the
 * daemon's fan-out keeps running after the request goes away and, for a broadcast with a sender, records
 * each recipient's outcome in the sender's outbox when it ends. Point there instead of a bare "outcome
 * UNKNOWN": resending the whole broadcast duplicates it at the recipients that already have it.
 */
function renderLocalBroadcastTimeout(err: Error, seatSender: string | undefined, json: boolean, how: "running" | "ended" | "failed"): void {
  const ended = how === "ended";
  const consequence = how === "ended"
    ? "The daemon went through the recipients, but its answer could not be read."
    : how === "failed"
      ? "The daemon answered with an error, possibly from a fan-out that stopped partway: some recipients may have the message, and this broadcast's per-recipient record may be missing."
      : "The broadcast may still be running: the daemon keeps going through the recipients after this command stops waiting.";
  const outboxCommand = seatSender ? `rig queue outbox-list ${seatSender} --limit 1000` : undefined;
  const action = how === "failed"
    ? `Don't retry the whole broadcast: that can duplicate the message. Check the recipients with rig capture before resending to any${outboxCommand ? ` (rows in '${outboxCommand}' may be missing for this broadcast)` : ""}.`
    : outboxCommand
    ? `Don't retry the whole broadcast: that can duplicate the message. Read each recipient's outcome with '${outboxCommand}' (this broadcast's rows are the newest, written when its fan-out ends); a missing receipt is not proof of non-delivery. Resend only to the recipients recorded as failed (rig send --to <a>,<b>); a retained one is held for its seat and is typed later (rig seat held-messages), and check any other with rig capture first.${ended ? "" : " Raise --timeout for a large fan-out."}`
    : `Don't retry the whole broadcast: that can duplicate the message. This broadcast had no sender identity, so the daemon keeps no per-recipient record of it: check the recipients with rig capture before resending to any.${ended ? "" : " Raise --timeout for a large fan-out."}`;
  if (json) {
    console.log(JSON.stringify({ error: { fact: err.message, consequence, action, ...(outboxCommand && how !== "failed" ? { outboxCommand } : {}) } }));
    return;
  }
  console.error(err.message);
  console.error(`  ${consequence}`);
  console.error(`  ${action}`);
}

/** One renderer, two callers — the remote route returns the same shape the
 *  local route does, so per-target honesty prints identically. A partial
 *  fan-out sets a non-zero exit either way. */
function renderBroadcastResults(data: Record<string, unknown>): void {
  const results = (data["results"] as Array<{ sessionName: string; ok: boolean; error?: string; warning?: string; inputPhase?: string; sent?: boolean; outcome?: string; runnerReceipt?: { requestId: string; stage: string; reconciliation?: string; erasedAt?: string; result?: { submissionUnknown?: boolean } }; managedCompaction?: { notice?: unknown }; usageLimit?: { notice?: unknown }; inputRequest?: { notice?: unknown } }>) ?? [];
  for (const r of results) {
    if (r.runnerReceipt) {
      const receipt = r.runnerReceipt;
      console.log(`${r.sessionName}: ${receipt.reconciliation || receipt.erasedAt || receipt.result?.submissionUnknown ? "native effect unknown" : `native receipt ${receipt.stage}`}; request ${receipt.requestId}`);
    } else if (r.outcome === "retained") {
      // A guard or the seat's setting held it: nothing was typed, so it isn't "sent" (as `rig send` says).
      console.log(`${r.sessionName}: retained, not delivered; inspect with rig seat held-messages`);
    } else if (r.ok) {
      console.log(`${r.sessionName}: sent`);
    } else if (r.inputPhase === "attempted" || r.inputPhase === "written" || r.sent === true) {
      // The daemon records this recipient's receipt as indeterminate (#2507): its text or Enter may have reached it.
      console.log(`${r.sessionName ? `${r.sessionName}: ` : ""}UNCONFIRMED — ${r.error ?? "unknown error"}; the text may have reached it, so check with rig capture before resending`);
    } else {
      // A target that resolved to no sessions has no name to report.
      console.log(`${r.sessionName ? `${r.sessionName}: ` : ""}FAILED — ${r.error ?? "unknown error"}`);
    }
    // The recipient's own advisory (a busy pane sent to with an advisory, say), under its line, as rig send prints one.
    if (r.warning) console.log(`${r.sessionName}: Advisory: ${r.warning}`);
    if (typeof r.managedCompaction?.notice === "string") console.log(`Notice: ${r.managedCompaction.notice}`);
    if (typeof r.usageLimit?.notice === "string") console.log(`Notice: ${r.usageLimit.notice}`);
    if (typeof r.inputRequest?.notice === "string") console.log(`Notice: ${r.inputRequest.notice}`);
  }
  console.log(`${data["sent"]}/${data["total"]} delivered${heldSuffix(results)}${data["pendingNative"] ? `; ${data["pendingNative"]} native pending` : ""}${data["indeterminateNative"] ? `; ${data["indeterminateNative"]} native effect unknown` : ""}`);
  // S2 (OPR.0.5.4.3): surface additive advisories (e.g. the unknown-sender
  // sign-it notice) — an env-less operator must see it, not "sent" lines alone.
  const advisory = data["warning"] as string | undefined;
  if (advisory) {
    console.log(`Advisory: ${advisory}`);
  }
  // A write check that failed open (here, or on the host this broadcast was forwarded to) says so.
  for (const line of writeCheckAdvisoryLines(data)) console.log(line);

  // A held recipient wasn't delivered either: it exits 1 too, counted as held, not as failed.
  if ((data["failed"] as number) > 0 || (data["indeterminateNative"] as number) > 0 || results.some((r) => !r.ok) || anyHeld(results)) {
    process.exitCode = 1;
  }
}
