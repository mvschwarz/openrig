import { createHash } from "node:crypto";
import { join } from "node:path";
import {
  HANDLE_PATTERN,
  loadHumanRegistry,
  registeredPeople,
  resolveRelayHandle,
  type HumanFragment,
} from "./human-registry.js";
import {
  authenticateRelayInboundToken,
  loadRelayProfiles,
} from "./relay-config.js";
import {
  RELAY_PROTOCOL_VERSION,
  buildRelayExpectedReceipts,
  decodeRelayReplyRef,
  encodeRelayReplyRef,
  findPendingRelayReplyRef,
  hashRelayConnectorRef,
  relayStatePaths,
  validateRelayOutboundEnvelope,
  type RelayOutboundEnvelope,
  type RelayPayloadCarry,
  type RelayReplyRefPayload,
  type RelayReplyRefToken,
} from "./relay-outbound.js";
import { DispatchBuffer } from "./dispatch-buffer.js";
import { checkCurrentTextEligibility, recordTextSkip } from "./text-route-delivery.js";
import { connectorHasTextRoute, correlateTextReply, landTextWords, TEXT_PROVENANCE, textInboundQitemId, type TextReplyCandidate, type TextReplyCorrelation } from "./text-route-inbound.js";
import { stripLeadingReplyCode, TextRouteStore } from "./text-route-store.js";
import { readTextRoutesFile, textRouteSenderNotBound } from "./text-routes.js";
import { SeenStore, nodeStateFs, type StateFsOps } from "./slack/state-store.js";
import type { RelayOwnerNotificationReceipt } from "../queue-transition-log.js";
import type { QueueRepository } from "../queue-repository.js";
import {
  MissionControlWriteContractError,
  type MissionControlActionInput,
  type MissionControlWriteContract,
} from "../mission-control/mission-control-write-contract.js";
import type { MissionControlActionLog } from "../mission-control/mission-control-action-log.js";

export const RELAY_INBOUND_SEEN_FILE = "relay-inbound-seen.jsonl" as const;
export const RELAY_INBOUND_MAX_BODY_BYTES = 64 * 1024;

const EVENT_ID_PATTERN = /^[A-Za-z0-9._:-]{1,256}$/;
const MAX_REPLY_REF_CHARS = 4096;
const MAX_REPLY_TEXT_CHARS = 32_768;
/** `landed:` is a text route event whose words landed as a row (its hash is the words'), text-route-inbound.ts. */
const VALID_SEEN_STATUS_PATTERN = /^(received|processed|landed):([0-9a-f]{64})$/;
const SUSPECT_SEEN_STATUS = "suspect";

export type RelayInboundOrdering = "after-question" | "uncertain";

export interface RelayInboundEnvelope {
  eventId: string;
  sender: { handle: string };
  /** Required, except on a connector that's someone's urgent text route: a phone conversation carries none, and the
   *  daemon correlates the reply by its leading code or `inReplyTo` (text-route-inbound.ts). */
  replyRef: string | null;
  text: string;
  ordering: RelayInboundOrdering;
  /** A text route reply that names the text it answers (for example an iMessage inline reply): that text's deliveryId. */
  inReplyTo?: { deliveryId: string };
  /** When the phone or network says the reply was sent, as the bridge reports it. Shown with landed words. */
  sentAt?: string;
}

export interface RelayInboundRequestInput {
  authorizationHeader: string | undefined;
  rawBody: string;
}

export interface RelayOutboxListInput {
  authorizationHeader: string | undefined;
  limitParam?: string | undefined;
}

export interface RelayOutboxAckInput {
  authorizationHeader: string | undefined;
  rawBody: string;
  releaseOutboundKey?: (key: string) => void;
}

export interface RelayInboundResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface RelayInboundHandlerDeps {
  home: string;
  queueRepo: QueueRepository;
  missionControlWriteContract: MissionControlWriteContract;
  missionControlActionLog?: MissionControlActionLog;
  stateFs?: StateFsOps;
  loadEntities?: () =>
    | { ok: true; entities: HumanFragment[] }
    | { ok: false; error: string; noHumans?: true };
}

export interface RelayInboundHandler {
  handle(input: RelayInboundRequestInput): Promise<RelayInboundResponse>;
  /** A text bridge saw a person's join phrase: `{ handle, eventId }`, with the persisted inbound join event's id.
   *  Each event gets its own test and reply code; retries keep them. Older bridges may omit eventId. */
  textRouteJoined?(input: RelayInboundRequestInput): Promise<RelayInboundResponse>;
  listOutbox?(input: RelayOutboxListInput): Promise<RelayInboundResponse>;
  ackOutbox?(input: RelayOutboxAckInput): Promise<RelayInboundResponse>;
}

/**
 * Verify that a TCP socket remoteAddress is a direct local loopback peer.
 * Never trusts HTTP Host or X-Forwarded-* headers.
 * Rejects missing/empty remoteAddress (e.g. in-memory app.request without a socket).
 */
export function isDirectLoopbackPeer(remoteAddress: string | undefined | null): boolean {
  if (typeof remoteAddress !== "string") return false;
  const trimmed = remoteAddress.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "::1") return true;
  const stripped = trimmed.startsWith("::ffff:") ? trimmed.slice("::ffff:".length) : trimmed;
  const ipv4Match = /^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(stripped);
  if (!ipv4Match) return false;
  return [ipv4Match[1], ipv4Match[2], ipv4Match[3]].every((octet) => {
    const num = Number(octet);
    return Number.isInteger(num) && num >= 0 && num <= 255;
  });
}

/**
 * Deterministic SeenStore key for a relay inbound event, scoped globally across
 * the authenticated relay profile's questions so reusing an eventId on a
 * different question is detected as equivocation.
 */
export function computeRelayEventKey(connectorRef: string, eventId: string): string {
  return createHash("sha256")
    .update(JSON.stringify([connectorRef, eventId]))
    .digest("hex");
}

/**
 * Deterministic metadata-only fingerprint of the canonical inbound envelope and
 * resolved responder identity. Never stores plaintext reply text.
 */
export function computeRelayEventFingerprint(input: {
  connectorRef: string;
  eventId: string;
  senderHandle: string;
  actorSession: string;
  replyRef: string;
  qitemId: string;
  episodeKey: string;
  decisionRevision: string;
  mode: "ask" | "park";
  ordering: RelayInboundOrdering;
  text: string;
}): string {
  const textHash = createHash("sha256").update(input.text).digest("hex");
  return createHash("sha256")
    .update(
      JSON.stringify({
        v: 1,
        connectorRef: input.connectorRef,
        eventId: input.eventId,
        senderHandle: input.senderHandle,
        actorSession: input.actorSession,
        replyRef: input.replyRef,
        qitemId: input.qitemId,
        episodeKey: input.episodeKey,
        decisionRevision: input.decisionRevision,
        mode: input.mode,
        ordering: input.ordering,
        textHash,
      }),
    )
    .digest("hex");
}

