import { transportSenderSession } from "./require-sender-identity.js";
import { physicalSessionName } from "../domain/session-registry.js";
import { Hono } from "hono";
import { shellQuote } from "../adapters/shell-quote.js";
import type Database from "better-sqlite3";
import type { ClaudeCompactionEnforcer, ManualCompactionOutcome, PreparationState } from "../domain/claude-compaction-enforcer.js";
import { compactionBasisPercentage, type ContextUsageStore } from "../domain/context-usage-store.js";
import type { SessionTransport } from "../domain/session-transport.js";
import type { PiCompactionService } from "../domain/pi-compaction-service.js";
import { authBearerTokenMiddleware } from "../middleware/auth-bearer-token.js";
import { packetRetention } from "../domain/compaction-packet-retention.js";
import { getOpenRigHome } from "../openrig-compat.js";

/**
 * OPR.0.4.3.14 — manual configurable compaction trigger route.
 *
 * POST /api/compaction/trigger { session } drives the SAME guided compaction
 * lifecycle the auto-policy runs, on demand, for one Claude seat. Mirrors the
 * /api/transport/send auth + resolveSessions ambiguity/404/409 pattern.
 *
 * The route resolves the target to a node + runtime and reads the EXISTING
 * context-usage projection BEFORE triggering — it never invents usage values.
 * The enforcer owns the reject reasons (non-Claude / no-usage) so there is one
 * source of truth for the guided-sequence contract.
 */
