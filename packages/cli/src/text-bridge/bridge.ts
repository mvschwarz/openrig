// The reference text bridge: the small local program between the OpenRig daemon's relay and the phone hardware.
//
// Outbound: the daemon POSTs a relay envelope here (OPENRIG_RELAY_URL, with OPENRIG_RELAY_OUTBOUND_TOKEN). The bridge
// maps the envelope's alias to a number from its private config and hands the text to the backend. A 200 means the
// BACKEND ACCEPTED the text (custody): never that it reached the phone, and never that anyone read it.
//
// Inbound: every pollSeconds the bridge lists the backend's received messages and posts each one from a known number to
// the daemon as the person's alias (POST /api/gateway/relay/inbound, with OPENRIG_RELAY_INBOUND_TOKEN). It sends no
// replyRef: the daemon correlates a text reply by its leading code. A number the config doesn't know is never forwarded
// as anyone; it is noted in the bridge's own log with only its last two digits.
//
// Joining: the setup step puts a one-time phrase in the config. The first phone that texts it becomes the phrase's
// alias, the phrase is cleared, the daemon is told (POST /api/gateway/relay/text-route/joined), and the test text it
// returns is sent to that phone.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { appendFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { timingSafeEqual } from "node:crypto";
import { BackendSendError, type InboundText, type TextBackend } from "./backend.js";
import { createGlinetBackend } from "./backend-glinet.js";
import {
  loadBridgeConfig,
  normalizeNumber,
  numberTail,
  readPasswordFile,
  readRelayTokens,
  recordJoinedPhone,
  redactNumbers,
  type TextBridgeConfig,
} from "./config.js";
import { canonicalSha256, JsonlLog, sha256Hex } from "./state-log.js";

export const SEND_LOG_FILE = "send-log.jsonl";
export const SEEN_LOG_FILE = "seen-log.jsonl";
export const INBOUND_ALIAS_LOG_FILE = "inbound-aliases.jsonl";
export const BRIDGE_LOG_FILE = "bridge.log";
export const POSSIBLY_REPEATED_PREFIX = "(possibly repeated) ";
export const MAX_OUTBOUND_BYTES = 256 * 1024;
const DAEMON_TIMEOUT_MS = 15_000;
const ACCEPTED_MEANING = "The phone backend accepted this text for sending. That is custody only: it is not proof the text reached the phone or was read.";

/** One step of a text's send. `sending` is written BEFORE the backend is called and `sent` after it accepted, so a
 *  `sending` with no `sent` means the bridge can't tell whether the text went (a crash, or a lost answer). */
export interface SendRecord {
  deliveryId: string;
  handle: string;
  payloadSha256: string;
  status: "sending" | "sent" | "failed";
  at: string;
  possiblyRepeated?: true;
  detail?: string;
}

export type SeenStatus = "forwarded" | "unknown-sender" | "conflict" | "refused" | "join-pending" | "joined" | "empty";

/** A received message the bridge has dealt with, by event id. `fp` fingerprints the message so a backend that reuses an
 *  id for a different message is noticed. `derived` marks an id the bridge computed because the backend gave none.
 *  `detail`: why the daemon refused it for good (a conflict, or a message too large), as the daemon said. */
export interface SeenRecord {
  eventId: string;
  status: SeenStatus;
  at: string;
  fp: string;
  derived?: true;
  alias?: string;
  /** The first test payload, saved before sending so join retries do not regenerate different words. */
  testPayload?: { deliveryId: string; text: string };
  detail?: string;
}

/** The first attribution of an inbound event, durable before posting and separate from its completed/seen state. */
interface InboundAliasRecord {
  eventId: string;
  fp: string;
  alias: string;
  at: string;
}

export type DeliverResult =
  | { kind: "sent"; possiblyRepeated: boolean }
  | { kind: "deduplicated" }
  | { kind: "conflict" }
  | { kind: "unknown-alias" }
  | { kind: "failed"; definite: boolean; detail: string }
  | { kind: "log-unavailable"; detail: string };