function extractBearerToken(header: string | undefined): string | null {
  if (typeof header !== "string") return null;
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  if (!match || !match[1]) return null;
  return match[1];
}

function parseAttemptedConnectorRef(status: string | undefined): string | null {
  if (typeof status !== "string" || !status.startsWith("attempted:")) return null;
  const rest = status.slice("attempted:".length);
  const lastColon = rest.lastIndexOf(":");
  if (lastColon <= 0) return null;
  return rest.slice(0, lastColon);
}

function parseInboundEnvelope(
  rawBody: string,
): { ok: true; envelope: RelayInboundEnvelope } | { ok: false; status: number; code: string; message: string } {
  if (Buffer.byteLength(rawBody, "utf8") > RELAY_INBOUND_MAX_BODY_BYTES) {
    return {
      ok: false,
      status: 413,
      code: "payload_too_large",
      message: `relay inbound payload exceeds ${RELAY_INBOUND_MAX_BODY_BYTES} bytes`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      status: 400,
      code: "invalid_json",
      message: "request body must be valid JSON",
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_envelope",
      message: "relay inbound payload must be a JSON object",
    };
  }

  const obj = parsed as Record<string, unknown>;
  const { eventId, sender, replyRef, text, ordering, inReplyTo, sentAt } = obj;
  const replyRefGiven = replyRef !== undefined && replyRef !== null;
  if (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_envelope",
      message: "eventId must be a non-empty identifier (1..256 chars, [A-Za-z0-9._:-])",
    };
  }

  if (!sender || typeof sender !== "object" || Array.isArray(sender)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_envelope",
      message: "sender must be an object with a handle field",
    };
  }
  const senderObj = sender as Record<string, unknown>;
  if (typeof senderObj.handle !== "string" || !HANDLE_PATTERN.test(senderObj.handle)) {
    return {
      ok: false,
      status: 400,
      code: "invalid_envelope",
      message: "sender.handle must be a valid non-empty handle",
    };
  }

  if (replyRefGiven && (typeof replyRef !== "string" || replyRef.length === 0 || replyRef.length > MAX_REPLY_REF_CHARS)) {
    return MISSING_REPLY_REF;
  }

  if (
    typeof text !== "string" ||
    text.includes("\0") ||
    text.length > MAX_REPLY_TEXT_CHARS ||
    text.trim().length === 0
  ) {
    // A missing replyRef is reported first, as it always was.
    if (!replyRefGiven) return MISSING_REPLY_REF;
    return {
      ok: false,
      status: 400,
      code: "invalid_envelope",
      message: "text must be a non-empty string without NUL bytes",
    };
  }

  // The two optional text route fields only help (which text a reply names, when it was sent): one the daemon can't read
  // is left out, and the reply is taken without it, never refused for it.
  const named = typeof inReplyTo === "object" && inReplyTo !== null && !Array.isArray(inReplyTo) ? (inReplyTo as Record<string, unknown>).deliveryId : undefined;
  const normalizedInReplyTo = typeof named === "string" && named.length > 0 && named.length <= 512 ? { deliveryId: named } : undefined;
  const readableSentAt = typeof sentAt === "string" && !Number.isNaN(Date.parse(sentAt)) ? sentAt : undefined;

  let normalizedOrdering: RelayInboundOrdering = "uncertain";
  if (ordering !== undefined) {
    if (ordering !== "after-question" && ordering !== "uncertain") {
      return {
        ok: false,
        status: 400,
        code: "invalid_envelope",
        message: "ordering must be 'after-question' or 'uncertain' when provided",
      };
    }
    normalizedOrdering = ordering;
  }

  return {
    ok: true,
    envelope: {
      eventId,
      sender: { handle: senderObj.handle },
      replyRef: replyRefGiven ? (replyRef as string) : null,
      text: text.trim(),
      ordering: normalizedOrdering,
      ...(normalizedInReplyTo ? { inReplyTo: normalizedInReplyTo } : {}),
      ...(readableSentAt ? { sentAt: readableSentAt } : {}),
    },
  };
}

const MISSING_REPLY_REF = {
  ok: false as const,
  status: 400,
  code: "invalid_envelope",
  message: "replyRef must be a non-empty string",
};

function reconstructPayloadFromReceipt(
  receipt: RelayOwnerNotificationReceipt & { qitemId: string },
  replyRef: string,
  tokenRef: RelayReplyRefToken,
): { ok: true; payload: RelayReplyRefPayload; receiptKind: string | null } | { ok: false } {
  const episodeKey = receipt.episodeKey ?? receipt.notificationKey;
  const decisionRevision = receipt.revision;
  const decisionId = receipt.deliveryId;
  const connectorRef = receipt.connectorRef;
  if (
    typeof receipt.qitemId !== "string" ||
    receipt.qitemId.length === 0 ||
    typeof episodeKey !== "string" ||
    episodeKey.length === 0 ||
    typeof decisionRevision !== "string" ||
    decisionRevision.length === 0 ||
    typeof decisionId !== "string" ||
    decisionId.length === 0 ||
    typeof connectorRef !== "string" ||
    connectorRef.length === 0
  ) {
    return { ok: false };
  }
  const candidate: RelayReplyRefPayload = {
    v: RELAY_PROTOCOL_VERSION,
    qitemId: receipt.qitemId,
    episodeKey,
    decisionRevision,
    decisionId,
    connectorRef,
    mode: tokenRef.mode,
    ...(tokenRef.digest === true ? { digest: true } : {}),
  };
  if (encodeRelayReplyRef(candidate) !== replyRef) {
    return { ok: false };
  }
  return { ok: true, payload: candidate, receiptKind: receipt.kind ?? null };
}

