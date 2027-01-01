// Talk: a send to, and a capture of, a seat on a registered (paired) machine, made from this daemon's own transport routes.
// These are the same remote calls `rig send --host` and `rig capture --host` make (cli send.ts runHttpHostSend), done
// daemon-side so a client of this daemon can talk to that seat without leaving the machine it's operating. The
// remote daemon runs its own /api/transport routes unchanged, so its resolution, its prompt and input guards and its
// delivery outcomes are the ones that decide. Nothing here makes a queue row.
import type { RunnerReceipt } from "../outbox-handler.js";
import type { ExpectedConversation } from "../expected-conversation.js";
import { wrapPaneEnvelope } from "../../lib/pane-envelope.js";
import { getSelfHostId } from "./fanout-contract.js";
import { loadHostRegistry, resolveHost, type HostRegistryLoadResult, type HttpHostEntry } from "./hosts-registry-reader.js";
import { remoteJsonRequest, requestNeverConnected } from "./remote-daemon-http.js";
import { broadcastTypingOff, sendIsTypingOff, typingOffSendRefusal, withLeftOut, type BroadcastTarget } from "./typing-off.js";

/** The optional write check's marker header (queue.write_check), carried on a forward with its token already stripped. */
const WRITE_CHECK_RUN_HEADER = "X-OpenRig-Write-Check-Run";
/** The write check's refusal codes, which pass through from that machine unchanged (409, refusedBy kept). */
const WRITE_CHECK_REFUSALS = new Set(["write_check_refused", "write_check_recursion_limit", "write_check_input_too_large"]);
function writeCheckRefusalOf(remote: Record<string, unknown> | null): Record<string, unknown> | null {
  return remote && typeof remote.error === "string" && WRITE_CHECK_REFUSALS.has(remote.error) ? remote : null;
}
/** A forward's marker header: only a stripped marker (`<host>:-:<depth>`) is ever sent; a live token never leaves its daemon. */
function writeCheckRunHeaders(marker: string | undefined): Record<string, string> {
  if (!marker) return {};
  const [hostId, , depth] = marker.split(":");
  return hostId && depth !== undefined ? { [WRITE_CHECK_RUN_HEADER]: `${hostId}:-:${depth}` } : {};
}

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
  /** `rig send --raw` keystrokes and a no-deferral send: that machine never keeps a refused one as a queue row. */
  raw?: boolean;
  deliverNowOrNotAtAll?: boolean;
  /** The caller shows the sender this seat's conversation (Talk reads it back). */
  readsBack?: boolean;
  /** A checked send, as that machine's own conditional send takes it. Its outbox gives a delivery id one effect: a repeat is
   *  answered there and never typed again. The expected conversation is checked there too, where the conversation lives. */
  deliveryId?: string;
  expectedIdentity?: ExpectedConversation;
  /** The inbound write-check marker of the request this forward serves (token stripped), when it carried one. */
  writeCheckRun?: string;
}

/** What a refused repeat under a delivery id means for the person, by that machine's reason. Nothing was typed this time
 *  either way. A retry of the same message, after that machine established that nothing was typed, isn't refused at all. */
const REPEATED_DELIVERY_GUIDANCE: Record<string, string> = {
  // The earlier send may still be typing, or sit unsubmitted in the input line, so its absence from the conversation proves
  // nothing; a new id would type a second copy. This refusal's sent:false and inputPhase describe this request only.
  delivery_already_attempted: "This request typed nothing. That machine has an earlier send under this delivery id that may "
    + "already have been typed, or may still be in progress: check its own result, the seat's conversation and its input line. "
    + "Don't send it again under a new delivery id because it isn't in the conversation yet; a new id is a separate, second "
    + "input, not a retry. sent:false and inputPhase here describe this request, not the earlier send.",
  delivery_identity_conflict: "Nothing was typed: that machine has a different message, or another conversation, under this "
    + "delivery id. A different message needs a new delivery id.",
};

/** Send to a seat on a registered machine: the message is wrapped here as `rig send --host` wraps it, with the sender as
 *  its origin triple (member@rig@<this machine>), then the machine's own /api/transport/send delivers it. The answer
 *  carries `stamp` and `sentLine` (the envelope's `Sent:` line), which the reply view uses to find the message in the
 *  seat's transcript, and `outcome`, as the person should read it:
 *  - `delivered`, or the remote's own outcome (`retained`, `recorded`, …): the remote daemon's answer, verbatim;
 *  - `unconfirmed` (202): no usable answer after the request may have arrived (a timeout, a reset, an unreadable answer).
 *    It may have been delivered: never read it as failed, and look at the seat before sending again;
 *  - `unavailable`: the request never reached that machine;
 *  - `auth-failed`: this daemon's bearer for that machine won't resolve, or the machine refused it;
 *  - `refused`: the machine answered with an error of its own;
 *  - `unsupported`: a send with an expected conversation reached a machine whose OpenRig has no checked send. Nothing was sent.
 *  A checked send goes to that machine's /api/transport/send-expected, a separate path that an older machine answers with 404
 *  instead of ignoring the check. Its answer's identityContract, checkedIdentity and outboxIds are given at the top level, as a
 *  local checked send gives them. */
