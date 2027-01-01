import type { Context, MiddlewareHandler } from "hono";
import { getSelfHostId } from "../domain/hosts/fanout-contract.js";
import type { SettingsStore } from "../domain/user-settings/settings-store.js";
import { MINTED_BY_HEADER, RELAY_HEADER } from "./require-sender-identity.js";
import {
  WRITE_CHECK_DEPTH_LIMIT, WRITE_CHECK_RUN_HEADER, WRITE_CHECK_SETTING_KEY, WRITE_CHECK_TIMEOUT_MS,
  buildWriteCheckInput, endWriteCheckRun, forwardedWriteCheckMarker, parseWriteCheckArgv, parseWriteCheckMarker,
  runWriteCheck, sanitizeWriteCheckText, startWriteCheckRun, verifiedWriteCheckRun, writeCheckEnvironment,
  type WriteCheckActor, type WriteCheckEnvelope, type WriteCheckOp, type WriteCheckRun, type WriteCheckRunner,
} from "../domain/write-check.js";

// The route side of the optional write check (domain/write-check.ts): one gate each covered queue and transport handler
// calls after it has resolved identity, custody and the values it will write, and before any effect, forward or stage.
// With the setting unset the gate answers "off" without reading anything else, and the handler goes on exactly as before.

/** The refusal codes a write check gives, which a forwarding daemon passes through unchanged. */
export const WRITE_CHECK_ERROR_CODES: ReadonlySet<string> = new Set([
  "write_check_refused", "write_check_recursion_limit", "write_check_input_too_large",
]);
/** The advisory code of a check that failed open. */
export const WRITE_CHECK_FAILED_OPEN = "write_check_failed_open";

export interface WriteCheckAdvisory { code: typeof WRITE_CHECK_FAILED_OPEN; host: string; message: string }

export interface WriteCheckRequest {
  op: WriteCheckOp;
  route: string;
  actor: WriteCheckActor;
  target: Record<string, unknown>;
  /** The final values, or a function giving them, read only when the check runs. */
  fields: Record<string, unknown> | (() => Record<string, unknown>);
  /** Given only where the route attributes the sender itself (a pull accept's registry entry); otherwise it is the host a
   *  forwarding daemon named on this request (forwardedFromHost), or null. */
  forwardedFrom?: WriteCheckEnvelope["forwardedFrom"];
  /** The row the write targets, for the run's ledger (null for a create or a send). */
  outerRow?: string | null;
}

export type WriteCheckGate =
  /** The setting is unset: nothing ran. `forwardMarker` is the inbound marker, token stripped, for a daemon forward. */
  | { kind: "off"; forwardMarker?: string }
  /** A nested write from this daemon's own live run: the outer write is already being judged. */
  | { kind: "nested"; run: WriteCheckRun; forwardMarker?: string }
  /** The checker allowed it, or failed open (with the advisory, also added to the response). */
  | { kind: "checked"; run: WriteCheckRun; advisory: WriteCheckAdvisory | null; forwardMarker?: string }
  /** Refused: the checker refused, the depth limit was reached, or the input couldn't fit. Nothing was written. */
  | { kind: "refused"; response: Response };

const ADVISORIES_KEY = "writeCheckAdvisories";

/** The host a forwarding daemon named on this request: the relay header every daemon forward of a covered write sets (a
 *  create or handoff successor forwarded with a sender, a send or broadcast with `host`), else the minted-by header a handoff
 *  successor carries; null for a request no daemon forwarded. The forwarder's own claim: data for the checker, not a proof. */
export function forwardedFromHost(c: Context): string | null {
  const named = c.req.header(RELAY_HEADER)?.trim() || c.req.header(MINTED_BY_HEADER)?.trim();
  return named ? sanitizeWriteCheckText(named) || null : null;
}

/** This daemon's host id as a marker names it. */
export function writeCheckHostId(): string {
  return getSelfHostId() ?? "local";
}

/** Whether the write check is set on this daemon (read per request). */
export function writeCheckConfigured(c: Context): boolean {
  return configuredArgv(c) !== null;
}