export interface TextBridgeOptions {
  /** The config file, rewritten when a join phrase is used. */
  configPath: string;
  config: TextBridgeConfig;
  tokens: { outboundToken: string; inboundToken: string };
  backend: TextBackend;
  fetchImpl?: typeof fetch;
  /** Each line of the bridge's own log. Default: stdout plus `<stateDir>/bridge.log`. */
  log?: (line: string) => void;
  now?: () => Date;
  /** Poll on a timer after start (default true). Tests turn it off and call pollOnce(). */
  autoPoll?: boolean;
}

export interface TextBridge {
  start(): Promise<{ host: string; port: number }>;
  /** One poll of the backend's received messages (serialized with any timer poll). */
  pollOnce(): Promise<void>;
  /** Send through the idempotent path, as the outbound listener does. */
  deliver(input: { deliveryId: string; handle: string; text: string; payloadSha256: string }): Promise<DeliverResult>;
  stop(): Promise<void>;
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function bearerMatches(header: string | undefined, expected: string): boolean {
  const match = typeof header === "string" ? /^Bearer\s+(\S+)$/.exec(header.trim()) : null;
  const given = Buffer.from(match?.[1] ?? "", "utf8");
  const want = Buffer.from(expected, "utf8");
  if (given.length !== want.length) {
    timingSafeEqual(want, want);
    return false;
  }
  return want.length > 0 && timingSafeEqual(given, want);
}

function readBody(req: IncomingMessage, limit: number): Promise<{ ok: true; text: string } | { ok: false; status: number; error: string }> {
  return new Promise((done) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (r: { ok: true; text: string } | { ok: false; status: number; error: string }) => {
      if (!settled) { settled = true; done(r); }
    };
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > limit) {
        finish({ ok: false, status: 413, error: "payload_too_large" });
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => finish({ ok: true, text: Buffer.concat(chunks).toString("utf8") }));
    req.on("error", () => finish({ ok: false, status: 400, error: "stream_error" }));
  });
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "content-length": String(Buffer.byteLength(text)), ...headers });
  res.end(text);
}

/** The few envelope fields the bridge needs. Other fields are the daemon's business, and new ones are allowed. */
function readEnvelope(parsed: unknown): { ok: true; deliveryId: string; handle: string; text: string } | { ok: false; error: string } {
  if (!isObj(parsed)) return { ok: false, error: "the envelope must be a JSON object" };
  if (parsed.v !== 1) return { ok: false, error: "expected protocol version v: 1" };
  if (typeof parsed.deliveryId !== "string" || !parsed.deliveryId.trim()) return { ok: false, error: "deliveryId must be a non-empty string" };
  if (!isObj(parsed.recipient) || typeof parsed.recipient.handle !== "string" || !parsed.recipient.handle.trim()) {
    return { ok: false, error: "recipient.handle must be a non-empty string (the person's alias)" };
  }
  const body = typeof parsed.body === "string" ? parsed.body : "";
  const summary = typeof parsed.summary === "string" ? parsed.summary : "";
  // `body` is the whole text to send (it already carries the reply code and how to reply).
  const text = body.trim() ? body : summary;
  if (!text.trim()) return { ok: false, error: "the envelope has no body or summary to send" };
  return { ok: true, deliveryId: parsed.deliveryId, handle: parsed.recipient.handle, text };
}