export function compactionRoutes(opts?: { bearerToken?: string | null; home?: string }): Hono {
  const router = new Hono();
  router.use("*", authBearerTokenMiddleware({ expectedToken: opts?.bearerToken ?? null, diagnosticContext: "terminal" }));

  // #4249: restore-packet claims and the opt-in packet limit. Nothing here runs on its own: a limit is given on each call, there is
  // no default and no standing setting, and apply is only ever this explicit request.
  const packetBody = async (c: { req: { json(): Promise<unknown> } }): Promise<Record<string, unknown>> => {
    const body = await c.req.json().catch(() => ({}));
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  };
  // Absent or null: not set. Anything but a whole number of 1 or more is refused, not rounded or defaulted.
  const packetLimit = (body: Record<string, unknown>): { limit: number | null } | { invalid: true } => {
    if (body.limit === undefined || body.limit === null) return { limit: null };
    return Number.isInteger(body.limit) && (body.limit as number) >= 1 ? { limit: body.limit as number } : { invalid: true };
  };
  const packetModule = () => packetRetention();
  const unavailable = (c: { json(value: unknown, status: 503): Response }) =>
    c.json({ error: "retention_unavailable", message: "The restore-packet module could not be loaded; nothing was changed." }, 503);

  // The packet folder could not be read: not an empty folder. Nothing was changed.
  const unreadable = (c: { json(value: unknown, status: 503): Response }) =>
    c.json({ error: "retention_unreadable", message: "The restore-packet folder could not be read; nothing was changed." }, 503);

  router.post("/packets/preview", async (c) => {
    const retention = packetModule();
    if (!retention) return unavailable(c);
    const limit = packetLimit(await packetBody(c));
    if ("invalid" in limit) return c.json({ error: "limit_invalid", message: "limit must be a whole number of 1 or more" }, 400);
    try { return c.json(retention.preview({ home: opts?.home ?? getOpenRigHome(), limit: limit.limit })); } catch { return unreadable(c); }
  });

  router.post("/packets/apply", async (c) => {
    const retention = packetModule();
    if (!retention) return unavailable(c);
    const limit = packetLimit(await packetBody(c));
    if ("invalid" in limit) return c.json({ error: "limit_invalid", message: "limit must be a whole number of 1 or more" }, 400);
    if (limit.limit === null) return c.json({ error: "limit_required", message: "apply needs an explicit limit: there is no default and no standing setting" }, 400);
    try { return c.json(retention.apply({ home: opts?.home ?? getOpenRigHome(), limit: limit.limit })); } catch { return unreadable(c); }
  });

  // A later lookup by exact job and session takes a fresh claim before anything is read, or comes back unavailable with what the
  // same-session transcript rebuild has (#4349).
  router.post("/packets/claim", async (c) => {
    const retention = packetModule();
    if (!retention) return unavailable(c);
    const body = await packetBody(c);
    const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
    const session = text(body.session), jobId = text(body.jobId), occupant = text(body.occupant);
    const attemptId = body.attemptId === null || body.attemptId === undefined ? null : text(body.attemptId);
    if (!session || !jobId || !occupant || !retention.validIdentity(session, jobId) || (body.attemptId !== null && body.attemptId !== undefined && !attemptId)) {
      return c.json({ error: "claim_invalid", message: "claim needs session, jobId and occupant (and attemptId, when there is one): a hold is taken for one exact packet and one reader" }, 400);
    }
    const result = retention.lookupPacket({ home: opts?.home ?? getOpenRigHome(), session, jobId, attemptId, occupant, reader: "lookup" });
    if (result.ok) return c.json(result);
    return c.json(result, result.reason === "unknown" ? 503 : 409);
  });

  router.post("/packets/release", async (c) => {
    const retention = packetModule();
    if (!retention) return unavailable(c);
    const body = await packetBody(c);
    const text = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
    const session = text(body.session), jobId = text(body.jobId), claimId = text(body.claimId), occupant = text(body.occupant);
    const attemptId = body.attemptId === null ? null : text(body.attemptId);
    if (!session || !jobId || !claimId || !occupant || !retention.validIdentity(session, jobId) || (body.attemptId !== null && !attemptId)) {
      return c.json({ error: "release_invalid", message: "release needs session, jobId, claimId, attemptId (or null) and occupant: a claim is released only by the identity it was taken for" }, 400);
    }
    const result = retention.releaseClaim({ home: opts?.home ?? getOpenRigHome(), session, jobId, claimId, attemptId, occupant });
    if (result.ok) return c.json(result);
    const status = result.reason === "mismatch" ? 409 : result.reason === "not-found" ? 404 : 503;
    return c.json(result, status);
  });

  router.post("/trigger", async (c) => {
    const enforcer = c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined;
    const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
    const usageStore = c.get("contextUsageStore" as never) as ContextUsageStore | undefined;
    const db = c.get("db" as never) as Database.Database | undefined;

    if (!transport || !db) {
      return c.json({
        ok: false,
        reason: "compaction_unavailable",
        error: "Manual compaction is not available on this daemon (enforcer/transport/context-usage not wired).",
      }, 503);
    }

    type TriggerBody = { session?: string; skipMap?: boolean; earlyAck?: boolean };
    const body: TriggerBody = await c.req.json<TriggerBody>().catch(() => ({}));
    if (!body.session) {
      return c.json({ ok: false, error: "Missing required field: session" }, 400);
    }
    if (body.skipMap !== undefined && typeof body.skipMap !== "boolean") return c.json({ ok: false, error: "skipMap must be boolean" }, 400);
    if (body.earlyAck !== undefined && typeof body.earlyAck !== "boolean") return c.json({ ok: false, error: "earlyAck must be boolean" }, 400);
    const sessionName = physicalSessionName(db, body.session);

    // Ambiguity / existence check — mirror /send (409 ambiguous, 404 not found).
    const resolved = await transport.resolveSessions({ session: sessionName });
    if (!resolved.ok) {
      const status = resolved.code === "ambiguous" ? 409 : 404;
      return c.json({ ok: false, error: resolved.error }, status);
    }

    // Resolve the DB node id + runtime for the latest session row.
    const row = latestSeatNode(db, sessionName);
    if (!row) {
      return c.json({
        ok: false,
        reason: "session_missing",
        error: `Session '${sessionName}' not found. Check session names with: rig ps --nodes`,
      }, 404);
    }

    if (row.runtime === "pi") {
      if (body.earlyAck) return c.json({ ok: false, session: sessionName, runtime: "pi",
        reason: "early_ack_unsupported", error: "Early compaction acknowledgement is available only for Claude Code seats." }, 422);
      const service = c.get("piCompactionService" as never) as PiCompactionService | undefined;
      if (!service) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);
      // The caller's actor reaches the same terminal-policy check the Claude path uses.
      const outcome = await service.trigger({ nodeId: row.node_id, sessionName, runtime: row.runtime },
        { source: "caller", session: transportSenderSession(c) ?? null });
      if (outcome.triggered) return c.json({ ok: true, session: sessionName, runtime: "pi",
        attemptId: outcome.attemptId, stage: outcome.stage, ...(outcome.detail ? { error: outcome.detail } : {}) });
      const status = outcome.reason === "unsupported" || outcome.reason === "runtime_filter"
        || outcome.reason === "terminal_policy_refused" ? 422
        : outcome.reason === "session_missing" || outcome.reason === "guard_target_unknown" ? 404
        : outcome.reason === "tmux_unavailable" ? 503
        : outcome.reason === "send_failed" || outcome.reason === "submit_failed" ? 502 : 409;
      return c.json({ ok: false, session: sessionName, runtime: "pi", reason: outcome.reason,
        ...(outcome.detail ? { error: outcome.detail } : {}) }, status);
    }
    if (!enforcer || !usageStore) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);

    // Read the KNOWN context-usage projection BEFORE triggering. When usage is
    // absent / stale / unknown we pass null (never invent a value); an explicit
    // manual request doesn't depend on the threshold, so it proceeds without it.
    const usage = usageStore.getForNode(row.node_id, sessionName);
    const input = {
      nodeId: row.node_id, sessionName, runtime: row.runtime, cwd: row.cwd,
      usedPercentage: usage.availability === "known" ? compactionBasisPercentage(usage) : null,
      transcriptPath: usage.transcriptPath, sessionId: usage.sessionId,
    };
    // This is the OPERATOR's manual-trigger verb (bearer-auth'd); the resulting sequence is
    // drain-exempt while auto-compaction is disabled. GHOST-STAGE fix (a) actor-gate: automation
    // paths that do NOT set this are NOT exempt, so they cannot launder a drain past the gate.
    const options = { operatorInitiated: true, skipMap: body.skipMap === true,
      actor: { source: "caller" as const, session: transportSenderSession(c) ?? null } };
    let outcome: ManualCompactionOutcome;
    if (body.earlyAck) {
      const start = enforcer.startManualCompact(input, options);
      if ("completion" in start) {
        const { attemptId, completion } = start;
        void completion.catch((error: unknown) => {
          console.error("[compaction] manual attempt failed after acknowledgement",
            { sessionName, attemptId, errorClass: error instanceof Error ? error.name : typeof error });
        });
        return c.json({ ok: true, session: sessionName, stage: "preparing", attemptId }, 202);
      }
      outcome = start;
    } else {
      outcome = await enforcer.triggerManualCompact(input, options);
    }

    if (outcome.triggered) {
      return c.json({ ok: true, session: sessionName, stage: outcome.stage, compact: compactResultText("submitted_unconfirmed") });
    }

    const statusMap: Record<string, number> = {
      runtime_filter: 422,
      no_usage_data: 409,
      mid_work: 409,
      target_needs_input: 409,
      target_activity_unknown: 409,
      wait_for_idle_timeout: 409,
      transport_unavailable: 409,
      invalid_wait_for_idle: 400,
      session_missing: 404,
      tmux_unavailable: 503,
      send_failed: 502,
      submit_failed: 502,
    };
    const status = (statusMap[outcome.reason] ?? 409) as 400 | 404 | 409 | 422 | 502 | 503;
    return c.json({
      ok: false,
      session: sessionName,
      stage: outcome.stage,
      reason: outcome.reason,
      ...(outcome.preparation ? { preparation: outcome.preparation, compact: compactResultText(outcome.preparation.compact) } : {}),
      error: manualOutcomeMessage(sessionName, outcome),
    }, status);
  });

  router.post("/cancel", async (c) => {
    const enforcer = c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined;
    const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
    if (!transport) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);
    const body = await c.req.json<{ session?: string }>().catch(() => ({} as { session?: string }));
    if (!body.session) return c.json({ ok: false, error: "Missing required field: session" }, 400);
    const db = c.get("db" as never) as Database.Database | undefined;
    // The enforcer keeps a seat's attempts under its physical session name, as the context monitor polls it: resolve that name
    // first, as /rearm does, so a cancel under the seat's alias ends that seat's attempt instead of answering ok for nothing.
    const physical = db ? physicalSessionName(db, body.session) : body.session;
    const seat = db ? resolveSeatNode(db, physical) : undefined;
    const session = seat?.sessionName ?? physical;
    const resolved = await transport.resolveSessions({ session });
    if (!resolved.ok) return c.json({ ok: false, error: resolved.error }, resolved.code === "ambiguous" ? 409 : 404);
    if (seat?.node.runtime === "pi") return c.json({ ok: false, session: body.session, runtime: "pi", reason: "runtime_filter" }, 422);
    if (!enforcer) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);
    // #5053: pick the seat's record up first, as a state read does, so a cancel right after a restart ends the late-report
    // watch that record keeps instead of leaving it for the next poll to bring back.
    if (seat) enforcer.recoverSeat({ sessionName: session, cwd: seat.node.cwd, runtime: seat.node.runtime });
    const preparation = enforcer.cancelPreparation(session);
    // The cancel stops managed work in this daemon at once; whether a restart keeps it stopped depends on its record being saved.
    const cancellationSaved = !enforcer.hasUnsavedRecord(session);
    return c.json({ ok: true, session: body.session, preparation, cancellationSaved,
      ...(preparation ? { compact: compactResultText(preparation.compact) } : {}),
      guidance: `Managed preparation and pending restore/audit are disarmed. Cancellation sent no input. It cannot undo a submitted /compact or confirm whether it ran. ${cancellationSaved
        ? "No restore request follows cancellation: check the pane before retrying."
        : "No restore request follows cancellation in this daemon, but its record isn't saved yet (cancellationSaved is false). OpenRig retries the write on later polls; until it's saved, a daemon restart can bring back the late-report watch or restore it ended. Check the pane before retrying."} If it compacted or you cannot tell, send a normal restore request naming preparation.mapPath from --state (or the unconfirmedCompaction.mapPath kept from --state before cancelling), asking it to skip reading if it did not compact; a retry would compact it again. An explicit retry still requires the live pane to be idle.`,
    });
  });

  router.post("/rearm", async (c) => {
    const enforcer = c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined;
    const transport = c.get("sessionTransport" as never) as SessionTransport | undefined;
    const db = c.get("db" as never) as Database.Database | undefined;
    if (!enforcer || !transport || !db) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);
    const body = await c.req.json<{ session?: string }>().catch(() => ({} as { session?: string }));
    if (!body.session) return c.json({ ok: false, error: "Missing required field: session" }, 400);
    const seat = resolveSeatNode(db, physicalSessionName(db, body.session));
    const session = seat?.sessionName ?? body.session;
    const resolved = await transport.resolveSessions({ session });
    if (!resolved.ok) return c.json({ ok: false, error: resolved.error }, resolved.code === "ambiguous" ? 409 : 404);
    if (!seat) return c.json({ ok: false, reason: "session_missing" }, 404);
    if (seat.node.runtime !== "claude-code") return c.json({ ok: false, reason: "runtime_filter" }, 422);
    enforcer.recoverSeat({ sessionName: session, cwd: seat.node.cwd, runtime: seat.node.runtime });
    if (!enforcer.rearmAutomaticThreshold(session)) return c.json({ ok: false, reason: "already_in_progress" }, 409);
    return c.json({ ok: true, session, guidance: "Threshold deduplication cleared. Other policy, cooldown and idle gates still apply; no input was sent." });
  });

  router.get("/state", (c) => {
    const enforcer = c.get("compactionEnforcer" as never) as ClaudeCompactionEnforcer | undefined;
    const session = c.req.query("session");
    if (!session) {
      return c.json({ ok: false, error: "Missing required query param: session" }, 400);
    }
    // After a restart, the first look at a seat picks up its record, as the context monitor's first poll would.
    const db = c.get("db" as never) as Database.Database | undefined;
    const resolved = db ? resolveSeatNode(db, physicalSessionName(db, session)) : undefined;
    const seat = resolved?.node;
    if (resolved?.node.runtime === "pi") {
      const service = c.get("piCompactionService" as never) as PiCompactionService | undefined;
      if (!service) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);
      return c.json({ ok: true, session, runtime: "pi", state: service.getState(resolved.sessionName, resolved.node.node_id) });
    }
    if (!enforcer) return c.json({ ok: false, reason: "compaction_unavailable" }, 503);
    // #4839: the context monitor polls a seat by its physical session name, and the delay is kept under that name.
    const physical = resolved?.sessionName ?? session;
    if (seat) enforcer.recoverSeat({ sessionName: session, cwd: seat.cwd, runtime: seat.runtime });
    if (seat && physical !== session) enforcer.recoverSeat({ sessionName: physical, cwd: seat.cwd, runtime: seat.runtime });
    // Attempts and manual requests are kept under the physical session name too, as /request and /cancel resolve it.
    const preparation = enforcer.getPreparationState(physical);
    const stranded = enforcer.getStrandedCompaction(physical);
    const owedRestore = enforcer.getOwedRestore(physical);
    const preparationNotice = enforcer.getPreparationNotice(physical);
    // #5053: a /compact with no confirmed compaction, which no preparation or owed restore shows any more.
    // Keyed, like the context monitor's attempts, by the physical session name.
    const unconfirmedCompaction = enforcer.getUnconfirmedCompaction(physical);
    // #4839: why a new automatic preparation is waiting and until when, or that its maximum delay expired.
    const liveConversationDelay = enforcer.getLiveConversationDelay(physical);
    return c.json({ ok: true, session, automaticThresholdLatched: enforcer.getAutomaticThresholdLatch(physical), state: enforcer.getManualCompactionState(physical), preparation,
      ...(liveConversationDelay ? { liveConversationDelay } : {}),
      ...(owedRestore ? { owedRestore } : {}),
      ...(preparationNotice ? { preparationNotice } : {}),
      ...(unconfirmedCompaction ? { unconfirmedCompaction } : {}),
      ...(preparation ? { compact: compactResultText(preparation.compact) } : {}),
      ...(preparation?.reason === "occupant_generation_unavailable"
        ? { guidance: manualReasonMessage(session, preparation.reason) } : {}),
      ...(stranded ? { stranded: { ...stranded, detail: "This seat's managed compaction is from before an OpenRig restart and too old for OpenRig to resume, so its restore steps may still be owed. If it compacted or you can't tell, send it a normal restore request naming mapPath, asking it to skip reading if it did not compact." } } : {}),
    });
  });

  return router;
}