export async function sendToRemoteSeat(input: RemoteSendInput, deps: TalkDeps = {}): Promise<TalkReply> {
  const target = talkHost(input.host, deps);
  if (!target.ok) return target.reply;
  // typing_off: a seat on this entry's list gets no direct typing from this relay, whatever the send's form. Nothing is
  // sent, and the text isn't echoed. Queue work and actions on work items are other routes, and still pass.
  if (await sendIsTypingOff(target.host, input.session, deps)) {
    return { status: 403, body: typingOffSendRefusal(input.host, input.session) };
  }
  const self = (deps.selfHostId ?? getSelfHostId)();
  // Host identity is added at this forwarding boundary, as the CLI adds it (send.ts runHttpHostSend).
  const origin = input.sender && self && input.sender.split("@").length === 2 ? `${input.sender}@${self}` : input.sender ?? undefined;
  const stamp = (deps.now?.() ?? new Date()).toISOString();
  // A danger-override send types the text as given, as the CLI's raw path does.
  const raw = input.dangerouslyInteract === true;
  const text = raw ? input.text : wrapPaneEnvelope(origin, input.session, input.text, { stampISO: stamp, senderIssuedConversation: input.senderIssuedConversation });
  const sentLine = raw ? null : text.split("\n").find((line) => line.startsWith("Sent: ")) ?? null;
  const checked = input.expectedIdentity !== undefined;
  const res = await remoteJsonRequest(target.host, checked ? "/api/transport/send-expected" : "/api/transport/send", {
    method: "POST",
    timeoutMs: REMOTE_SEND_TIMEOUT_MS + (input.waitForIdleMs ?? 0),
    body: {
      ...(input.deliveryId !== undefined ? { deliveryId: input.deliveryId } : {}),
      ...(checked ? { expectedIdentity: input.expectedIdentity } : {}),
      session: input.session, text, exactText: raw ? undefined : input.text, verify: input.verify, force: input.force,
      waitForIdleMs: input.waitForIdleMs, dangerouslyInteract: input.dangerouslyInteract, typeWithoutChecking: input.typeWithoutChecking,
      reason: input.reason, actorSession: input.sender, ...(input.urgent ? { urgent: true } : {}),
      ...(input.raw ? { raw: true } : {}), ...(input.deliverNowOrNotAtAll ? { deliverNowOrNotAtAll: true } : {}),
      // Only a client that shows the sender this seat's conversation says so; the receiving machine then says to answer there.
      ...(input.readsBack ? { readsBack: true } : {}),
      // The caller's conversation is on this machine, not that one: an unsigned send's notice there offers no queue create.
      fromAnotherHost: true,
    },
    // The remote derives the sender from this header, re-stamped here with the origin triple; a body claim is never it.
    headers: { "X-OpenRig-Relay": self ?? "unknown", ...(origin && input.sender ? { "X-OpenRig-Session": origin } : {}),
      ...writeCheckRunHeaders(input.writeCheckRun) },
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
    // "advisories": that machine's own write check failed open; it is given at the top level, next to this daemon's.
    const receipt = Object.fromEntries((["identityContract", "checkedIdentity", "outboxIds", "advisories"] as const)
      .filter((key) => remote[key] !== undefined).map((key) => [key, remote[key]]));
    return { status: 200, body: { ok: remote.ok, ...base, outcome, ...receipt, remote } };
  }
  if (res.kind === "http") {
    // That machine's write check refused: nothing was sent there, and its refusal comes back as it gave it.
    const checkRefusal = res.status === 409 ? writeCheckRefusalOf(remote) : null;
    if (checkRefusal) return { status: 409, body: { ...checkRefusal, host: input.host } };
    // An older machine has no checked-send path: its API answers an unknown path 404 `not_found` (a missing seat names a reason).
    if (checked && res.status === 404 && remote?.error === "not_found" && typeof remote.reason !== "string") {
      return { status: 409, body: { ok: false, ...base, outcome: "unsupported", sent: false, reason: "remote_checked_send_unsupported",
        error: `Host '${input.host}' runs an OpenRig without a checked send, so nothing was sent. Update OpenRig there, or send without an expected conversation.` } };
    }
    const noInput = remote?.sent === false && remote.inputPhase === "not_reached";
    const inputIssued = remote?.sent === true || remote?.inputPhase === "attempted"
      || remote?.inputPhase === "written" || remote?.inputPhase === "submitted";
    if (nativeUnknown || remote?.outcome === "unconfirmed" || inputIssued || (!noInput && res.status! >= 500)) {
      return unconfirmed(res.detail, payload, res.status);
    }
    const reason = typeof remote?.reason === "string" ? remote.reason : "";
    const guidance = input.deliveryId !== undefined && Object.hasOwn(REPEATED_DELIVERY_GUIDANCE, reason) ? REPEATED_DELIVERY_GUIDANCE[reason] : undefined;
    return { status: 502, body: { ok: false, ...base, outcome: "refused", remoteStatus: res.status,
      remote: res.payload ?? null, error: res.detail || `HTTP ${res.status}`, ...(guidance ? { guidance } : {}) } };
  }
  if (res.kind === "bearer") return { status: 502, body: { ok: false, ...base, outcome: "auth-failed", error: res.detail } };
  if (requestNeverConnected(res)) {
    return { status: 502, body: { ok: false, ...base, outcome: "unavailable", error: `Host '${input.host}' wasn't reached: ${res.detail}` } };
  }
  return unconfirmed(res.kind === "timeout" ? `No answer from host '${input.host}' in time.` : res.detail);
}

/** A relayed broadcast's deadline: that machine answers after its own one-seat-at-a-time fan-out, as a local broadcast
 *  does, so it gets the local CLI's broadcast deadline (about 150 seats at 2 s each), plus any wait for idle. */
export const REMOTE_BROADCAST_TIMEOUT_MS = 300_000;

/** The sign-it notice for a send or broadcast relayed from another host leaves out the declared-sender queue create: run where
 *  the notice is read, it would make the task on the caller's host, not the recipient's. */
export const UNKNOWN_SENDER_RELAYED_NOTICE =
  "Delivered without sender identity: this request carried no X-OpenRig-Session header, so your recipient has no way of knowing who sent it. Follow up and sign it: from a seat shell the header stamps automatically, or join this shell to a seat, `eval \"$(rig attach --self --rig <rigId> --node <logicalId> --print-env)\"`, so its sends carry that seat's name (`rig attach --help` covers adding a new member).";

export interface RemoteBroadcastInput {
  host: string;
  /** The broadcast's target as this daemon's route reads it: named seats, or a rig, pod or every seat on that machine. */
  target: BroadcastTarget;
  text: string;
  /** This daemon's transport-derived sender (the X-OpenRig-Session header), never a body claim; null when unsigned. */
  sender: string | null;
  /** The caller asked for an enveloped fan-out (`rig send --to/--pod/--rig`); without it, the text goes as given. */
  enveloped: boolean;
  verify?: boolean;
  force?: boolean;
  waitForIdleMs?: number;
  dangerouslyInteract?: boolean;
  typeWithoutChecking?: boolean;
  reason?: string;
  urgent?: boolean;
  /** The caller's cancellation, passed only with waitForIdleMs: when the caller goes away, the request to that machine
   *  stops, so its fan-out, which waits too, doesn't type into a seat it hadn't started on, as a local one doesn't (#1513).
   *  Without a wait, the fan-out there runs to the end after the caller goes away, as a local one does (#3726). */
  signal?: AbortSignal;
  /** The inbound write-check marker of the request this forward serves (token stripped), when it carried one. */
  writeCheckRun?: string;
}

/** Broadcast on a registered machine: its own /api/transport/broadcast resolves the target on its topology and sends to
 *  each seat with its own guards, as `rig broadcast --host` has it do. The sender rides as its origin triple, as a relayed
 *  send's does. This daemon's typing_off list for that machine still holds:
 *  - named seats on the list, by any name that machine knows them by, are left out, each reported as not sent, and the rest go;
 *  - a rig, pod or whole-machine broadcast that could reach a listed seat isn't sent at all, because that machine resolves
 *    the members and can't be told to skip one. The answer says so and names the way that works (name the seats).
 *  Outcomes: the machine's per-seat results with `host`; `unconfirmed` (202) when the request may have arrived without a
 *  usable answer, since the fan-out may still be running there; `unavailable`, `auth-failed` or `refused` otherwise. */
export async function broadcastToRemoteHost(input: RemoteBroadcastInput, deps: TalkDeps = {}): Promise<TalkReply> {
  const target = talkHost(input.host, deps);
  if (!target.ok) return target.reply;
  const base = { host: input.host };
  const checked = await broadcastTypingOff(target.host, input.host, input.target, deps);
  if (!checked.send) return { status: checked.status, body: checked.body };
  const forward: Record<string, unknown> = { ...checked.target };
  const leftOut = checked.leftOut;

  const self = (deps.selfHostId ?? getSelfHostId)();
  const origin = input.sender && self && input.sender.split("@").length === 2 ? `${input.sender}@${self}` : input.sender ?? undefined;
  const res = await remoteJsonRequest(target.host, "/api/transport/broadcast", {
    method: "POST",
    timeoutMs: REMOTE_BROADCAST_TIMEOUT_MS + (input.waitForIdleMs ?? 0),
    body: {
      ...forward, text: input.text, verify: input.verify, force: input.force, waitForIdleMs: input.waitForIdleMs,
      dangerouslyInteract: input.dangerouslyInteract, typeWithoutChecking: input.typeWithoutChecking, reason: input.reason,
      ...(input.urgent ? { urgent: true } : {}),
      // That machine renders the From: line from the header below (or its unknown-sender marker); this value only asks for
      // the envelope, and any non-null value does, as the CLI's `rig broadcast --host` sends it.
      ...(input.enveloped ? { envelopeSender: origin ?? "unknown" } : {}),
    },
    headers: { "X-OpenRig-Relay": self ?? "unknown", ...(origin && input.sender ? { "X-OpenRig-Session": origin } : {}),
      ...writeCheckRunHeaders(input.writeCheckRun) },
    fetchImpl: deps.fetchImpl, env: deps.env, readFile: deps.readFile, signal: input.signal,
  });
  const notSent = leftOut.length > 0 ? { leftOut } : {};
  const payload = res.ok || res.kind === "http" ? res.payload : undefined;
  // That machine's sign-it warning for an unsigned broadcast names a declared-sender queue create, which, run where this answer
  // is read, would make the task on this machine: it's given in the relayed form, as a relayed send's notice is, keeping that
  // machine's "Held for delivery" when nothing has arrived there yet.
  const relayedWarning = (answer: Record<string, unknown>): Record<string, unknown> => input.sender === null && typeof answer.warning === "string"
    ? { ...answer, warning: answer.warning.startsWith("Held for delivery")
      ? UNKNOWN_SENDER_RELAYED_NOTICE.replace(/^Delivered/, "Held for delivery") : UNKNOWN_SENDER_RELAYED_NOTICE }
    : answer;
  const remote = payload && typeof payload === "object" && !Array.isArray(payload) ? relayedWarning(payload as Record<string, unknown>) : null;
  const unconfirmed = (error: string, remoteStatus?: number): TalkReply => ({ status: 202, body: { ok: false, ...base, ...notSent,
    outcome: "unconfirmed", error, ...(remote ? { remote } : {}), ...(remoteStatus !== undefined ? { remoteStatus } : {}),
    guidance: `The broadcast may still be running on ${input.host}, and some seats may have it. Don't send the whole broadcast `
      + "again: that can duplicate it. Look at each seat there before sending to any of them again." } });
  if (!res.ok && (res.status === 401 || res.status === 403)) {
    return { status: 502, body: { ok: false, ...base, ...notSent, outcome: "auth-failed", remoteStatus: res.status,
      remote: payload ?? null, error: (res.kind === "http" ? res.detail : "") || `HTTP ${res.status}` } };
  }
  if (res.ok) {
    if (!remote || typeof remote.sent !== "number" || !Array.isArray(remote.results)) return unconfirmed("The remote did not confirm the broadcast.", res.status);
    return { status: 200, body: { ...withLeftOut(remote as Record<string, unknown> & { results: unknown[] }, leftOut), ...base } };
  }
  // A refusal before that machine's fan-out (a 4xx) sent nothing; a server error may have come partway through it.
  if (res.kind === "http") {
    if (res.status! >= 500) return unconfirmed(res.detail, res.status);
    // That machine's write check refused before its fan-out: its refusal comes back as it gave it.
    const checkRefusal = res.status === 409 ? writeCheckRefusalOf(remote) : null;
    if (checkRefusal) return { status: 409, body: { ...checkRefusal, ...base } };
    return { status: 502, body: { ok: false, ...base, ...notSent, outcome: "refused", remoteStatus: res.status,
      remote: res.payload ?? null, error: res.detail || `HTTP ${res.status}` } };
  }
  if (res.kind === "bearer") return { status: 502, body: { ok: false, ...base, ...notSent, outcome: "auth-failed", error: res.detail } };
  if (requestNeverConnected(res)) {
    return { status: 502, body: { ok: false, ...base, ...notSent, outcome: "unavailable",
      error: `Host '${input.host}' wasn't reached, so nothing was sent there: ${res.detail}` } };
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
