// Talk: a send to, and a capture of, a seat on a registered (paired) machine, made from this daemon's own transport routes.
// These are the same remote calls `rig send --host` and `rig capture --host` make (cli send.ts runHttpHostSend), done
// daemon-side so a client of this daemon can talk to that seat without leaving the machine it's operating. The
// remote daemon runs its own /api/transport routes unchanged, so its resolution, its prompt and input guards and its
// delivery outcomes are the ones that decide. Nothing here makes a queue row.
import type { RunnerReceipt } from "../outbox-handler.js";
import { wrapPaneEnvelope } from "../../lib/pane-envelope.js";
import { getSelfHostId } from "./fanout-contract.js";
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult, type HttpHostEntry } from "./hosts-registry-reader.js";
import { remoteJsonRequest, requestNeverConnected } from "./remote-daemon-http.js";
import { listsSeat, seatNamesOn, TYPING_OFF_DETAIL } from "./typing-off.js";

/** A send's deadline, as `rig send --host` bounds its own (plus any wait for the seat to go idle). */
export const REMOTE_SEND_TIMEOUT_MS = 60_000;
/** A capture's deadline: a read, so a slow answer is only unavailable. */
export const REMOTE_CAPTURE_TIMEOUT_MS = 30_000;

export interface TalkDeps {
  loadRegistry?: () => HostRegistryLoadResult;
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  readFile?: (path: string) => string;
  selfHostId?: () => string | null;
  now?: () => Date;
}

export interface TalkReply { status: 200 | 202 | 400 | 403 | 404 | 409 | 502; body: Record<string, unknown> }

/** The registered http machine a host id names, or the refusal, before any connection is made. */
function talkHost(hostId: string, deps: TalkDeps): { ok: true; host: HttpHostEntry } | { ok: false; reply: TalkReply } {
  const registry = (deps.loadRegistry ?? loadHostRegistry)();
  if (!registry.ok) {
    return { ok: false, reply: { status: 502, body: { ok: false, host: hostId, outcome: "unavailable", error: "host_registry_unreadable", detail: registry.error } } };
  }
  const resolved = resolveHost(registry.registry, hostId);
  if (!resolved.ok) return { ok: false, reply: { status: 404, body: { ok: false, host: hostId, error: "unknown_host", detail: resolved.error } } };
  if (resolved.host.transport !== "http") {
    return { ok: false, reply: { status: 409, body: { ok: false, host: hostId, error: "unsupported_transport",
      detail: `Host '${hostId}' is registered over ssh. Talking to its seats from here needs an http registry entry (url; bearer optional).` } } };
  }
  return { ok: true, host: resolved.host };
}

export interface RemoteSendInput {
  host: string;
  session: string;
  text: string;
  /** This daemon's transport-derived sender (the X-OpenRig-Session header), never a body claim; null when unsigned. */
  sender: string | null;
  senderIssuedConversation?: boolean;
  verify?: boolean;
  force?: boolean;
  waitForIdleMs?: number;
  dangerouslyInteract?: boolean;
  typeWithoutChecking?: boolean;
  reason?: string;
  urgent?: boolean;
  /** The caller shows the sender this seat's conversation (Talk reads it back). */
  readsBack?: boolean;
}

/** Send to a seat on a registered machine: the message is wrapped here as `rig send --host` wraps it, with the sender as
 *  its origin triple (member@rig@<this machine>), then the machine's own /api/transport/send delivers it. The answer
 *  carries `stamp` and `sentLine` (the envelope's `Sent:` line), which the reply view uses to find the message in the
 *  seat's transcript, and `outcome`, as the person should read it:
 *  - `delivered`, or the remote's own outcome (`retained`, `recorded`, …): the remote daemon's answer, verbatim;
 *  - `unconfirmed` (202): no usable answer after the request may have arrived (a timeout, a reset, an unreadable answer).
 *    It may have been delivered: never read it as failed, and look at the seat before sending again;
 *  - `unavailable`: the request never reached that machine;
 *  - `auth-failed`: this daemon's bearer for that machine won't resolve, or the machine refused it;
 *  - `refused`: the machine answered with an error of its own. */