function normalizePhrase(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** The daemon's event id: the backend's own message id when it has one. ONLY when it has none, a hash of sender, the
 *  backend's time, the text and its storage index, marked `derived`.
 *
 *  A hash alone is not proof that it tells a replay (the same message read again) from two genuine identical messages
 *  (the person sent the same words twice in the same minute): with no index the two collapse into one event, and if the
 *  backend renumbers its storage the same message gets a new id and is forwarded again. A real router sample is needed
 *  to confirm which fields the router gives and whether they are stable. */
export function eventIdFor(kind: string, msg: InboundText): { eventId: string; derived: boolean } {
  if (msg.id !== null) {
    const id = /^[A-Za-z0-9._-]{1,200}$/.test(msg.id) ? msg.id : `h-${sha256Hex(msg.id).slice(0, 32)}`;
    return { eventId: `${kind}:${id}`, derived: false };
  }
  const hash = sha256Hex(JSON.stringify([normalizeNumber(msg.from), msg.time, msg.text, msg.index])).slice(0, 40);
  return { eventId: `${kind}:d-${hash}`, derived: true };
}

function messageFingerprint(msg: InboundText): string {
  return sha256Hex(JSON.stringify([normalizeNumber(msg.from), msg.time, msg.text]));
}

/** Oldest first when every message has a readable time (so a join phrase is handled before later texts from that
 *  phone); otherwise the backend's order. */
function inArrivalOrder(messages: InboundText[]): InboundText[] {
  const times = messages.map((m) => (m.sentAt ? Date.parse(m.sentAt) : m.time ? Date.parse(m.time) : Number.NaN));
  if (times.some((t) => Number.isNaN(t))) return messages;
  return messages.map((m, i) => ({ m, t: times[i]!, i })).sort((a, b) => a.t - b.t || a.i - b.i).map((x) => x.m);
}

export function createTextBridge(opts: TextBridgeOptions): TextBridge {
  const now = opts.now ?? (() => new Date());
  const fetchImpl = opts.fetchImpl ?? fetch;
  const configPath = resolve(opts.configPath);
  let config = opts.config;
  const backend = opts.backend;
  mkdirSync(config.stateDir, { recursive: true, mode: 0o700 });
  const logPath = join(config.stateDir, BRIDGE_LOG_FILE);
  const log = opts.log ?? ((line: string) => {
    const stamped = `${now().toISOString()} ${line}`;
    console.log(stamped);
    try { appendFileSync(logPath, `${stamped}\n`, { mode: 0o600 }); } catch { /* stdout still has it */ }
  });

  const sendLog = new JsonlLog<SendRecord>(join(config.stateDir, SEND_LOG_FILE));
  const seenLog = new JsonlLog<SeenRecord>(join(config.stateDir, SEEN_LOG_FILE));
  const inboundAliasLog = new JsonlLog<InboundAliasRecord>(join(config.stateDir, INBOUND_ALIAS_LOG_FILE));
  const sends = new Map<string, SendRecord>();
  for (const r of sendLog.readAll((n) => log(`send log line ${n} couldn't be read and was skipped`))) sends.set(r.deliveryId, r);
  const seen = new Map<string, SeenRecord>();
  for (const r of seenLog.readAll((n) => log(`seen log line ${n} couldn't be read and was skipped`))) seen.set(r.eventId, r);

  const inboundAliases = new Map<string, InboundAliasRecord>();
  for (const r of inboundAliasLog.readAll((n) => log(`inbound alias log line ${n} couldn't be read and was skipped`))) inboundAliases.set(r.eventId, r);

  const locks = new Map<string, Promise<unknown>>();
  const withLock = async <T>(key: string, fn: () => Promise<T>): Promise<T> => {
    const prior = locks.get(key) ?? Promise.resolve();
    const next = prior.then(fn, fn);
    locks.set(key, next);
    try {
      return await next;
    } finally {
      if (locks.get(key) === next) locks.delete(key);
    }
  };

  const recordSend = (r: SendRecord): void => {
    sendLog.append(r);
    sends.set(r.deliveryId, r);
  };

  const markSeen = (r: Omit<SeenRecord, "at">): void => {
    const record = { ...r, at: now().toISOString() } as SeenRecord;
    seen.set(record.eventId, record);
    try {
      seenLog.append(record);
    } catch (error) {
      log(`the seen log couldn't be saved for ${record.eventId} (${(error as Error).message}); after a restart it may be offered to the daemon again, which de-duplicates it`);
    }
  };

  const deliver: TextBridge["deliver"] = (input) => withLock(input.deliveryId, async (): Promise<DeliverResult> => {
    const prior = sends.get(input.deliveryId);
    if (prior && prior.payloadSha256 !== input.payloadSha256) return { kind: "conflict" };
    if (prior?.status === "sent") return { kind: "deduplicated" };
    const number = config.people[input.handle];
    if (!number) return { kind: "unknown-alias" };
    // A `sending` with no `sent`: the earlier attempt may have gone out. Send once more, saying so. A later definite
    // refusal doesn't undo that: its `failed` record keeps the mark.
    const possiblyRepeated = prior?.status === "sending" || (prior?.status === "failed" && prior.possiblyRepeated === true);
    const text = possiblyRepeated ? `${POSSIBLY_REPEATED_PREFIX}${input.text}` : input.text;
    const base = { deliveryId: input.deliveryId, handle: input.handle, payloadSha256: input.payloadSha256 };
    try {
      recordSend({ ...base, status: "sending", at: now().toISOString() });
    } catch (error) {
      return { kind: "log-unavailable", detail: `the send log couldn't be saved (${(error as Error).message}); nothing was sent` };
    }
    try {
      await backend.send(number, text);
    } catch (error) {
      const definite = error instanceof BackendSendError && error.definite;
      const detail = redactNumbers((error as Error).message);
      if (definite) {
        // Certainly not sent: a replay sends it plainly, unless an earlier attempt may have gone out. (If this record can't
        // be saved, the replay says "possibly repeated", which is still honest.)
        try {
          recordSend({ ...base, status: "failed", at: now().toISOString(), detail, ...(possiblyRepeated ? { possiblyRepeated: true as const } : {}) });
        } catch { /* stays "sending" */ }
      }
      log(`text ${input.deliveryId} for '${input.handle}' was not confirmed: ${detail}${definite ? "" : " (the backend may have taken it; a replay is marked possibly repeated)"}`);
      return { kind: "failed", definite, detail };
    }
    const sent: SendRecord = { ...base, status: "sent", at: now().toISOString(), ...(possiblyRepeated ? { possiblyRepeated: true as const } : {}) };
    try {
      recordSend(sent);
    } catch (error) {
      sends.set(sent.deliveryId, sent);
      log(`text ${input.deliveryId} was accepted, but its sent mark couldn't be saved (${(error as Error).message}); after a restart a replay would be sent again, marked possibly repeated`);
    }
    log(`text ${input.deliveryId} for '${input.handle}' accepted by the ${backend.kind} backend${possiblyRepeated ? ", marked possibly repeated" : ""} (custody, not arrival)`);
    return { kind: "sent", possiblyRepeated };
  });

  const handleOutbound = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if ((req.method ?? "GET").toUpperCase() !== "POST") {
      sendJson(res, 405, { ok: false, error: "method_not_allowed", message: "The text bridge takes POST only" }, { allow: "POST" });
      return;
    }
    const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    if (!bearerMatches(auth, opts.tokens.outboundToken)) {
      sendJson(res, 401, { ok: false, error: "unauthorized" });
      return;
    }
    const body = await readBody(req, MAX_OUTBOUND_BYTES);
    if (!body.ok) {
      sendJson(res, body.status, { ok: false, error: body.error });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(body.text);
    } catch {
      sendJson(res, 400, { ok: false, error: "invalid_json" });
      return;
    }
    const envelope = readEnvelope(parsed);
    if (!envelope.ok) {
      sendJson(res, 400, { ok: false, error: "invalid_envelope", message: envelope.error });
      return;
    }
    const result = await deliver({ deliveryId: envelope.deliveryId, handle: envelope.handle, text: envelope.text, payloadSha256: canonicalSha256(parsed) });
    switch (result.kind) {
      case "sent":
        sendJson(res, 200, { ok: true, deliveryId: envelope.deliveryId, deduplicated: false, possiblyRepeated: result.possiblyRepeated, accepted: ACCEPTED_MEANING });
        return;
      case "deduplicated":
        sendJson(res, 200, { ok: true, deliveryId: envelope.deliveryId, deduplicated: true, accepted: ACCEPTED_MEANING });
        return;
      case "conflict":
        log(`text ${envelope.deliveryId} came again with different content; refused, nothing sent`);
        sendJson(res, 409, { ok: false, error: "delivery_id_payload_conflict", deliveryId: envelope.deliveryId });
        return;
      case "unknown-alias":
        log(`text ${envelope.deliveryId} is for '${envelope.handle}', which has no number in the bridge config; nothing sent`);
        sendJson(res, 422, { ok: false, error: "unknown_alias", handle: envelope.handle,
          message: `No phone number is set for '${envelope.handle}' in the text bridge's people map, so nothing was sent. Add it there (or have the person text the join phrase); the daemon's next replay then sends it.` });
        return;
      case "failed":
        sendJson(res, 502, { ok: false, error: "backend_send_failed", definite: result.definite, message: result.detail });
        return;
      case "log-unavailable":
        sendJson(res, 503, { ok: false, error: "send_log_unavailable", message: result.detail });
        return;
    }
  };

  const postDaemon = async (path: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown>; error?: string }> => {
    try {
      const res = await fetchImpl(`${config.daemonUrl}${path}`, {
        method: "POST",
        headers: { authorization: `Bearer ${opts.tokens.inboundToken}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(DAEMON_TIMEOUT_MS),
      });
      const raw = await res.text();
      let parsed: Record<string, unknown> = {};
      try {
        const json = JSON.parse(raw) as unknown;
        if (isObj(json)) parsed = json;
      } catch { /* not JSON */ }
      return { status: res.status, body: parsed };
    } catch (error) {
      return { status: 0, body: {}, error: (error as Error).message };
    }
  };

  const describeReply = (r: { status: number; body: Record<string, unknown>; error?: string }): string => {
    if (r.status === 0) return `daemon unreachable: ${r.error ?? "no answer"}`;
    const code = typeof r.body.error === "string" ? ` ${r.body.error}` : "";
    const message = typeof r.body.message === "string" ? `: ${r.body.message}` : "";
    return `HTTP ${r.status}${code}${message}`;
  };

  /** Tell the daemon the person joined, then send the test text it returns. Retried every poll until done. */
  const completeJoin = async (record: SeenRecord): Promise<void> => {
    const alias = record.alias;
    if (!alias) return;
    if (!config.people[alias]) {
      log(`the join for '${alias}' is waiting: '${alias}' has no number in the config any more`);
      return;
    }
    const reply = await postDaemon("/api/gateway/relay/text-route/joined", { handle: alias, eventId: record.eventId });
    if (reply.status === 200 && reply.body.alreadyVerified === true) {
      markSeen({ ...record, status: "joined" });
      log(`'${alias}' joined; the daemon says this text route is already verified, so no test text`);
      return;
    }
    const { deliveryId: offeredId, text: offeredText } = reply.body;
    if (reply.status !== 200 || reply.body.joined !== true || typeof offeredId !== "string" || !offeredId || typeof offeredText !== "string" || !offeredText) {
      log(`the daemon didn't take the join for '${alias}' (${describeReply(reply)}); trying again next poll`);
      return;
    }
    let payload = record.testPayload;
    if (!payload) {
      payload = { deliveryId: offeredId, text: offeredText };
      const pending: SeenRecord = { ...record, testPayload: payload, at: now().toISOString() };
      try {
        seenLog.append(pending);
        seen.set(pending.eventId, pending);
        record = pending;
      } catch (error) {
        log(`the test text for '${alias}' couldn't be saved (${(error as Error).message}); nothing sent, trying again next poll`);
        return;
      }
    }
    const { deliveryId, text } = payload;
    const sent = await deliver({ deliveryId, handle: alias, text, payloadSha256: canonicalSha256({ join: true, deliveryId, handle: alias, text }) });
    if (sent.kind === "sent" || sent.kind === "deduplicated") {
      markSeen({ ...record, status: "joined" });
      log(`'${alias}' joined; test text ${deliveryId} handed to the backend`);
      return;
    }
    log(`the test text for '${alias}' wasn't sent (${sent.kind === "failed" || sent.kind === "log-unavailable" ? sent.detail : sent.kind}); trying again next poll`);
  };

  /** The last reason each unforwarded message was logged with, so a retry every poll logs once per reason. */
  const waiting = new Map<string, string>();

  const aliasFor = (number: string): string | null => {
    const key = normalizeNumber(number);
    for (const [alias, n] of Object.entries(config.people)) if (normalizeNumber(n) === key) return alias;
    return null;
  };

  const handleInbound = async (msg: InboundText): Promise<void> => {
    const text = msg.text.replace(/\0/g, "");
    const fp = messageFingerprint(msg);
    const ids = eventIdFor(backend.kind, msg);
    let eventId = ids.eventId;
    const derived = ids.derived ? { derived: true as const } : {};
    // The backend reused an id for a different message (a storage slot, say): give this one its own id, rather than
    // treating a new reply as one already forwarded.
    const sameId = seen.get(eventId) ?? inboundAliases.get(eventId);
    if (sameId && sameId.fp !== fp) eventId = `${eventId}.r-${fp.slice(0, 12)}`;
    if (seen.has(eventId)) return;
    if (!text.trim()) {
      markSeen({ eventId, status: "empty", fp, ...derived });
      return;
    }

    if (config.join && normalizePhrase(text) === normalizePhrase(config.join.phrase)) {
      const alias = config.join.alias;
      const saved = recordJoinedPhone(configPath, config.join, msg.from);
      if (!saved.ok && "superseded" in saved) {
        // The setup step saved a newer phrase since this poll read the config: that one stands, and this text is ordinary.
        reloadPeopleAndJoin();
        log(`a replaced join phrase arrived from a phone ending in ${numberTail(msg.from)}; it wasn't used, and the newer phrase stays`);
      } else if (!saved.ok) {
        log(`the join phrase arrived, but the config couldn't be saved (${saved.error}); the phrase stays usable and is tried again next poll`);
        return;
      } else {
        config = { ...config, people: saved.config.people, join: null };
        const record: SeenRecord = { eventId, status: "join-pending", fp, alias, at: now().toISOString(), ...derived };
        markSeen(record);
        log(`the join phrase arrived from a phone ending in ${numberTail(msg.from)}: that phone is now '${alias}', and the phrase is used up`);
        await completeJoin(record);
        return;
      }
    }

    const firstAlias = inboundAliases.get(eventId);
    const alias = firstAlias?.alias ?? aliasFor(msg.from);
    if (!alias) {
      markSeen({ eventId, status: "unknown-sender", fp, ...derived });
      log(`a text from an unregistered number ending in ${numberTail(msg.from)} was not forwarded (event ${eventId}); it stays in the phone's inbox`);
      return;
    }
    if (!firstAlias) {
      const pinned: InboundAliasRecord = { eventId, fp, alias, at: now().toISOString() };
      try {
        inboundAliasLog.append(pinned);
        inboundAliases.set(eventId, pinned);
      } catch (error) {
        log(`the sender of text ${eventId} couldn't be saved (${(error as Error).message}); not forwarded, trying again next poll`);
        return;
      }
    }
    const reply = await postDaemon("/api/gateway/relay/inbound", {
      eventId,
      sender: { handle: alias },
      text,
      ...(msg.sentAt ? { sentAt: msg.sentAt } : {}),
    });
    if (reply.status >= 200 && reply.status < 300) {
      markSeen({ eventId, status: "forwarded", fp, alias, ...derived });
      waiting.delete(eventId);
      const outcome = ["verified", "landed", "deduplicated"].filter((k) => reply.body[k] !== undefined && reply.body[k] !== false)
        .map((k) => (k === "landed" ? `landed ${String(reply.body.landed)}` : k)).join(", ");
      log(`forwarded text ${eventId} from '${alias}'${outcome ? ` (${outcome})` : ""}`);
      return;
    }
    // Marked seen only when the daemon refused it for good: this event id is already on record with other words (409), or
    // the message is too large (413). The reason is kept in the seen log. Anything else may pass once something changes (a
    // sender or route the daemon doesn't know yet, an older daemon, auth, a store it couldn't read just now), so the
    // message stays unseen and goes again every poll, logged once per reason: a person's reply is never dropped.
    if (reply.status === 409 || reply.status === 413) {
      markSeen({ eventId, status: reply.status === 409 ? "conflict" : "refused", fp, alias, ...derived, detail: describeReply(reply) });
      waiting.delete(eventId);
      log(`the daemon refused text ${eventId} from '${alias}' for good (${describeReply(reply)}); not retried`);
      return;
    }
    const why = describeReply(reply);
    if (waiting.get(eventId) !== why) log(`couldn't forward text ${eventId} from '${alias}' (${why}); trying again every poll`);
    waiting.set(eventId, why);
  };

  /** People and the join phrase are re-read every poll, so a setup step can change them without a restart. */
  let lastReloadError: string | null = null;
  const reloadPeopleAndJoin = (): void => {
    const loaded = loadBridgeConfig(configPath);
    if (!loaded.ok) {
      if (lastReloadError !== loaded.error) log(`the config couldn't be re-read (${loaded.error}); keeping the people and join phrase already loaded`);
      lastReloadError = loaded.error;
      return;
    }
    lastReloadError = null;
    config = { ...config, people: loaded.config.people, join: loaded.config.join };
  };

  const doPoll = async (): Promise<void> => {
    reloadPeopleAndJoin();
    for (const record of [...seen.values()]) if (record.status === "join-pending") await completeJoin(record);
    let messages: InboundText[];
    try {
      messages = await backend.listInbound(log);
    } catch (error) {
      log(`couldn't read the ${backend.kind} backend's messages (${redactNumbers((error as Error).message)}); trying again next poll`);
      return;
    }
    for (const msg of inArrivalOrder(messages)) {
      try {
        await handleInbound(msg);
      } catch (error) {
        log(`a received message couldn't be handled (${redactNumbers((error as Error).message)}); trying again next poll`);
      }
    }
  };

  let pollChain: Promise<void> = Promise.resolve();
  const pollOnce = (): Promise<void> => {
    const run = pollChain.then(doPoll, doPoll);
    pollChain = run.catch(() => {});
    return run;
  };

  let server: Server | null = null;
  let timer: NodeJS.Timeout | null = null;
  let stopped = false;

  return {
    deliver,
    pollOnce,
    async start() {
      const srv = createServer((req, res) => {
        handleOutbound(req, res).catch((error: unknown) => {
          log(`an outbound request failed (${redactNumbers((error as Error).message)})`);
          if (!res.headersSent) sendJson(res, 500, { ok: false, error: "internal_error" });
        });
      });
      await new Promise<void>((done, fail) => {
        srv.once("error", fail);
        srv.listen(config.listen.port, config.listen.host, () => {
          srv.off("error", fail);
          done();
        });
      });
      server = srv;
      const port = (srv.address() as AddressInfo).port;
      if (opts.autoPoll !== false) {
        const loop = async (): Promise<void> => {
          if (stopped) return;
          await pollOnce().catch(() => {});
          if (!stopped) timer = setTimeout(() => { void loop(); }, config.backend.pollSeconds * 1000);
        };
        void loop();
      }
      return { host: config.listen.host, port };
    },
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      const srv = server;
      server = null;
      if (srv) {
        await new Promise<void>((done) => {
          srv.close(() => done());
          srv.closeAllConnections();
        });
      }
      await pollChain;
    },
  };
}

/** Everything `rig gateway text-bridge run` needs, read and checked before anything listens. */
export function prepareTextBridge(configPath: string): { ok: true; bridge: TextBridge; config: TextBridgeConfig; warnings: string[] } | { ok: false; error: string } {
  const loaded = loadBridgeConfig(configPath);
  if (!loaded.ok) return loaded;
  const config = loaded.config;
  const tokens = readRelayTokens(config.relayEnvFile, config.listen);
  if (!tokens.ok) return tokens;
  const password = readPasswordFile(config.backend.passwordFile);
  if (!password.ok) return password;
  const warnings = [...loaded.warnings, ...tokens.tokens.warnings, ...password.warnings];
  const passwordFile = config.backend.passwordFile;
  const backend = createGlinetBackend({
    url: config.backend.url,
    username: config.backend.username,
    bus: config.backend.bus,
    password: () => {
      const again = readPasswordFile(passwordFile);
      if (!again.ok) throw new Error(again.error);
      return again.password;
    },
  });
  const bridge = createTextBridge({ configPath, config, tokens: tokens.tokens, backend });
  return { ok: true, bridge, config, warnings };
}