function resolveOfferedReplyRefContext(
  home: string,
  queueRepo: QueueRepository,
  replyRef: string,
  tokenRef: RelayReplyRefToken,
  authenticatedConnectorRef: string,
):
  | { ok: true; ref: RelayReplyRefPayload; receiptKind: string | null }
  | { ok: false; status: 403 | 409 | 503; code: string; message: string } {
  let resolvedRef: RelayReplyRefPayload | null = null;
  let receiptKind: string | null = null;

  // 1. Check durable accepted receipts FIRST (active queue_transitions + queue_transitions_archive)
  let receipt: (RelayOwnerNotificationReceipt & { qitemId: string }) | null = null;
  try {
    if (typeof queueRepo.findRelayOwnerNotificationReceiptByReplyRef === "function") {
      receipt = queueRepo.findRelayOwnerNotificationReceiptByReplyRef(replyRef);
    }
  } catch {
    return {
      ok: false,
      status: 503,
      code: "queue_store_unavailable",
      message: "Relay inbound receipt lookup failed because queue transition store is unavailable",
    };
  }

  if (receipt) {
    const reconstructed = reconstructPayloadFromReceipt(receipt, replyRef, tokenRef);
    if (reconstructed.ok) {
      resolvedRef = reconstructed.payload;
      receiptKind = reconstructed.receiptKind;
    } else if (receipt.kind === "human-update") {
      return {
        ok: false,
        status: 409,
        code: "reply_not_allowed_for_update",
        message: `qitem ${receipt.qitemId} is an informational update and cannot be answered`,
      };
    }
  }

  // 2. Fallback to pending DispatchBuffer ONLY when no durable accepted receipt matched
  if (!resolvedRef) {
    try {
      const pending = findPendingRelayReplyRef(home, replyRef);
      if (
        pending.found &&
        pending.qitemId &&
        pending.episodeKey &&
        pending.decisionRevision &&
        pending.decisionId &&
        pending.connectorRef &&
        pending.mode
      ) {
        const candidate: RelayReplyRefPayload = {
          v: RELAY_PROTOCOL_VERSION,
          qitemId: pending.qitemId,
          episodeKey: pending.episodeKey,
          decisionRevision: pending.decisionRevision,
          decisionId: pending.decisionId,
          connectorRef: pending.connectorRef,
          mode: pending.mode,
          ...(pending.digest === true ? { digest: true } : {}),
        };
        if (encodeRelayReplyRef(candidate) === replyRef) {
          resolvedRef = candidate;
        }
      }
    } catch {
      return {
        ok: false,
        status: 503,
        code: "dispatch_buffer_unavailable",
        message:
          "Relay outbound dispatch buffer is unreadable; refusing to reject or reserve un-receipted replyRef",
      };
    }
  }

  if (!resolvedRef) {
    return {
      ok: false,
      status: 409,
      code: "unrecognized_reply_ref",
      message: "replyRef does not match any active or accepted outbound relay decision",
    };
  }

  if (resolvedRef.connectorRef !== authenticatedConnectorRef) {
    return {
      ok: false,
      status: 403,
      code: "connector_ref_mismatch",
      message: "replyRef connectorRef does not match the authenticated relay profile",
    };
  }

  return { ok: true, ref: resolvedRef, receiptKind };
}

function verifyOfferedReplyTarget(
  queueRepo: QueueRepository,
  resolvedRef: RelayReplyRefPayload,
  receiptKind: string | null,
): { ok: true } | { ok: false; status: 404 | 409 | 503; code: string; message: string } {
  if (receiptKind === "human-update") {
    return {
      ok: false,
      status: 409,
      code: "reply_not_allowed_for_update",
      message: `qitem ${resolvedRef.qitemId} is an informational update and cannot be answered`,
    };
  }

  let item: ReturnType<QueueRepository["getById"]>;
  let transitions: ReturnType<QueueRepository["listTransitions"]>;
  try {
    item = queueRepo.getById(resolvedRef.qitemId);
    transitions = item ? queueRepo.listTransitions(resolvedRef.qitemId) : [];
  } catch {
    return {
      ok: false,
      status: 503,
      code: "queue_store_unavailable",
      message: "Relay inbound target verification failed because queue store is unavailable",
    };
  }

  if (!item) {
    return {
      ok: false,
      status: 404,
      code: "qitem_not_found",
      message: `qitem ${resolvedRef.qitemId} not found`,
    };
  }

  if (item.humanIntent === "update") {
    return {
      ok: false,
      status: 409,
      code: "reply_not_allowed_for_update",
      message: `qitem ${resolvedRef.qitemId} is an informational update and cannot be answered`,
    };
  }

  const episodeIdPart = Number(resolvedRef.episodeKey.slice(`${resolvedRef.qitemId}:`.length));
  const episodeTransition = transitions.find((t) => t.transitionId === episodeIdPart);
  if (episodeTransition?.ownerNotificationKind === "human-update") {
    return {
      ok: false,
      status: 409,
      code: "reply_not_allowed_for_update",
      message: `episode ${resolvedRef.episodeKey} is an informational update and cannot be answered`,
    };
  }

  return { ok: true };
}

function formatDecisionText(text: string, ordering: RelayInboundOrdering): string {
  if (ordering === "after-question") return text;
  return `${text} [relay ordering=uncertain: timing relative to question was not verified by relay]`;
}

/**
 * Wrap StateFsOps so SeenStore.statuses() fails closed (503) when history is
 * unreadable or contains unparseable/unkeyable lines, while scoping keyed
 * suspect records (missing/invalid status or conflicting fingerprints) to only
 * their own eventKey so unrelated keys remain available and unvouched history
 * never counts as unseen. Diagnostic fields such as `ts` or extra metadata are
 * ignored when `id` and `status` vouch for the event.
 */
function strictRelayStateFs(base: StateFsOps = nodeStateFs): StateFsOps {
  return {
    ...base,
    readFileSync(p: string): string {
      const raw = base.readFileSync(p);
      const suspectIds = new Set<string>();
      const seenFingerprints = new Map<string, string>();
      const normalizedLines: string[] = [];

      for (const line of raw.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          throw new Error("corrupt relay inbound seen-store JSONL line");
        }
        if (
          !parsed ||
          typeof parsed !== "object" ||
          Array.isArray(parsed) ||
          typeof (parsed as { id?: unknown }).id !== "string" ||
          !(parsed as { id: string }).id.trim()
        ) {
          throw new Error("unkeyable relay inbound seen-store record");
        }
        const rec = parsed as { id: string; status?: unknown };
        const id = rec.id;
        const statusStr = typeof rec.status === "string" ? rec.status : "";
        const match = VALID_SEEN_STATUS_PATTERN.exec(statusStr);
        const priorFp = seenFingerprints.get(id);
        if (
          !match ||
          suspectIds.has(id) ||
          (priorFp !== undefined && priorFp !== match[2])
        ) {
          suspectIds.add(id);
          normalizedLines.push(JSON.stringify({ id, status: SUSPECT_SEEN_STATUS }));
        } else {
          seenFingerprints.set(id, match[2]!);
          normalizedLines.push(trimmed);
        }
      }
      return normalizedLines.join("\n");
    },
  };
}