/** The configured argv, read per request so a change needs no restart; null when unset or invalid (off). */
function configuredArgv(c: Context): string[] | null {
  const store = c.get("settingsStore" as never) as Pick<SettingsStore, "resolveOne"> | undefined;
  if (!store) return null;
  let raw: unknown;
  try { raw = store.resolveOne(WRITE_CHECK_SETTING_KEY as never).value; } catch { return null; }
  return parseWriteCheckArgv(raw);
}

/** The inbound marker, token stripped, for a daemon forward of THIS request; undefined when absent or malformed. */
export function inboundForwardMarker(c: Context): string | undefined {
  return forwardedWriteCheckMarker(c.req.header(WRITE_CHECK_RUN_HEADER));
}

/** Headers a daemon forward of this request carries for the marker: the inbound host and depth, never the token. */
export function forwardMarkerHeaders(marker: string | undefined): Record<string, string> {
  return marker ? { [WRITE_CHECK_RUN_HEADER]: marker } : {};
}

/** Adds advisories (this daemon's, or a remote one carried back) to the response the write-check middleware completes. */
export function addWriteCheckAdvisories(c: Context, advisories: readonly unknown[]): void {
  if (advisories.length === 0) return;
  const list = (c.get(ADVISORIES_KEY as never) as unknown[] | undefined) ?? [];
  list.push(...advisories);
  c.set(ADVISORIES_KEY as never, list as never);
}

/** A remote answer's own fail-open advisories (each already names its host), to carry next to this daemon's. */
export function remoteWriteCheckAdvisories(payload: unknown): unknown[] {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return [];
  const list = (payload as { advisories?: unknown }).advisories;
  return Array.isArray(list)
    ? list.filter((a) => !!a && typeof a === "object" && (a as { code?: unknown }).code === WRITE_CHECK_FAILED_OPEN)
    : [];
}

/** A remote write-check refusal, as a forwarding daemon passes it through (status 409, `refusedBy` kept), or null. */
export function remoteWriteCheckRefusal(payload: unknown): Record<string, unknown> | null {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const error = (payload as { error?: unknown }).error;
  return typeof error === "string" && WRITE_CHECK_ERROR_CODES.has(error) ? payload as Record<string, unknown> : null;
}

/**
 * Middleware for the covered routes: when the handler's write check failed open (here or on a daemon it forwarded to and
 * whose advisory it carried), the JSON answer gains `advisories` with them, after any the handler gave. Nothing to add,
 * nothing changes.
 */