/** The node behind a session's latest row: its id, runtime and launch workspace. */
function latestSeatNode(db: Database.Database, sessionName: string): { node_id: string; runtime: string | null; cwd: string | null } | undefined {
  return db.prepare(`
    SELECT n.id AS node_id, n.runtime AS runtime, n.cwd AS cwd
    FROM sessions s
    JOIN nodes n ON s.node_id = n.id
    WHERE s.session_name = ?
    ORDER BY s.id DESC
    LIMIT 1
  `).get(sessionName) as { node_id: string; runtime: string | null; cwd: string | null } | undefined;
}

export function resolveSeatNode(db: Database.Database, session: string) {
  const direct = latestSeatNode(db, session);
  if (direct) return { node: direct, sessionName: session };
  const sessionName = physicalSessionName(db, session);
  const node = sessionName !== session ? latestSeatNode(db, sessionName) : undefined;
  return node ? { node, sessionName } : undefined;
}

function manualOutcomeMessage(sessionName: string, outcome: Extract<ManualCompactionOutcome, { triggered: false }>): string {
  // The seat compacted on its own: nothing of /compact was written, and the restore steps it would have brought follow,
  // whether or not a preparation request went out (--skip-map can send none).
  if (outcome.reason === "seat_compacted_on_its_own" && outcome.restoreOwed) {
    const seat = shellQuote(sessionName), own = outcome.preparation;
    return `'${sessionName}' compacted on its own after this attempt began, so /compact was not sent and won't be. Its restore steps follow, as after a managed /compact: a turn boundary, then a normal restore request that names this attempt's restore map (with --skip-map, only one the seat completed anyway), then the post-restore audit.${own ? ` Its map (attempt ${own.attemptId}), if written, is at ${own.mapPath}.` : ""} Follow them with rig compact ${seat} --state; rig compact ${seat} --cancel stops them.`;
  }
  const prep = outcome.preparation;
  // The wait ran out before the preparation request was written: nothing reached the seat, and the result says so.
  if (prep?.delivery === "not_sent" && outcome.reason === "preparation_incomplete") return waitEndedMessage(sessionName, outcome.reason, prep);
  if (!prep || prep.delivery === "not_sent") return manualReasonMessage(sessionName, outcome.reason);
  const effect = prep.delivery === "delivered" ? "Preparation was sent" : "Preparation may have reached the seat (delivery is unconfirmed)";
  // A wait that ended without /compact says what it waited for, what OpenRig last read of the seat, and what to do for the
  // request as it was made: after --skip-map it never suggests --skip-map.
  const waitEnded = outcome.reason === "preparation_incomplete" || outcome.reason === "map_complete_seat_never_idle"
    ? waitEndedMessage(sessionName, outcome.reason, prep) : undefined;
  // An input-box hold names the box only when nothing of /compact was written; once it may have gone in, the owed restore
  // below is what the person needs, and a retry is refused while it's owed.
  const heldBeforeCompact = outcome.reason.startsWith("draft_input_") && prep.compact === "not_sent" && !outcome.restoreOwed;
  const detail = (outcome.reason === "preparation_incomplete" || outcome.reason === "map_complete_seat_never_idle"
    || outcome.reason === "preparation_needs_input" || heldBeforeCompact
    || (outcome.reason === "seat_compacted_on_its_own" && prep.compact === "not_sent" && !outcome.restoreOwed))
    ? manualReasonMessage(sessionName, outcome.reason)
    : outcome.restoreOwed
      ? `/compact was not confirmed (${outcome.reason}) and is never sent again. Its restore steps follow in case it ran; the restore request tells the seat to say so and skip if it didn't compact.`
      : `/compact was not confirmed (${outcome.reason}). This attempt is disarmed.`;
  return `${effect} for '${sessionName}' (attempt ${prep.attemptId}). ${waitEnded ?? detail} Its map remains at ${prep.mapPath} if written. Inspect rig compact ${shellQuote(sessionName)} --state before an explicit retry.`;
}

