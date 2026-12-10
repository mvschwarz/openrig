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
import { listsSeat, seatNamesOn, seatOn, TYPING_OFF_DETAIL } from "./typing-off.js";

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
  // typing_off: a seat on this entry's list gets no direct typing from this relay, whatever the send's form. Nothing is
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
  target: { sessions: string[] } | { pod: string; rig?: string } | { rig: string } | { global: true };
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
  const listed = target.host.typing_off ?? [];
  const spec = input.target;
  const base = { host: input.host };

  let forward: Record<string, unknown>;
  const leftOut: Array<Record<string, unknown>> = [];
  if ("sessions" in spec) {
    // As for a relayed send, the choice follows the seat: a name that isn't listed is looked up on that machine for the seat's
    // other names, and not knowing refuses nothing.
    const off = await Promise.all(spec.sessions.map(async (s) => listed.length > 0
      && (listsSeat(target.host, s) || listsSeat(target.host, s, await seatNamesOn(target.host, s, deps)))));
    const sessions = spec.sessions.filter((s, i) => { if (off[i]) leftOut.push(
      { ok: false, sessionName: s.trim(), sent: false, inputPhase: "not_reached", reason: "protected_target", error: TYPING_OFF_DETAIL }); return !off[i]; });
    if (sessions.length === 0) {
      return { status: 200, body: { ...base, total: leftOut.length, sent: 0, failed: leftOut.length, results: leftOut } };
    }
    forward = { sessions };
  } else {
    // A whole-machine broadcast can reach every listed seat. A rig or pod broadcast reaches a listed seat in that rig or pod as
    // that machine's own seat status places it: a listed name isn't read as the seat's address just because it has an "@" (an
    // attached terminal's name can, while its seat is in another rig). When that machine can't place it, the listed name is
    // read as an ordinary address, pod-member@rig; a name that isn't one isn't counted, since not knowing refuses nothing.
    // An empty rig is no rig, as that machine's pod broadcast reads it (it then searches every rig).
    const rig = "rig" in spec && spec.rig ? spec.rig : undefined;
    const pod = "pod" in spec ? spec.pod : undefined;
    const inScope = async (seat: string): Promise<boolean> => {
      const known = await seatOn(target.host, seat, deps);
      if (known?.rig && (pod === undefined || known.pod)) {
        return (rig === undefined || known.rig === rig) && (pod === undefined || known.pod === pod);
      }
      const at = seat.lastIndexOf("@");
      if (at <= 0) return false;
      const member = seat.slice(0, at);
      return (rig === undefined || seat.slice(at + 1) === rig) && (pod === undefined || member === pod || member.startsWith(`${pod}-`));
    };
    const whole = rig === undefined && pod === undefined;
    const counted = whole ? [] : await Promise.all(listed.map(inScope));
    const reachable = whole ? listed : listed.filter((_, i) => counted[i]);
    if (reachable.length > 0) {
      const what = "pod" in spec ? `pod '${spec.pod}'${rig ? ` in rig '${rig}'` : ""}` : rig ? `rig '${rig}'` : "every seat";
      return { status: 403, body: { ok: false, ...base, total: 0, sent: 0, failed: 0, results: [], error: "protected_target",
        detail: `Nothing was sent to ${input.host}. Typing into ${reachable.join(", ")} is off here, and a broadcast to ${what} `
          + `on that machine can't leave ${reachable.length === 1 ? "it" : "them"} out. Send to the other seats by name instead.` } };
    }
    forward = { ...spec };
  }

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
    headers: { "X-OpenRig-Relay": self ?? "unknown", ...(origin && input.sender ? { "X-OpenRig-Session": origin } : {}) },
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
    return { status: 200, body: { ...remote, ...base, total: Number(remote.total ?? remote.results.length) + leftOut.length,
      failed: Number(remote.failed ?? 0) + leftOut.length, results: [...remote.results as unknown[], ...leftOut] } };
  }
  // A refusal before that machine's fan-out (a 4xx) sent nothing; a server error may have come partway through it.
  if (res.kind === "http") {
    if (res.status! >= 500) return unconfirmed(res.detail, res.status);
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