export function createRelayInboundHandler(deps: RelayInboundHandlerDeps): RelayInboundHandler {
  const rawStateFs = deps.stateFs ?? nodeStateFs;
  const { attemptedPath, deliveredPath } = relayStatePaths(deps.home);
  const seenPath = join(deps.home, "state", RELAY_INBOUND_SEEN_FILE);
  const seenStore = new SeenStore(seenPath, strictRelayStateFs(rawStateFs));
  const attemptedStore = new SeenStore(attemptedPath, rawStateFs);
  const deliveredStore = new SeenStore(deliveredPath, rawStateFs);
  const outboundSeenStore = new SeenStore(join(deps.home, "state", "slack-outbound-seen.jsonl"), rawStateFs);
  const inFlightByKey = new Map<string, Promise<unknown>>();

  const loadEntities =
    deps.loadEntities ??
    (() => loadHumanRegistry(deps.home, { readOnly: true }));

  const errResponse = (
    status: number,
    error: string,
    message: string,
    extra?: Record<string, unknown>,
  ): RelayInboundResponse => ({
    status,
    body: { error, ...extra, message },
  });

  const authenticateRequest = (
    authorizationHeader: string | undefined,
    surfaceLabel: string,
  ):
    | { ok: true; connectorRef: string; entities: HumanFragment[] }
    | { ok: false; response: RelayInboundResponse } => {
    const bearerToken = extractBearerToken(authorizationHeader);
    if (!bearerToken) {
      return {
        ok: false,
        response: errResponse(401, "unauthorized", `Missing or malformed Authorization: Bearer token for ${surfaceLabel}`),
      };
    }

    let entities: HumanFragment[] | null;
    try {
      entities = registeredPeople(loadEntities());
    } catch {
      entities = null;
    }
    if (entities === null) {
      return {
        ok: false,
        response: errResponse(
          503,
          "human_registry_unavailable",
          `${surfaceLabel.charAt(0).toUpperCase()}${surfaceLabel.slice(1)} authentication is unavailable because human registry cannot be read`,
        ),
      };
    }

    const profiles = loadRelayProfiles(deps.home, { entities });
    const auth = authenticateRelayInboundToken(profiles, bearerToken);
    if (!auth.ok) {
      return {
        ok: false,
        response: errResponse(401, "unauthorized", "Invalid or unready relay inbound bearer token", {
          reason: auth.reason,
        }),
      };
    }

    return {
      ok: true,
      connectorRef: auth.profile.connectorRef,
      entities,
    };
  };

  const runSerialized = async <T,>(
    eventKey: string,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const prior = inFlightByKey.get(eventKey) ?? Promise.resolve();
    const next = prior.then(
      () => fn(),
      () => fn(),
    );
    inFlightByKey.set(eventKey, next);
    try {
      return await next;
    } finally {
      if (inFlightByKey.get(eventKey) === next) {
        inFlightByKey.delete(eventKey);
      }
    }
  };

  /** Land a text route event's words as a row that answers nothing (text-route-inbound.ts), once per event: a replay
   *  finds the same row, and the same eventId with other words is a conflict, as for any relay event. Runs inside the
   *  event's serialization. */
  const landTextEvent = async (
    eventKey: string,
    connectorRef: string,
    envelope: RelayInboundEnvelope,
    sender: { entityId: string; address: string },
    detail: { why: string; stale?: { qitemId: string; code: string }; candidates?: TextReplyCandidate[] },
    entities: readonly HumanFragment[],
    /** An exact reply's event fingerprint, once known: the event may already be reserved under it (`received:`), and
     *  one event id carrying two fingerprints reads back as a suspect record. Otherwise the words' own hash. */
    fingerprint?: string,
  ): Promise<RelayInboundResponse> => {
    const landedTag = `landed:${fingerprint ?? createHash("sha256").update(envelope.text).digest("hex")}`;
    let existing: string | undefined;
    try {
      existing = seenStore.statuses().get(eventKey);
    } catch {
      return { status: 503, body: { error: "seen_store_unavailable", seenPath, message: `Relay inbound seen-store is unreadable (${seenPath}); refusing to process or acknowledge` } };
    }
    if (existing !== undefined && existing.startsWith("landed:") && existing !== landedTag) {
      return { status: 409, body: { error: "event_conflict", message: "eventId was already used with a different text" } };
    }
    // This event already answered its question. A replay of that same exact reply, whose question has since moved on, is
    // the same event: deduplicated, never words to land again. Other words under that id are a conflict.
    if (existing !== undefined && existing.startsWith("processed:")) {
      return detail.stale
        ? { status: 200, body: { ok: true, deduplicated: true } }
        : { status: 409, body: { error: "event_conflict", message: "eventId was already used for a different reply" } };
    }
    // Words this event already landed: a replay gets their row back as it was made, and nothing is worked out again. Where
    // uncorrelated words go depends on the open asks, so an ask answered since (or the row handed on) would move it; the
    // create would then refuse the row's id, and the bridge would send the event again at every poll. The same holds
    // for the retry the 503 below asks for when the seen mark failed after the row was made.
    let landed: { qitemId: string; destination: string; deduplicated: boolean };
    try {
      const stored = deps.queueRepo.getById(textInboundQitemId(connectorRef, envelope.eventId));
      landed = stored ? { qitemId: stored.qitemId, destination: stored.destinationSession, deduplicated: true } : {
        ...await landTextWords({ repo: deps.queueRepo, home: deps.home, connectorRef, eventId: envelope.eventId,
          entityId: sender.entityId, actorSession: sender.address, entities, senderHandle: envelope.sender.handle, text: envelope.text,
          sentAt: envelope.sentAt ?? null, receivedAt: new Date().toISOString(), why: detail.why,
          ...(detail.stale ? { stale: detail.stale } : {}), ...(detail.candidates ? { candidates: detail.candidates } : {}) }),
        deduplicated: false };
    } catch (error) {
      return { status: 500, body: { error: "internal_error", message: `The text's words could not be landed: ${error instanceof Error ? error.message : String(error)}` } };
    }
    try {
      if (existing !== landedTag) seenStore.mark(eventKey, landedTag);
    } catch {
      return { status: 503, body: { error: "seen_store_unavailable", seenPath, message: `Words landed as ${landed.qitemId}, but the seen-store mark failed (${seenPath}); retry safely with the same eventId` } };
    }
    return { status: 200, body: { ok: true, landed: detail.stale ? "stale" : "uncorrelated", deduplicated: landed.deduplicated, qitemId: landed.qitemId, destination: landed.destination } };
  };

  return {
    async handle(input: RelayInboundRequestInput): Promise<RelayInboundResponse> {
      // 1. Require explicit Bearer token; missing/unready never bypasses authentication
      const auth = authenticateRequest(input.authorizationHeader, "relay inbound");
      if (!auth.ok) return auth.response;
      const { connectorRef: authenticatedConnectorRef, entities } = auth;

      // 2. Parse and validate closed JSON envelope
      const parsedEnv = parseInboundEnvelope(input.rawBody);
      if (!parsedEnv.ok) {
        return {
          status: parsedEnv.status,
          body: {
            error: parsedEnv.code,
            message: parsedEnv.message,
          },
        };
      }
      let envelope = parsedEnv.envelope;

      // 2b. A reply from someone's urgent text route carries no replyRef: correlate it by its leading code (or the text
      // it names), or land its words as a row that answers nothing (text-route-inbound.ts). A connector is a text route's
      // while a route names it or once its texts carried codes, so a removed route, or a route file that stopped reading,
      // still takes the replies to texts already sent. Elsewhere a replyRef is required, as it always was.
      let textCtx: { entityId: string; actorSession: string; code: string; qitemId: string; text: string } | null = null;
      if (envelope.replyRef === null) {
        if (!connectorHasTextRoute(deps.home, authenticatedConnectorRef, deps.queueRepo.db)) {
          return { status: MISSING_REPLY_REF.status, body: { error: MISSING_REPLY_REF.code, message: MISSING_REPLY_REF.message } };
        }
        const textSender = resolveRelayHandle(authenticatedConnectorRef, envelope.sender.handle, entities);
        if (textSender.kind !== "registered") {
          return { status: 403, body: { error: "sender_not_bound", message: textRouteSenderNotBound(authenticatedConnectorRef, envelope.sender.handle) } };
        }
        const textEnvelope = envelope;
        const textEventKey = computeRelayEventKey(authenticatedConnectorRef, textEnvelope.eventId);
        type TextBranch = { response: RelayInboundResponse } | { correlation: Extract<TextReplyCorrelation, { kind: "exact" }> };
        const correlated = await runSerialized<TextBranch>(textEventKey, async () => {
          const correlation = correlateTextReply({ db: deps.queueRepo.db, repo: deps.queueRepo, entityId: textSender.entityId,
            connectorRef: authenticatedConnectorRef, text: textEnvelope.text, inReplyTo: textEnvelope.inReplyTo ?? null, entities });
          if (correlation.kind === "verified") {
            if (correlation.words === null) return { response: { status: 200, body: { ok: true, verified: true } } as RelayInboundResponse };
            // It verified the route and said more: those words land too, as words that answer nothing.
            const landed = await landTextEvent(textEventKey, authenticatedConnectorRef, textEnvelope, textSender,
              { why: correlation.why, candidates: correlation.candidates }, entities);
            return { response: landed.status === 200 ? { status: 200, body: { ...landed.body, verified: true } } : landed };
          }
          if (correlation.kind === "exact") return { correlation };
          return { response: await landTextEvent(textEventKey, authenticatedConnectorRef, textEnvelope, textSender, correlation.kind === "stale-exact"
            ? { why: correlation.why, stale: { qitemId: correlation.record.qitemId ?? "", code: correlation.record.code } }
            : { why: correlation.why, candidates: correlation.candidates }, entities) };
        });
        if ("response" in correlated) return correlated.response;
        const exact = correlated.correlation;
        // A code can only be typed after its text arrived: the reply is ordered after the question. The answer on record
        // is the person's words without the code they led with.
        envelope = { ...envelope, text: stripLeadingReplyCode(envelope.text, exact.record.code), replyRef: exact.replyRef, ordering: "after-question" };
        textCtx = { entityId: textSender.entityId, actorSession: textSender.address, code: exact.record.code, qitemId: exact.record.qitemId ?? "", text: textEnvelope.text };
      }
      const offeredReplyRef = envelope.replyRef;
      if (offeredReplyRef === null) return { status: MISSING_REPLY_REF.status, body: { error: MISSING_REPLY_REF.code, message: MISSING_REPLY_REF.message } };
      // A text reply whose question moved on after its code went out: its words land on the asking seat (never a 409
      // that keeps nothing).
      const landStaleText = async (why: string, fingerprint?: string): Promise<RelayInboundResponse> =>
        landTextEvent(computeRelayEventKey(authenticatedConnectorRef, envelope.eventId), authenticatedConnectorRef,
          { ...envelope, text: textCtx!.text }, { entityId: textCtx!.entityId, address: textCtx!.actorSession },
          { why, stale: { qitemId: textCtx!.qitemId, code: textCtx!.code } }, entities, fingerprint);

      // 3. Decode replyRef token and enforce profile match + sender handle resolution
      const decodedRef = decodeRelayReplyRef(offeredReplyRef);
      if (!decodedRef.ok) {
        return {
          status: 400,
          body: {
            error: "invalid_reply_ref",
            message: decodedRef.error,
          },
        };
      }
      const tokenRef = decodedRef.ref;

      if (tokenRef.connectorHash !== hashRelayConnectorRef(authenticatedConnectorRef)) {
        return {
          status: 403,
          body: {
            error: "connector_ref_mismatch",
            message: "replyRef connectorRef does not match the authenticated relay profile",
          },
        };
      }

      const senderResolution = resolveRelayHandle(
        authenticatedConnectorRef,
        envelope.sender.handle,
        entities,
      );
      if (senderResolution.kind !== "registered") {
        return {
          status: 403,
          body: {
            error: "sender_not_bound",
            message: senderResolution.error,
          },
        };
      }

      const actorSession = senderResolution.address;
      const eventKey = computeRelayEventKey(authenticatedConnectorRef, envelope.eventId);

      return runSerialized(eventKey, async () => {
        // 4. Strict SeenStore read path: fail closed (503) if corrupt/unreadable or keyed suspect
        let statuses: Map<string, string>;
        try {
          statuses = seenStore.statuses();
        } catch {
          return {
            status: 503,
            body: {
              error: "seen_store_unavailable",
              seenPath,
              message: `Relay inbound seen-store is unreadable (${seenPath}); refusing to process or acknowledge`,
            },
          };
        }

        const existingStatus = statuses.get(eventKey);
        let existingFp: string | undefined;
        if (existingStatus !== undefined) {
          const match = VALID_SEEN_STATUS_PATTERN.exec(existingStatus);
          if (!match) {
            return {
              status: 503,
              body: {
                error: "seen_store_unavailable",
                seenPath,
                message: `Relay inbound seen-store record for this eventId is corrupt or unvouched (${seenPath}); refusing to process or acknowledge`,
              },
            };
          }
          existingFp = match[2];
        }

        // 5. Resolve offered replyRef context (durable accepted receipt first, then pending DispatchBuffer)
        const resolved = resolveOfferedReplyRefContext(
          deps.home,
          deps.queueRepo,
          offeredReplyRef,
          tokenRef,
          authenticatedConnectorRef,
        );
        if (!resolved.ok) {
          // A 503 is a store that couldn't be read just now, not a question that moved on: it passes through, so the bridge
          // sends the reply again and it answers then. Only a refusal (403, 409) lands the words as stale.
          if (textCtx && resolved.status !== 503) return landStaleText(`its question is no longer the one ${textCtx.code} was sent for (${resolved.code})`);
          return {
            status: resolved.status,
            body: {
              error: resolved.code,
              message: resolved.message,
            },
          };
        }

        const ref = resolved.ref;
        const fingerprint = computeRelayEventFingerprint({
          connectorRef: authenticatedConnectorRef,
          eventId: envelope.eventId,
          senderHandle: envelope.sender.handle,
          actorSession,
          replyRef: offeredReplyRef,
          qitemId: ref.qitemId,
          episodeKey: ref.episodeKey,
          decisionRevision: ref.decisionRevision,
          mode: ref.mode,
          ordering: envelope.ordering,
          text: envelope.text,
        });

        const receivedTag = `received:${fingerprint}`;
        const processedTag = `processed:${fingerprint}`;
        const verb = ref.mode === "ask" ? ("answer" as const) : ("resolve" as const);

        // 6. Check existing seen-store status BEFORE reading current queue target so processed replays never depend on current getById/listTransitions
        if (existingStatus !== undefined) {
          if (existingFp !== fingerprint) {
            return {
              status: 409,
              body: {
                error: "event_conflict",
                message: "eventId was already used with a different payload, sender, or target",
              },
            };
          }
          if (existingStatus === processedTag) {
            return {
              status: 200,
              body: {
                ok: true,
                deduplicated: true,
                qitemId: ref.qitemId,
                verb,
                actorSession,
              },
            };
          }
          // A text reply whose words already landed as stale: the same event again finds the same row.
          if (textCtx && existingStatus === `landed:${fingerprint}`) {
            return landStaleText(`its question had moved on when this reply first arrived`, fingerprint);
          }
        } else {
          // 7. Verify current target & non-update guards only for new actions before first reservation
          const targetVerified = verifyOfferedReplyTarget(
            deps.queueRepo,
            ref,
            resolved.receiptKind,
          );
          if (!targetVerified.ok) {
            if (textCtx && targetVerified.status !== 503) return landStaleText(`its question has moved on since ${textCtx.code} was sent (${targetVerified.code})`, fingerprint);
            return {
              status: targetVerified.status,
              body: {
                error: targetVerified.code,
                message: targetVerified.message,
              },
            };
          }

          try {
            seenStore.mark(eventKey, receivedTag);
          } catch {
            return {
              status: 503,
              body: {
                error: "seen_store_unavailable",
                seenPath,
                message: `Failed to reserve relay inbound event in seen-store (${seenPath})`,
              },
            };
          }
        }

        const operationId = `relay:${eventKey}:${fingerprint}`;
        const decision = formatDecisionText(envelope.text, envelope.ordering);
        const actionInput: MissionControlActionInput = {
          verb,
          qitemId: ref.qitemId,
          actorSession,
          // A text route's reply is recorded as text, so a plain yes on a permission ask goes to an agent to judge.
          identityProvenance: textCtx ? TEXT_PROVENANCE : "transport:v1",
          decision,
          ...(verb === "resolve" && envelope.ordering === "after-question"
            ? { answerText: envelope.text }
            : {}),
          expectedRevision: ref.decisionRevision,
          auditNotes: {
            operationId,
            connectorRef: authenticatedConnectorRef,
            eventId: envelope.eventId,
            senderHandle: envelope.sender.handle,
            episodeKey: ref.episodeKey,
            ordering: envelope.ordering,
          },
        };

        try {
          const result = await deps.missionControlWriteContract.act(actionInput);
          try {
            seenStore.mark(eventKey, processedTag);
          } catch {
            return {
              status: 503,
              body: {
                error: "seen_store_unavailable",
                seenPath,
                message: `Action committed but seen-store processed mark failed (${seenPath}); retry safely with same eventId`,
              },
            };
          }

          return {
            status: 200,
            body: {
              ok: true,
              deduplicated: Boolean(result.reconciled),
              reconciled: Boolean(result.reconciled),
              qitemId: ref.qitemId,
              verb,
              actorSession,
              actionId: result.actionId,
            },
          };
        } catch (err) {
          if (err instanceof MissionControlWriteContractError) {
            // If this event was already reserved as `received:<fingerprint>` and its own
            // committed action changed the item's revision before `processed:<fingerprint>`
            // was marked (e.g. a resolve that committed and was later re-parked), check
            // whether the audit log already holds this exact operationId and reconcile
            // without any new mutation.
            if (
              existingStatus === receivedTag &&
              err.code === "decision_revision_changed" &&
              deps.missionControlActionLog
            ) {
              const priorAudit = deps.missionControlActionLog
                .listForQitem(ref.qitemId, 50)
                .find((entry) => entry.auditNotes?.operationId === operationId);
              if (priorAudit) {
                try {
                  seenStore.mark(eventKey, processedTag);
                } catch {
                  return {
                    status: 503,
                    body: {
                      error: "seen_store_unavailable",
                      seenPath,
                      message: `Action reconciled but seen-store processed mark failed (${seenPath})`,
                    },
                  };
                }
                return {
                  status: 200,
                  body: {
                    ok: true,
                    deduplicated: true,
                    reconciled: true,
                    qitemId: ref.qitemId,
                    verb,
                    actorSession,
                    actionId: priorAudit.actionId,
                  },
                };
              }
            }

            if (textCtx && (err.code === "qitem_not_found" || err.code === "decision_revision_changed" || err.code === "qitem_already_terminal"
              || err.code === "qitem_not_leg1_parked" || err.code === "answer_not_recorded" || err.code === "answer_not_closed")) {
              return landStaleText(`its question changed or was settled before this reply arrived (${err.code})`, fingerprint);
            }
            const status =
              err.code === "qitem_not_found"
                ? 404
                : err.code === "decision_revision_changed" ||
                    err.code === "qitem_already_terminal" ||
                    err.code === "qitem_not_leg1_parked" ||
                    err.code === "answer_not_recorded" ||
                    err.code === "answer_not_closed"
                  ? 409
                  : 400;
            return {
              status,
              body: {
                error: err.code,
                message: err.message,
              },
            };
          }

          return {
            status: 500,
            body: {
              error: "internal_error",
              message: "Relay inbound action failed before completion",
            },
          };
        }
      });
    },

    async textRouteJoined(input: RelayInboundRequestInput): Promise<RelayInboundResponse> {
      const auth = authenticateRequest(input.authorizationHeader, "text route join");
      if (!auth.ok) return auth.response;
      const { connectorRef, entities } = auth;
      let handle: unknown, eventId: unknown;
      try { ({ handle, eventId } = JSON.parse(input.rawBody) as { handle?: unknown; eventId?: unknown }); } catch { handle = undefined; }
      if (typeof handle !== "string" || !handle) return { status: 400, body: { error: "invalid_envelope", message: "body must be { handle: <the alias the bridge mapped the phone to> }" } };
      if (eventId !== undefined && (typeof eventId !== "string" || !EVENT_ID_PATTERN.test(eventId))) {
        return { status: 400, body: { error: "invalid_envelope", message: "eventId must name the persisted join event (1-256 letters, digits, dots, underscores, colons or hyphens)" } };
      }
      const sender = resolveRelayHandle(connectorRef, handle, entities);
      if (sender.kind !== "registered") return { status: 403, body: { error: "sender_not_bound", message: textRouteSenderNotBound(connectorRef, handle) } };
      const routes = readTextRoutesFile(deps.home);
      const route = routes.ok ? routes.file.routes[sender.entityId] : undefined;
      if (!route || route.connectorRef !== connectorRef) {
        return { status: 409, body: { error: "text_route_not_configured", message: `${sender.entityId} has no text route on '${connectorRef}' (rig gateway human set ${sender.entityId} text-route ${connectorRef})` } };
      }
      const store = new TextRouteStore(deps.queueRepo.db);
      const before = store.verification(sender.entityId, connectorRef);
      if (before.verifiedAt) return { status: 200, body: { ok: true, joined: false, alreadyVerified: true, verifiedAt: before.verifiedAt } };
      store.recordJoined(sender.entityId, connectorRef);
      const joined = store.verification(sender.entityId, connectorRef);
      // A freshly consumed phrase is a new enrollment, even if the first test was accepted but never arrived.
      // The bridge's persisted event id keeps retries/restarts on one test; handle-only older bridges keep their old id.
      const testId = typeof eventId === "string" ? `join-${createHash("sha256").update(eventId).digest("hex")}` : joined.joinedAt;
      const deliveryId = `text-verify:${sender.entityId}:${connectorRef}:${testId}`;
      const record = store.allocateReplyCode({ entityId: sender.entityId, connectorRef, deliveryId, purpose: "verify", notificationKey: null, qitemId: null, replyRef: null });
      store.recordTestDelivery(sender.entityId, connectorRef, deliveryId);
      const name = entities.find((entity) => entity.entityId === sender.entityId)?.displayName ?? sender.entityId;
      return { status: 200, body: { ok: true, joined: true, deliveryId, replyCode: record.code,
        text: `OpenRig: texts are on for ${name}. Reply ${record.code} OK to confirm.` } };
    },

    async listOutbox(input: RelayOutboxListInput): Promise<RelayInboundResponse> {
      const auth = authenticateRequest(input.authorizationHeader, "relay outbox");
      if (!auth.ok) return auth.response;
      const { connectorRef: authenticatedConnectorRef } = auth;

      let limit = 50;
      if (input.limitParam !== undefined && input.limitParam !== null && input.limitParam !== "") {
        const rawLimit = String(input.limitParam).trim();
        const parsedLimit = /^\d+$/.test(rawLimit) ? Number(rawLimit) : Number.NaN;
        if (!Number.isInteger(parsedLimit) || parsedLimit < 1 || parsedLimit > 200) {
          return errResponse(400, "invalid_limit", "limit must be an integer between 1 and 200");
        }
        limit = parsedLimit;
      }

      let pending: ReturnType<DispatchBuffer["pendingStrict"]>;
      try {
        pending = new DispatchBuffer(deps.home).pendingStrict();
      } catch {
        return errResponse(503, "dispatch_buffer_unavailable", "Relay outbound dispatch buffer is unreadable");
      }

      let attemptedMap: Map<string, string>;
      let deliveredMap: Map<string, string>;
      try {
        attemptedMap = attemptedStore.statuses();
        deliveredMap = deliveredStore.statuses();
      } catch {
        return errResponse(503, "seen_store_unavailable", "Relay outbound seen store is unreadable");
      }

      const deliveries: RelayOutboundEnvelope[] = [];
      for (const decision of pending) {
        if (deliveries.length >= limit) break;
        const p =
          decision.payload && typeof decision.payload === "object"
            ? (decision.payload as RelayPayloadCarry)
            : null;
        if (!p || p.relayConnectorRef !== authenticatedConnectorRef) continue;
        if (!attemptedMap.has(decision.decisionId)) continue;
        if (!p.relayEnvelope) {
          return errResponse(
            503,
            "dispatch_buffer_unavailable",
            `Pending relay decision ${decision.decisionId} is missing frozen relayEnvelope`,
          );
        }
        const valid = validateRelayOutboundEnvelope(p.relayEnvelope);
        if (!valid.ok) {
          return errResponse(
            503,
            "dispatch_buffer_unavailable",
            `Pending relay envelope for ${decision.decisionId} is invalid: ${valid.error}`,
          );
        }
        if (p.textRoute) {
          const reportUnknown = (detail: string) => console.warn(`${decision.decisionId}: text-route-unknown: ${detail}; sending the text as decided`);
          const eligibility = checkCurrentTextEligibility(decision, p, { home: deps.home, queueRepo: deps.queueRepo, kept: true,
            isLocallyAccepted: () => deliveredMap.has(decision.decisionId), reportUnknown });
          if (eligibility.kind === "skip") {
            if (!eligibility.permanent) continue; // A route pause/move stays reversible.
            try {
              recordTextSkip(deps.queueRepo, decision, p, eligibility.reason, true);
              continue; // Settled as skipped, but frozen pending correlation remains available for a late first ack.
            } catch (error) { reportUnknown(`the skipped outcome couldn't be recorded: ${(error as Error).message}`); }
          }
        }
        deliveries.push(valid.envelope);
      }

      return {
        status: 200,
        body: {
          ok: true,
          connectorRef: authenticatedConnectorRef,
          deliveries,
        },
      };
    },

    async ackOutbox(input: RelayOutboxAckInput): Promise<RelayInboundResponse> {
      const auth = authenticateRequest(input.authorizationHeader, "relay outbox ack");
      if (!auth.ok) return auth.response;
      const { connectorRef: authenticatedConnectorRef } = auth;

      let parsedBody: unknown;
      try {
        parsedBody = JSON.parse(input.rawBody);
      } catch {
        return errResponse(400, "invalid_json", "Request body is not valid JSON");
      }

      if (
        !parsedBody ||
        typeof parsedBody !== "object" ||
        Array.isArray(parsedBody) ||
        Object.getPrototypeOf(parsedBody) !== Object.prototype
      ) {
        return errResponse(400, "invalid_envelope", "Outbox ack payload must be a JSON object");
      }

      const bodyObj = parsedBody as Record<string, unknown>;
      const unknownKeys = Object.keys(bodyObj).filter((k) => k !== "deliveryId");
      if (unknownKeys.length > 0) {
        return errResponse(400, "invalid_envelope", `Unknown outbox ack field(s): ${unknownKeys.join(", ")}`);
      }

      const rawDeliveryId = bodyObj.deliveryId;
      // Same rule as validateRelayOutboundEnvelope: every id the outbox can list is acknowledgeable (#2742).
      if (typeof rawDeliveryId !== "string" || rawDeliveryId.trim().length === 0) {
        return errResponse(400, "invalid_envelope", "deliveryId must be a non-empty string");
      }
      const deliveryId = rawDeliveryId;

      return runSerialized(`ack:${deliveryId}`, async () => {
        let pending: ReturnType<DispatchBuffer["pendingStrict"]>;
        try {
          pending = new DispatchBuffer(deps.home).pendingStrict();
        } catch {
          return errResponse(503, "dispatch_buffer_unavailable", "Relay outbound dispatch buffer is unreadable");
        }

        let attemptedMap: Map<string, string>;
        let deliveredMap: Map<string, string>;
        let outboundSeenMap: Map<string, string>;
        try {
          attemptedMap = attemptedStore.statuses();
          deliveredMap = deliveredStore.statuses();
          outboundSeenMap = outboundSeenStore.statuses();
        } catch {
          return errResponse(503, "seen_store_unavailable", "Relay outbound seen store is unreadable");
        }

        const markLocalGuards = (seenKey: string | null): RelayInboundResponse | null => {
          try {
            if (seenKey) {
              if (!outboundSeenMap.has(seenKey)) {
                outboundSeenStore.mark(seenKey, "relay-accepted");
              }
              input.releaseOutboundKey?.(seenKey);
            }
            if (!deliveredMap.has(deliveryId)) {
              deliveredStore.mark(deliveryId, "delivered");
            }
            return null;
          } catch (err) {
            return errResponse(503, "seen_store_unavailable", (err as Error).message || "Relay outbound seen store update failed");
          }
        };

        const decision = pending.find((d) => {
          const p = d.payload && typeof d.payload === "object" ? (d.payload as RelayPayloadCarry) : null;
          return d.decisionId === deliveryId && p?.relayConnectorRef === authenticatedConnectorRef;
        });

        if (decision && attemptedMap.has(decision.decisionId)) {
          const p = decision.payload as RelayPayloadCarry;
          if (!p.relayEnvelope) {
            return errResponse(404, "unknown_delivery", "deliveryId does not match a relay outbound delivery");
          }
          const valid = validateRelayOutboundEnvelope(p.relayEnvelope);
          if (!valid.ok) {
            return errResponse(503, "dispatch_buffer_unavailable", `Pending relay envelope for ${deliveryId} is invalid: ${valid.error}`);
          }

          const expectedReceipts = buildRelayExpectedReceipts(
            decision,
            p,
            authenticatedConnectorRef,
            valid.envelope,
          );

          let allReceiptsPresentBefore = expectedReceipts.length > 0;
          try {
            for (const r of expectedReceipts) {
              if (!deps.queueRepo.hasRelayOwnerNotificationReceipt(r.qitemId, r.notificationKey)) {
                allReceiptsPresentBefore = false;
                break;
              }
            }
          } catch {
            return errResponse(503, "queue_store_unavailable", "Relay outbox ack failed because queue transition store is unavailable");
          }

          const alreadyAccepted = allReceiptsPresentBefore && deliveredMap.has(deliveryId);

          try {
            for (const info of expectedReceipts) {
              deps.queueRepo.recordRelayOwnerNotificationAccepted({
                qitemId: info.qitemId,
                notificationKey: info.notificationKey,
                deliveryId: info.deliveryId,
                connectorRef: info.connectorRef,
                replyRef: info.replyRef,
                replyRefHash: info.refHash,
                revision: info.revision,
                episodeKey: info.episodeKey,
                level: info.level,
                kind: info.kind,
                humanIntent: info.humanIntent,
                closeUpdate: !info.digestId,
                ...(info.digestId ? { digest: info.digestId } : {}),
              });
            }
          } catch (err) {
            return errResponse(503, "receipt_write_failed", (err as Error).message || "Relay acceptance receipt write failed");
          }

          const guardErr = markLocalGuards(p.qitemId && !p.deliveryDigestPost ? (p.notificationKey ?? p.qitemId) : null);
          if (guardErr) return guardErr;

          try {
            new DispatchBuffer(deps.home).ack(deliveryId);
          } catch (err) {
            return errResponse(503, "dispatch_buffer_unavailable", (err as Error).message || "Relay dispatch buffer ack failed");
          }

          return {
            status: 200,
            body: { ok: true, deliveryId, connectorRef: authenticatedConnectorRef, alreadyAccepted },
          };
        }

        // Not in DispatchBuffer for this connector: answer duplicate or unknown acks from the seen stores first
        const attemptedConnector = parseAttemptedConnectorRef(attemptedMap.get(deliveryId));
        if (attemptedConnector !== null && attemptedConnector !== authenticatedConnectorRef) {
          return errResponse(404, "unknown_delivery", "deliveryId is not pending or previously accepted for this relay profile");
        }
        if (attemptedConnector === authenticatedConnectorRef && deliveredMap.has(deliveryId)) {
          return {
            status: 200,
            body: { ok: true, deliveryId, connectorRef: authenticatedConnectorRef, alreadyAccepted: true },
          };
        }
        if (attemptedConnector === null && !deliveredMap.has(deliveryId)) {
          return errResponse(404, "unknown_delivery", "deliveryId is not pending or previously accepted for this relay profile");
        }

        // Fallback when local seen state is partial: check durable accepted receipts (live + archive)
        let receipt: (RelayOwnerNotificationReceipt & { qitemId: string }) | null = null;
        try {
          receipt = deps.queueRepo.findRelayOwnerNotificationReceiptByDeliveryId?.(deliveryId) ?? null;
        } catch {
          return errResponse(503, "queue_store_unavailable", "Relay outbox ack receipt lookup failed because queue transition store is unavailable");
        }

        if (receipt !== null && (!receipt.connectorRef || receipt.connectorRef === authenticatedConnectorRef)) {
          const seenKey = receipt.notificationKey && !receipt.digest ? receipt.notificationKey : null;
          const guardErr = markLocalGuards(seenKey);
          if (guardErr) return guardErr;
          return {
            status: 200,
            body: { ok: true, deliveryId, connectorRef: authenticatedConnectorRef, alreadyAccepted: true },
          };
        }

        return errResponse(404, "unknown_delivery", "deliveryId is not pending or previously accepted for this relay profile");
      });
    },
  };
}