export async function sendToRemoteSeat(input: RemoteSendInput, deps: TalkDeps = {}): Promise<TalkReply> {
  const target = talkHost(input.host, deps);
  if (!target.ok) return target.reply;
  // STAGE: a seat on this entry's typing_off list gets no direct typing from this relay, whatever the send's form. Nothing is
  // sent, and the text isn't echoed. Queue work and actions on work items are other routes, and still pass. The choice follows
  // the seat: when the list names any seat and not this spelling, that machine is asked which other names it knows this seat
  // by, since its transport delivers to the seat under each.
  if (target.host.typing_off?.length && (listsSeat(target.host, input.session)
    || listsSeat(target.host, input.session, await seatNamesOn(target.host, input.session, deps)))) {
    return { status: 403, body: { ok: false, host: input.host, session: input.session, sent: false, outcome: "refused",
      error: "protected_target", detail: TYPING_OFF_DETAIL } };
  }
  const self = (deps.selfHostId ?? getSelfHostId)();
  // Host identity is added at this forwarding boundary, as the CLI adds it (send.ts runHttpHostSend).
  const origin = input.sender && self && input.sender.split("@").length === 2 ? `${input.sender}@${self}` : input.sender ?? undefined;
  const stamp = (deps.now?.() ?? new Date()).toISOString();
  // A danger-override send types the text as given, as the CLI's raw path does.
  const raw = input.dangerouslyInteract === true;
  const text = raw ? input.text : wrapPaneEnvelope(origin, input.session, input.text, { stampISO: stamp, senderIssuedConversation: input.senderIssuedConversation });
  const sentLine = raw ? null : text.split("\n").find((line) => line.startsWith("Sent: ")) ?? null;
  const res = await remoteJsonRequest(target.host, "/api/transport/send", {
    method: "POST",
    timeoutMs: REMOTE_SEND_TIMEOUT_MS + (input.waitForIdleMs ?? 0),
    body: {
      session: input.session, text, exactText: raw ? undefined : input.text, verify: input.verify, force: input.force,
      waitForIdleMs: input.waitForIdleMs, dangerouslyInteract: input.dangerouslyInteract, typeWithoutChecking: input.typeWithoutChecking,
      reason: input.reason, actorSession: input.sender, ...(input.urgent ? { urgent: true } : {}),
      // Only a client that shows the sender this seat's conversation says so; the receiving machine then says to answer there.
      ...(input.readsBack ? { readsBack: true } : {}),
      // The caller's conversation is on this machine, not that one: an unsigned send's notice there offers no queue create.
      fromAnotherHost: true,
    },
    // The remote derives the sender from this header, re-stamped here with the origin triple; a body claim is never it.
    headers: { "X-OpenRig-Relay": self ?? "unknown", ...(origin && input.sender ? { "X-OpenRig-Session": origin } : {}) },
    fetchImpl: deps.fetchImpl, env: deps.env, readFile: deps.readFile,
  });
  const base = { host: input.host, session: input.session, stamp, sentLine };
  const unconfirmed = (error: string, remote?: unknown, remoteStatus?: number): TalkReply => {
    const result = remote && typeof remote === "object" ? remote as Record<string, unknown> : undefined;
    return { status: 202, body: {
      ok: false, ...base, outcome: "unconfirmed", error,
      guidance: "The message may have reached the seat; its outcome is unconfirmed. Read the remote result and the seat's transcript before sending it again.",
      ...(result?.sent !== undefined ? { sent: result.sent } : {}),
      ...(result?.inputPhase !== undefined ? { inputPhase: result.inputPhase } : {}),
      ...(remote !== undefined ? { remote } : {}), ...(remoteStatus !== undefined ? { remoteStatus } : {}),
    } };
  };
  const payload = res.ok || res.kind === "http" ? res.payload : undefined;
  const remote = payload && typeof payload === "object" && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
  const native = remote?.runnerReceipt as Partial<RunnerReceipt> | undefined;
  // Admission is not submission. Keep the native channel's unknown/erased reconciliation honest, as the CLI does.
  const nativeUnknown = native && (native.reconciliation || native.erasedAt || native.result?.submissionUnknown
    || (native.stage !== "submitted" && native.stage !== "completed"));
  // A received auth status is decisive even when its body could not be read or parsed.
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    const detail = res.kind === "http" ? res.detail : "";
    return { status: 502, body: { ok: false, ...base, outcome: "auth-failed", remoteStatus: res.status,
      remote: payload ?? null, error: detail || `HTTP ${res.status}` } };
  }
  if (res.ok) {
    if (!remote || typeof remote.ok !== "boolean" || nativeUnknown || remote.outcome === "unconfirmed"
      || (native && typeof remote.outcome !== "string" && remote.ok && remote.sent !== true)) {
      return unconfirmed("The remote did not confirm delivery.", payload, res.status);
    }
    const outcome = typeof remote.outcome === "string" ? remote.outcome : remote.ok ? "delivered" : "not_delivered";
    return { status: 200, body: { ok: remote.ok, ...base, outcome, remote } };
  }
  if (res.kind === "http") {
    const noInput = remote?.sent === false && remote.inputPhase === "not_reached";
    const inputIssued = remote?.sent === true || remote?.inputPhase === "attempted"
      || remote?.inputPhase === "written" || remote?.inputPhase === "submitted";
    if (nativeUnknown || remote?.outcome === "unconfirmed" || inputIssued || (!noInput && res.status! >= 500)) {
      return unconfirmed(res.detail, payload, res.status);
    }
    return { status: 502, body: { ok: false, ...base, outcome: "refused", remoteStatus: res.status,
      remote: res.payload ?? null, error: res.detail || `HTTP ${res.status}` } };
  }
  if (res.kind === "bearer") return { status: 502, body: { ok: false, ...base, outcome: "auth-failed", error: res.detail } };
  if (requestNeverConnected(res)) {
    return { status: 502, body: { ok: false, ...base, outcome: "unavailable", error: `Host '${input.host}' wasn't reached: ${res.detail}` } };
  }
  return unconfirmed(res.kind === "timeout" ? `No answer from host '${input.host}' in time.` : res.detail);
}