/** The /compact command's result in words. `preparation.delivery` is the preparation prompt's delivery;
 *  this is the command's, and it never claims that compaction ran. */
export function compactResultText(compact: "not_sent" | "submitted_unconfirmed" | "uncertain"): string {
  switch (compact) {
    case "submitted_unconfirmed": return "submitted, unconfirmed: OpenRig sent /compact and Enter to the seat; it does not check whether Claude Code then started compacting.";
    case "uncertain": return "uncertain: /compact may have reached the seat, possibly as text left in its input box without Enter; it was not retried.";
    default: return "not sent: OpenRig has not sent /compact for this attempt.";
  }
}

function manualReasonMessage(sessionName: string, reason: string): string {
  switch (reason) {
    case "draft_input_busy":
      return `Managed compaction for '${sessionName}' is waiting on its input box: there's text in it, or a person was typing moments ago, so it stopped before its next input and the draft stays as it is. Once the input box is empty, retry explicitly: rig compact ${shellQuote(sessionName)}. Read rig compact ${shellQuote(sessionName)} --state first. This attempt will not replay the held input.`;
    case "draft_input_unknown":
      return `Managed compaction for '${sessionName}' stopped before its next input: OpenRig couldn't read its input box, and the seat's input protection holds input it can't read. Look at the seat's pane, then retry explicitly once its input box reads empty: rig compact ${shellQuote(sessionName)}. Read rig compact ${shellQuote(sessionName)} --state first. This attempt will not replay the held input.`;
    case "draft_input_changed":
      return `Managed compaction for '${sessionName}' stopped before its next input: a person typed in its input box during the delivery, so nothing more was written. Once the input box is empty, retry explicitly: rig compact ${shellQuote(sessionName)}. Read rig compact ${shellQuote(sessionName)} --state first. This attempt will not replay the held input.`;
    case "terminal_policy_refused":
      return `Managed compaction for '${sessionName}' was refused by its terminal policy. Read rig seat status ${shellQuote(sessionName)}; an authorised policy change uses rig seat set-terminal-policy. The existing rig send --dangerously-interact --reason path is unchanged; prompt and interruption guards still apply.`;
    case "terminal_policy_unavailable":
      return `Could not read the selected terminal policy for '${sessionName}'; no new managed compaction is authorised. Inspect rig seat status ${shellQuote(sessionName)}.`;
    case "occupant_generation_unavailable":
      return `The occupant generation could not be resolved for '${sessionName}'; no preparation or compact was sent. For the confirmed live seat, run rig reconcile-session ${shellQuote(sessionName)} --no-launch, then explicitly retry rig compact ${shellQuote(sessionName)}. Reconciliation does not restart this attempt.`;
    case "map_complete_seat_never_idle":
      return waitEndedMessage(sessionName, "map_complete_seat_never_idle");
    case "preparation_needs_input":
      return `Compaction for '${sessionName}' waited for the seat to answer a prompt (a permission request in its preparation turn, say) and it didn't become idle within the bounded wait; managed compaction is disarmed. Answer the prompt in the seat, then retry explicitly: rig compact ${shellQuote(sessionName)}. Inspect rig compact ${shellQuote(sessionName)} --state first.`;
    case "seat_compacted_on_its_own":
      return `'${sessionName}' compacted on its own after this attempt began, so /compact was not sent and managed compaction is disarmed. Inspect rig compact ${shellQuote(sessionName)} --state before an explicit retry.`;
    case "preparation_incomplete":
      return waitEndedMessage(sessionName, "preparation_incomplete");
    case "pane_unknown_protected":
      return `Refused: '${sessionName}' uses draft-aware input protection, and its tmux pane is not recorded. Input to a protected seat needs a known pane, so no preparation or /compact was sent. Both fixes refuse while protection is on, so with the person's agreement turn it off first (rig seat set-typing-guard ${shellQuote(sessionName)} --mode off --reason "<why>") and back on afterwards (--mode draft-aware). To keep the session and resume token, run rig reconcile-session ${shellQuote(sessionName)} --repair-missing-pane --no-launch. Otherwise rig reconcile-session ${shellQuote(sessionName)} --no-launch adopts: a new session row (any running row for the seat is superseded); it re-captures the resume token if it can, and conversation continuity stays unverified. Then explicitly retry rig compact ${shellQuote(sessionName)}; reconciliation does not restart this attempt. If the intended pane cannot be resolved, use rig context get help for operator recovery.`;
    case "preparation_cancelled":
      return `Preparation for '${sessionName}' was cancelled; no further compact is armed.`;
    case "disabled":
      return `Preparation for '${sessionName}' ended when the policy was disabled; enabling it does not revive that attempt.`;
    case "runtime_filter":
      return `Refused: '${sessionName}' is not a Claude (claude-code) seat. Manual compaction runs the Claude guided lifecycle only.`;
    case "no_usage_data":
      return `Refused: no known context-usage sample for '${sessionName}' yet; not triggering blind. Retry once telemetry is fresh.`;
    case "mid_work":
      return `Refused: '${sessionName}' appears mid-task; the pre-compact prep could not be sent. Wait for it to settle and retry.`;
    case "target_needs_input":
      return `Refused: '${sessionName}' is at an interactive prompt; the pre-compact prep could not be sent safely.`;
    case "target_activity_unknown":
      return `Refused: '${sessionName}' activity could not be determined; failing closed so /compact cannot land on a prompt.`;
    case "already_in_progress":
      return `'${sessionName}' already has a managed compaction under way (an automatic attempt may be held with a completed map until an idle moment with an empty box). See it with rig compact ${shellQuote(sessionName)} --state; rig compact ${shellQuote(sessionName)} --cancel ends it before a new request.`;
    case "wait_for_idle_timeout":
      return `Prep was sent to '${sessionName}' but it did not go idle in time, so /compact was NOT sent. Retry once the prep turn completes.`;
    default:
      return `Manual compaction for '${sessionName}' did not complete (${reason}).`;
  }
}