export const writeCheckAdvisoryMiddleware: MiddlewareHandler = async (c, next) => {
  await next();
  const added = c.get(ADVISORIES_KEY as never) as unknown[] | undefined;
  if (!added || added.length === 0) return;
  let data: unknown;
  try { data = await c.res.clone().json(); } catch { return; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const record = data as Record<string, unknown>;
  const existing = Array.isArray(record.advisories) ? record.advisories : [];
  const seen = new Set(existing.map((a) => JSON.stringify(a)));
  const merged = [...existing, ...added.filter((a) => !seen.has(JSON.stringify(a)))];
  const headers = new Headers(c.res.headers);
  headers.delete("content-length");
  c.res = new Response(JSON.stringify({ ...record, advisories: merged }), { status: c.res.status, headers });
};

function refusal(c: Context, op: WriteCheckOp, body: Record<string, unknown>): { kind: "refused"; response: Response } {
  // A transport answer says nothing was sent, as its other refusals do.
  return { kind: "refused", response: c.json({ ...(op.startsWith("transport.") ? { ok: false, sent: false } : {}), ...body }, 409) };
}

function logOutcome(route: string, op: WriteCheckOp, verdict: string, detail: { exit?: number | null; signal?: string | null; ms?: number }): void {
  // Route, op, verdict, exit or signal and time only: never the input, the message text or the token.
  const parts = [`route=${route}`, `op=${op}`, `verdict=${verdict}`];
  if (detail.exit !== undefined && detail.exit !== null) parts.push(`exit=${detail.exit}`);
  if (detail.signal) parts.push(`signal=${detail.signal}`);
  if (detail.ms !== undefined) parts.push(`ms=${detail.ms}`);
  console.log(`[write-check] ${parts.join(" ")}`);
}

/**
 * The write check for one covered write. Order: the setting (unset is "off"), a nested write from this daemon's own live
 * run (skipped, verified by host and live token only), the depth limit (a parsed marker's depth + 1 above 3 is refused
 * with no spawn; a malformed marker is absent, so depth 0), the input size (refused when its fixed part can't fit), then
 * the checker itself.
 */
export async function writeCheckGate(c: Context, request: WriteCheckRequest): Promise<WriteCheckGate> {
  const inboundRaw = c.req.header(WRITE_CHECK_RUN_HEADER);
  const inbound = parseWriteCheckMarker(inboundRaw);
  const forwardMarker = inbound ? `${inbound.hostId}:-:${inbound.depth}` : undefined;
  const argv = configuredArgv(c);
  if (!argv) return { kind: "off", ...(forwardMarker ? { forwardMarker } : {}) };
  const hostId = writeCheckHostId();
  if (inboundRaw !== undefined && !inbound) logOutcome(request.route, request.op, "marker-malformed", {});

  const own = verifiedWriteCheckRun(inbound, hostId);
  if (own) {
    logOutcome(request.route, request.op, "nested-skip", {});
    return { kind: "nested", run: own, ...(forwardMarker ? { forwardMarker } : {}) };
  }

  const depth = inbound ? inbound.depth + 1 : 0;
  if (depth > WRITE_CHECK_DEPTH_LIMIT) {
    logOutcome(request.route, request.op, "recursion-limit", {});
    return refusal(c, request.op, { error: "write_check_recursion_limit", op: request.op, refusedBy: hostId,
      message: `write check recursion limit (${WRITE_CHECK_DEPTH_LIMIT}) reached; nothing was written` });
  }

  const envelope: WriteCheckEnvelope = {
    op: request.op, host: hostId, route: request.route, actor: request.actor, target: request.target,
    fields: typeof request.fields === "function" ? request.fields() : request.fields,
    nested: inbound ? { by: inbound.hostId, depth } : null, forwardedFrom: request.forwardedFrom !== undefined ? request.forwardedFrom : forwardedFromHost(c),
  };
  const input = buildWriteCheckInput(envelope);
  if (!input.ok) {
    logOutcome(request.route, request.op, "input-too-large", {});
    return refusal(c, request.op, { error: "write_check_input_too_large", op: request.op, refusedBy: hostId,
      message: `the write check's input is over its size limit even with its text fields cut; nothing was written` });
  }

  const runner = (c.get("writeCheckRunner" as never) as WriteCheckRunner | undefined) ?? runWriteCheck;
  const run = startWriteCheckRun(hostId, depth, request.outerRow ?? null, WRITE_CHECK_TIMEOUT_MS);
  const outcome = await runner(argv, input.json, {
    env: writeCheckEnvironment(`${hostId}:${run.token}:${depth}`),
    timeoutMs: WRITE_CHECK_TIMEOUT_MS,
    onExit: () => endWriteCheckRun(run),
  });
  // Whatever the runner reported, the token ends with its verdict.
  endWriteCheckRun(run);
  logOutcome(request.route, request.op, outcome.verdict.verdict, { exit: outcome.exitCode, signal: outcome.signal, ms: outcome.ms });

  if (outcome.verdict.verdict === "refuse") {
    const reason = sanitizeWriteCheckText(outcome.verdict.reason);
    return refusal(c, request.op, { error: "write_check_refused", op: request.op, refusedBy: hostId, reason,
      message: `refused by the write check on ${hostId}${reason ? `: ${reason}` : ""}` });
  }
  if (outcome.verdict.verdict === "fail-open") {
    const advisory: WriteCheckAdvisory = { code: WRITE_CHECK_FAILED_OPEN, host: hostId,
      message: `write check failed open on ${hostId}: ${sanitizeWriteCheckText(outcome.verdict.message)}` };
    addWriteCheckAdvisories(c, [advisory]);
    return { kind: "checked", run, advisory, ...(forwardMarker ? { forwardMarker } : {}) };
  }
  return { kind: "checked", run, advisory: null, ...(forwardMarker ? { forwardMarker } : {}) };
}