/** Capture a seat's screen on a registered machine, through its own /api/transport/capture: the point-in-time "screen
 *  now", never the conversation. A read, so a slow or failed answer is only unavailable. */
export async function captureRemoteSeat(host: string, body: Record<string, unknown>, deps: TalkDeps = {}): Promise<TalkReply> {
  const target = talkHost(host, deps);
  if (!target.ok) return target.reply;
  const self = (deps.selfHostId ?? getSelfHostId)();
  const res = await remoteJsonRequest(target.host, "/api/transport/capture", {
    method: "POST", timeoutMs: REMOTE_CAPTURE_TIMEOUT_MS, body,
    headers: { "X-OpenRig-Relay": self ?? "unknown" },
    fetchImpl: deps.fetchImpl, env: deps.env, readFile: deps.readFile,
  });
  if (res.ok) return { status: 200, body: { ...(res.payload && typeof res.payload === "object" ? res.payload as Record<string, unknown> : {}), host } };
  // Capture uses the same status truth as send, including an unreadable error body.
  if (res.status === 401 || res.status === 403) {
    return { status: 502, body: { ok: false, host, outcome: "auth-failed", remoteStatus: res.status,
      remote: res.kind === "http" ? res.payload ?? null : null,
      error: (res.kind === "http" ? res.detail : "") || `HTTP ${res.status}` } };
  }
  if (res.kind === "http") {
    return { status: 502, body: { ok: false, host, outcome: "refused", remoteStatus: res.status, remote: res.payload ?? null,
      error: res.detail || `HTTP ${res.status}` } };
  }
  return { status: 502, body: { ok: false, host, outcome: res.kind === "bearer" ? "auth-failed" : "unavailable",
    error: res.kind === "timeout" ? `No answer from host '${host}' in time.` : res.detail } };
}