/** A manual request's bounded wait ended without /compact (preparation_incomplete or map_complete_seat_never_idle): what it
 *  waited for, OpenRig's latest reading of the seat when the attempt has one, and what to do. Under --skip-map no map was
 *  needed, so the wait was for an idle seat alone, and the advice never suggests --skip-map again. Either way the reading
 *  can't say why a seat that looks idle didn't read idle, so the advice covers both a working seat and an unreadable one.
 *  A wait that ran out before the preparation request was written sent nothing at all, and says that instead. */
function waitEndedMessage(sessionName: string, reason: string,
  prep?: Partial<Pick<PreparationState, "attemptId" | "delivery" | "skipMap" | "latestReading">>): string {
  const seat = shellQuote(sessionName);
  const skipped = prep?.skipMap === true;
  if (prep?.delivery === "not_sent") return [
    `Compaction for '${sessionName}'${prep.attemptId ? ` (attempt ${prep.attemptId})` : ""}: the 180-second wait ran out before its preparation request was written, so nothing was sent to the seat, neither the preparation request nor /compact, and managed compaction is disarmed.`,
    skipped ? "It ran with --skip-map, so no restore map was involved." : "",
    `Look at the seat before a retry: rig capture ${seat}. Once it's at its prompt with an empty input box, retry the same request; rig compact ${seat} --state shows this attempt.`,
  ].filter(Boolean).join(" ");
  const what = reason === "map_complete_seat_never_idle"
    ? `Compaction for '${sessionName}': map complete, seat never idle within the bounded wait; managed compaction is disarmed.`
    : skipped
      ? `Compaction for '${sessionName}' ran with --skip-map, so it didn't wait for a restore map. It waited for the seat to read idle after the preparation request. That didn't happen within the 180-second wait, so /compact was not sent and managed compaction is disarmed.`
      : `The restore map was not completed in time for '${sessionName}'; managed compaction is disarmed.`;
  const reading = prep?.latestReading;
  const seen = !prep ? ""
    : !reading ? "No reading of the seat completed during the wait."
    : `OpenRig's latest reading of the seat, at ${new Date(reading.observedAt).toISOString()}, was ${
      reading.state === "running" ? "still working" : reading.state === "idle" ? "idle" : reading.state === "needs_input" ? "at a prompt"
        : reading.state === "unknown" ? "unreadable: OpenRig couldn't tell whether it was working or idle" : reading.state} (${reading.reason}).`;
  const next = reason === "preparation_incomplete" && !skipped
    ? `Inspect rig compact ${seat} --state, retry explicitly, or use --skip-map once: it skips only the map, and /compact still waits for the seat to read idle.`
    : `${skipped ? "--skip-map doesn't change this wait, so look" : "Look"} at the seat before a retry: rig capture ${seat}. If it's still working, retry the same request once it's idle. If it's idle at its prompt and OpenRig still doesn't read it as idle, Claude Code's own /compact compacts it: rig send ${seat} /compact --raw --verify. OpenRig's restore and audit requests don't follow that /compact, so once it has compacted, check that it restored its working context, and if it didn't, send it a normal restore request (naming its map, if it wrote one).`;
  return [what, seen, next].filter(Boolean).join(" ");
}
