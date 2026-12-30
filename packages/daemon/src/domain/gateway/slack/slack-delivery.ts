// S10 — the subsystem's Slack DELIVERY path (successor to the retired connector-server's
// slackDeliverFn; the proof-1 semantics carry over unchanged): render the OutboundDecision to a
// hygienic payload (slice-11 item 7 redaction + Block Kit via message.ts) and post it. A 2xx →
// ok (the in-process ack drains the durable buffer); any failure → a bounded failure class (the
// wire retains + replays — fail-visible, never a silent drop).
//
// Changes from the retired path, each contract-driven:
//   - postWebhook → postChatMessage: the R2 thread shape needs thread_ts, which a webhook
//     cannot carry. The webhook retires with the relay.
//   - decisionId idempotent redelivery moved HERE from the connector: an already-delivered
//     decisionId is re-acked WITHOUT re-posting (the delivered-store is the same SeenStore
//     pattern, keyed by decisionId — distinct from the qitemId outbound seen-state).
//   - delivered-ok additionally marks the qitemId seen (slice-11: seen ONLY after success) and
//     releases the driver's in-flight guard.

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { postChatMessage, getUploadURLExternal, uploadBytesExternal, completeUploadExternal, fetchRecentMessageTexts, type FetchImpl } from "./slack-api.js";
import {
  buildOutboundMessage, attributionFromSession, CODE_FENCE_ROOM, openFenceAfter, reconcileToken, redactSecrets, splitForSlack,
  HumanMessageShapeError, SLACK_SECTION_CAP, SLACK_TEXT_CAP, type SlackMediaRef,
} from "./message.js";
import type { SeenStore } from "./state-store.js";
import type { OutboundDecision } from "../protocol.js";
import type { SubsystemDeliverFn, SubsystemDeliveryOutcome } from "../gateway-subsystem.js";
import type { OutboundPostPayload } from "./outbound-driver.js";
import { resolveAllowedAbsoluteFile, FilePathSafetyError, type AllowlistRoot } from "../../files/path-safety.js";
import { isDirectMessageChannel } from "./direct-messages.js";

export interface SubsystemSlackDeliveryOpts {
  botToken: string;
  /** The default channel: every post goes here unless resolveChannel names another. */
  channel: string;
  /** #192: the channel for this payload (the channel map). Absent = `channel` for every post.
   *  Post, reconcile scan and upload all use the one resolved channel. */
  resolveChannel?: (payload: OutboundPostPayload) => string;
  /** #192: decide a post's channel ONCE, at its first attempt, and record it in `attempted`;
   *  every retry or replay of that post reuses it, so the channel/thread pair always names one
   *  conversation and reconciliation scans where the first attempt went. A recorded channel is
   *  honoured whenever present. A post already attempted without a record (its first attempt ran
   *  before any map existed) retries in the default `channel`, where it went. With pinChannel off
   *  (no map) nothing is recorded and the channel is resolved as before. */
  pinChannel?: boolean;
  /** #871: with pinChannel off, where an earlier attempt of this payload that recorded no channel went, when the current
   *  rules can't say (a post they would now send to a person's DM, attempted before direct messages were on). Absent or
   *  undefined: resolve as usual. */
  unrecordedAttemptChannel?: (payload: OutboundPostPayload) => string | undefined;
  sourceLabel: string; // host/box/rig — from config, never hardcoded (item 7)
  /** Human-row previews; absent defaults off. */
  unfurl?: "on" | "off";
  /** This daemon's machine name, read per post, shown after a seat sender (message.ts `machine`). */
  machine?: () => string | null;
  machineFallback?: string;
  bodyExcerpt?: number;
  fetchImpl?: FetchImpl;
  /** The owning gateway run's stop signal. When the wire stops (restart, disable,
   *  shutdown) a rate-limit wait inside postChatMessage rejects instead of sleeping
   *  on: a stale retry must never post after a replay already owns the decision. */
  stopSignal?: AbortSignal;
  /** decisionId-keyed delivered-store (idempotent redelivery: replay re-acks, never re-posts). */
  delivered: SeenStore;
  /** H — decisionId-keyed ATTEMPTED-store, marked BEFORE the HTTP post. A retry of an attempted
   *  decision has an AMBIGUOUS prior outcome (a timeout may have landed), so it RECONCILES by
   *  marker before any resend — never a blind repost. Distinct from `delivered` (proven 2xx). */
  attempted: SeenStore;
  /** Episode-keyed outbound seen-state (marked ONLY after a successful post). */
  outboundSeen: SeenStore;
  /** Release the outbound driver's in-flight guard once an episode is durably seen. */
  release?: (notificationKey: string) => void;
  /** E (thread routing): resolve the thread anchor for this payload; undefined = new root.
   *  Wired by the thread-seat map; absent in the pre-routing composition. `channel` is the
   *  channel this attempt posts to, so a thread is only ever chosen within it. */
  resolveThreadTs?: (payload: OutboundPostPayload, channel: string) => string | undefined;
  /** E: record a NEW root's ts (and the channel it was posted in) so the conversation threads
   *  from here on. */
  onPostedRoot?: (payload: OutboundPostPayload, ts: string, channel: string) => void;
  /** Receipt hook for every successful post, root or threaded. */
  onPosted?: (payload: OutboundPostPayload, messageTs: string, threadTs?: string) => void;
  /** #899 — receipt hook for every message posted (or reconciled) into a thread: a long ask's reply
   *  parts, a later notification in an ask's own thread, an ask posted into another thread. The payload
   *  names the ask and its seat, and `channel` the channel the message was posted to (#192), so a
   *  reaction on that message can reach them. A throw retains the
   *  delivery like any receipt failure; the replay reconciles the message by marker and records it again. */
  onPostedPart?: (payload: OutboundPostPayload, messageTs: string, threadTs: string, channel: string) => void;
  /** #2234: Slack posted a reply to `threadTs` as a new top-level message, so that thread's root is gone. The message is
   *  then recorded as a root through `onPostedRoot`. */
  onThreadMissing?: (payload: OutboundPostPayload, threadTs: string, channel: string) => void;
  /** OPR.0.5.6.14 — the transport-failure receipt hook: a failed post writes
   *  the row's transport-failed ledger transition (class + API error), so a
   *  delivery failure is as legible on the row as a success. `partlyPosted` marks an ask whose
   *  remaining parts can't be posted although part of it may already be in Slack (#897). */
  onTransportFailed?: (payload: OutboundPostPayload, failureClass: string, detail: string, partlyPosted?: boolean) => void;
  /** F (interim loudness rule): return the Slack USER ID to mention for an ESCALATION payload,
   *  undefined for everything else (quiet-threaded). The composition wires the registry lookup
   *  + the escalation predicate; delivery just renders what it is told. */
  resolveMentionUserId?: (payload: OutboundPostPayload) => string | undefined;
  /** G — read a LOCAL file the evidenceRef points at (the founder screenshot class: a seat's
   *  file has no public URL, so it rides the EXTERNAL-UPLOAD flow into the thread). Injectable
   *  for hermetic tests; default reads the filesystem (LOCAL_ATTACHMENT_EXT, at most
   *  LOCAL_ATTACHMENT_MAX_BYTES). Return null = not a local attachment; { skipped } = an
   *  attachment that can't be sent (logged, the text still delivers). */
  readLocalImage?: (refPath: string, scope?: AttachmentScope) => LocalAttachment | null;
  /** The daemon's shared roots (files.allowlist), read when a scoped writer's evidence is attached. Absent: none, so such
   *  evidence isn't attached. */
  filesAllowlist?: () => AllowlistRoot[];
  log?: (msg: string) => void;
}

/** The shared roots a scoped writer's evidence must be read from: the daemon's roots its grant names. */
export interface AttachmentScope { roots: AllowlistRoot[] }

const LOCAL_IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
/** Local evidence types uploaded into the thread, including images, videos and PDFs. */
const LOCAL_ATTACHMENT_EXT = new Set([...LOCAL_IMAGE_EXT, ".mp4", ".webm", ".mov", ".pdf"]);
/** Well under Slack's 1 GB per-file limit, and bounded for a daemon that holds the bytes in memory. */
export const LOCAL_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024;
export type LocalAttachment = { bytes: Uint8Array; filename: string } | { skipped: string };
const TRANSPORT_FAILURE_RECEIPT_PREFIX = "::transport-failure-receipt::";
const INVALID_BLOCKS_CLASS = "slack-invalid-blocks";
/** Slack answered 2xx but its body couldn't be read: the post may be in the channel. */
export const POSSIBLY_POSTED_CLASS = "possibly-posted";
const PAYLOAD_ATTEMPT_PREFIX = "::payload-attempt::";
/** #192: `<decisionId>::channel::<channel>` in the attempted store = the channel this post's first
 *  attempt was decided for (see pinChannel). Keyed like the transport-failure receipt. */
const CHANNEL_DECIDED_PREFIX = "::channel::";

function decidedChannel(attempted: Set<string>, decisionId: string): string | undefined {
  const prefix = `${decisionId}${CHANNEL_DECIDED_PREFIX}`;
  for (const key of attempted.keys()) if (key.startsWith(prefix)) return key.slice(prefix.length) || undefined;
  return undefined;
}

/** The channel this post's first attempt went to, if it has had one: its recorded channel, or, with
 *  a map now configured (pinChannel) but no record, the default channel. A post attempted before the
 *  map existed went where unmapped posts go, so its retries stay there. Without a map, an unrecorded
 *  attempt goes where `unrecordedAttemptChannel` says (#871: before direct messages were on). Undefined =
 *  not attempted yet (or no map): resolve as usual. */
function firstAttemptChannel(opts: SubsystemSlackDeliveryOpts, attempted: Set<string>, decisionId: string, payload?: OutboundPostPayload): string | undefined {
  const decided = decidedChannel(attempted, decisionId);
  if (decided !== undefined || !attempted.has(decisionId)) return decided;
  if (opts.pinChannel) return opts.channel;
  return payload ? opts.unrecordedAttemptChannel?.(payload) : undefined;
}
const TRANSPORT_FAILURE_RECEIPT_REPAIRED = "::repaired";

function transportFailureReceiptKey(decisionId: string, failureClass: string, detail: string, payloadHash?: string): string {
  const encoded = Buffer.from(JSON.stringify(payloadHash ? [failureClass, detail, payloadHash] : [failureClass, detail]), "utf8").toString("base64url");
  return `${decisionId}${TRANSPORT_FAILURE_RECEIPT_PREFIX}${encoded}`;
}

function pendingTransportFailureReceipt(
  attempted: Set<string>,
  decisionId: string,
): { key: string; failureClass: string; detail: string } | { key: string; error: string } | null {
  const prefix = `${decisionId}${TRANSPORT_FAILURE_RECEIPT_PREFIX}`;
  const key = [...attempted.keys()].find((candidate) =>
    candidate.startsWith(prefix)
      && !candidate.endsWith(TRANSPORT_FAILURE_RECEIPT_REPAIRED)
      && !attempted.has(`${candidate}${TRANSPORT_FAILURE_RECEIPT_REPAIRED}`));
  if (!key) return null;
  try {
    const parsed = JSON.parse(Buffer.from(key.slice(prefix.length), "base64url").toString("utf8")) as unknown;
    if (!Array.isArray(parsed) || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") {
      return { key, error: "pending transport-failure receipt is malformed" };
    }
    return { key, failureClass: parsed[0], detail: parsed[1] };
  } catch (e) {
    return { key, error: `pending transport-failure receipt is unreadable: ${(e as Error).message}` };
  }
}

/** Default local-attachment reader: an absolute path with an attachment extension, a regular file
 *  of at most `maxBytes` (LOCAL_ATTACHMENT_MAX_BYTES unless a caller with a smaller cap names one), readable — else null
 *  (not an attachment), or { skipped } when it is an attachment that can't be sent (too large, missing, unreadable), so
 *  the miss is logged rather than silent. A network request's or answer's file reads through this too, with the kinds the
 *  network keeps as its extensions (network-files.ts). */
export function defaultReadLocalImage(refPath: string, scope?: AttachmentScope, maxBytes = LOCAL_ATTACHMENT_MAX_BYTES,
  extensions: ReadonlySet<string> = LOCAL_ATTACHMENT_EXT): LocalAttachment | null {
  if (!path.isAbsolute(refPath)) return null;
  if (!extensions.has(path.extname(refPath).toLowerCase())) return null;
  // A scoped writer's evidence is read only inside the roots its grant names, judged now, at the read: the reference
  // as written must sit under one of them and its real target must stay there (the file reader's own containment).
  // That real file is then opened without following a final link and checked to still be the file at that real path,
  // so a link swapped in after the check isn't followed out of the root.
  let file = refPath;
  if (scope) {
    try {
      file = resolveAllowedAbsoluteFile(scope.roots, refPath);
    } catch (e) {
      if (!(e instanceof FilePathSafetyError)) throw e;
      return { skipped: e.code === "stat_failed" ? "missing or unreadable" : "outside the shared roots its writer may read" };
    }
  }
  // The path is resolved ONCE: open it, then stat and read that same descriptor, so the file checked is the file
  // sent. O_NONBLOCK keeps the open from waiting on a FIFO (refused below as not a regular file), and the read is
  // bounded by the size just checked.
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | (scope ? fs.constants.O_NOFOLLOW : 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { skipped: "not a regular file" };
    if (scope && !stillAt(file, st)) return { skipped: "outside the shared roots its writer may read" };
    if (st.size > maxBytes) {
      return { skipped: `${st.size} bytes is over the ${maxBytes}-byte attachment cap` };
    }
    const bytes = new Uint8Array(st.size);
    let read = 0;
    while (read < bytes.length) {
      const n = fs.readSync(fd, bytes, read, bytes.length - read, read);
      if (n === 0) break;
      read += n;
    }
    return { bytes: read === bytes.length ? bytes : bytes.subarray(0, read), filename: path.basename(refPath) };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    // A final link where the checked real file was: it changed after the check, and isn't followed.
    if (scope && code === "ELOOP") return { skipped: "outside the shared roots its writer may read" };
    return { skipped: `unreadable (${code ?? "error"})` };
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** The roots a scoped writer's evidence is attached from: the daemon's shared roots its grant names, recorded with the
 *  reference. Undefined for a writer with no root grant (and for a decision recorded before roots were). */
function attachmentScope(opts: SubsystemSlackDeliveryOpts, q: OutboundPostPayload): AttachmentScope | undefined {
  const roots = q.evidenceRefRoots;
  return Array.isArray(roots) ? { roots: (opts.filesAllowlist?.() ?? []).filter((root) => roots.includes(root.name)) } : undefined;
}

/** Whether the opened file is still the one at this real path, with no link anywhere on the way to it. */
function stillAt(realPath: string, opened: fs.Stats): boolean {
  try {
    if (fs.realpathSync(realPath) !== realPath) return false;
    const now = fs.statSync(realPath);
    return now.dev === opened.dev && now.ino === opened.ino;
  } catch {
    return false;
  }
}

/** Slack requires publicly hosted URLs for image blocks. An HTTPS evidence ref
 * may need private network access, so render it as a link. Explicit media and
 * local file uploads have their own rendering paths. */
function evidenceAttachment(
  media: unknown,
  evidenceRef: unknown,
): { mediaRefs: SlackMediaRef[] | undefined; evidenceLink: string | undefined } {
  if (Array.isArray(media)) return { mediaRefs: media as SlackMediaRef[], evidenceLink: undefined };
  if (typeof evidenceRef !== "string") return { mediaRefs: undefined, evidenceLink: undefined };
  const ref = evidenceRef.trim();
  if (/^https:\/\/\S+$/.test(ref)) return { mediaRefs: undefined, evidenceLink: ref };
  return { mediaRefs: undefined, evidenceLink: undefined };
}

/** A sleep that rejects the moment the owning gateway run stops: the inline rate-limit
 *  retry inside postChatMessage must never outlive the run that started it, or a restart
 *  would leave both the stale retry and the replay's post in flight for one decision. */
export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new Error("gateway stopped during rate-limit wait")); return; }
    const onAbort = () => { clearTimeout(timer); reject(new Error("gateway stopped during rate-limit wait")); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Build the subsystem DeliverFn. Contract mirrors the retired connector handleDecision. */
function deliverSinglePart(opts: SubsystemSlackDeliveryOpts, markEpisode = true): SubsystemDeliverFn {
  const log = opts.log ?? (() => {});
  return async (decision: OutboundDecision): Promise<SubsystemDeliveryOutcome> => {
    // Idempotent redelivery: an already-delivered decisionId is re-acked without re-posting.
    if (opts.delivered.load().has(decision.decisionId)) {
      log(`delivery: decision ${decision.decisionId} already delivered — re-ack, no re-post`);
      return { ok: true };
    }
    const q = (decision.payload ?? {}) as DeliveryPart;
    // #192: the channel first, from this post's record when it has one, so the thread below is
    // chosen inside the channel the post actually goes to (and went to, on a retry).
    const pinned = firstAttemptChannel(opts, opts.attempted.load(), decision.decisionId, q);
    const channel = pinned ?? opts.resolveChannel?.(q) ?? opts.channel;
    // #871: a post to a person's DM records its channel too, map or not, so its retries and reconcile scans stay in that DM.
    if (!pinned && (opts.pinChannel || isDirectMessageChannel(channel))) {
      try {
        opts.attempted.mark(`${decision.decisionId}${CHANNEL_DECIDED_PREFIX}${channel}`, "channel-decided");
      } catch (e) {
        // #871: a DM post never goes out without its channel record, even one marked as a possible repeat. A retry that found
        // an attempt with no record would take it for a channel post (#192's default channel, or an attempt made before direct
        // messages were on) and could post it there. It stays undelivered with the reason on its row, for the retry of
        // retained posts, which records the channel first.
        const dm = isDirectMessageChannel(channel);
        if (!q.possibleRepeat || dm) {
          log(`channel record FAILED for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — retained, nothing posted`
            + (dm && q.possibleRepeat ? " (a DM post is never sent without its channel record)" : ""));
          if (dm) {
            try { opts.onTransportFailed?.(q, "channel-unrecorded", `the DM post's channel couldn't be recorded: ${(e as Error).message}`); }
            catch (receiptError) { log(`transport-failed receipt write FAILED for ${q.qitemId ?? decision.decisionId}: ${(receiptError as Error).message}`); }
          }
          return { ok: false, class: "channel-unrecorded", detail: (e as Error).message };
        }
        log(`channel record FAILED for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — posting once, marked as a possible repeat`);
      }
    }
    const threadTs = opts.resolveThreadTs?.(q, channel);

    // A failed HTTP outcome whose row-receipt write failed is held in the
    // existing restart-surviving attempted store. Repair that authoritative
    // transition before reconciliation can progress to a later post.
    const attempted = opts.attempted.load();
    const pendingFailure = pendingTransportFailureReceipt(attempted, decision.decisionId);
    if (pendingFailure) {
      if ("error" in pendingFailure) {
        log(`${pendingFailure.error} for ${decision.decisionId} — retained, no resend`);
        return { ok: false, class: "receipt-failed", detail: pendingFailure.error };
      }
      try {
        if (!opts.onTransportFailed && pendingFailure.failureClass !== INVALID_BLOCKS_CLASS) {
          throw new Error("transport-failure receipt hook is unavailable");
        }
        opts.onTransportFailed?.(q, pendingFailure.failureClass, pendingFailure.detail);
        opts.attempted.mark(
          `${pendingFailure.key}${TRANSPORT_FAILURE_RECEIPT_REPAIRED}`,
          "transport-failure-receipt-repaired",
        );
      } catch (e) {
        log(`transport-failed receipt repair FAILED for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — retained, no resend`);
        return { ok: false, class: "receipt-failed", detail: (e as Error).message };
      }
    }

    // Only render before reconciliation when comparing a known rejection. Other
    // attempts still reconcile first, including a landed message that no longer renders (#899).
    // A rejection is recorded against the plain render, so a repeat note can't make a rejected payload look new.
    const renders = new Map<string, ReturnType<typeof buildOutboundMessage>>();
    // Qualify/read once per attempt, lazily at render. The note and upload describe the same snapshot even if a
    // reference changes while Slack is posting; an already-landed decision normally reconciles without a file read.
    let attachmentRead = false;
    let attachment: ReturnType<typeof defaultReadLocalImage> = null;
    const localAttachment = () => {
      if (!attachmentRead) {
        attachmentRead = true;
        attachment = q.evidenceRef && !/^https:\/\//.test(String(q.evidenceRef))
          ? (opts.readLocalImage ?? defaultReadLocalImage)(String(q.evidenceRef), attachmentScope(opts, q)) : null;
      }
      return attachment;
    };
    const render = (possibleRepeat = false, stateUnconfirmed = false, quietUnreadable = false) => {
      const cached = renders.get(`${possibleRepeat}:${stateUnconfirmed}:${quietUnreadable}`);
      if (cached) return cached;
      const { mediaRefs, evidenceLink } = evidenceAttachment(q.media, q.evidenceRef);
      const local = localAttachment();
      const evidenceNotAttached = !!local && "skipped" in local && local.skipped === "outside the shared roots its writer may read";
      const built = buildOutboundMessage(
        {
          qitemId: q.qitemId ?? decision.decisionId,
          ownerNotificationKind: q.ownerNotificationKind,
          summary: q.summary,
          body: q.body,
          humanQuestions: q.humanQuestions,
          sharedChannel: q.sharedChannel,
          destinationSession: q.destinationSession ?? decision.entityBindingRef,
          // #1013 — a gate parked on a human seat renders the question, not the agent packet.
          state: q.state,
          tags: q.tags,
          evidenceRef: q.evidenceRef,
          bodyOpenFence: q.bodyOpenFence,
          closedNotice: q.closedNotice,
          // The short reminder belongs in the earlier question's thread. Where that thread can't be used (the seat's
          // channel changed), the post is a new top-level message and carries the whole question.
          reminder: threadTs !== undefined ? q.reminder : null,
        },
        {
          sourceLabel: opts.sourceLabel,
          bodyExcerpt: opts.bodyExcerpt,
          mediaRefs,
          evidenceLink,
          // A1.2 — attribution rides every post; identity stays the app's own (postChatMessage
          // structurally cannot carry username/icon overrides — the customize-absence rail).
          attribution: attributionFromSession(q.sourceSession),
          machine: opts.machine?.() ?? undefined,
          machineFallback: opts.machineFallback,
          mentionUserId: opts.resolveMentionUserId?.(q),
          // fix-r3 — the reconcile identity, reserved outside the clamp budget (same function
          // the scan above matches: one identity, same bytes, both sides).
          reconcileMarker: reconcileToken(decision.decisionId),
          possibleRepeat,
          stateUnconfirmed,
          quietUnreadable,
          evidenceNotAttached,
        },
      );
      renders.set(`${possibleRepeat}:${stateUnconfirmed}:${quietUnreadable}`, built);
      return built;
    };
    const postInput = (possibleRepeat = false) => {
      const shown = render(possibleRepeat, q.stateUnconfirmed === true, q.quietUnreadable === true);
      const unfurl = opts.unfurl === "on";
      return { channel, text: shown.text, blocks: shown.blocks, thread_ts: threadTs, unfurl_links: unfurl, unfurl_media: unfurl };
    };
    const payloadHash = () => createHash("sha256").update(JSON.stringify({ channel, text: render().text, blocks: render().blocks, thread_ts: threadTs })).digest("hex");
    const failurePrefix = `${decision.decisionId}${TRANSPORT_FAILURE_RECEIPT_PREFIX}`;
    const hasRejection = [...attempted.keys()].some((key) => {
      if (!key.startsWith(failurePrefix) || key.endsWith(TRANSPORT_FAILURE_RECEIPT_REPAIRED)) return false;
      try { return JSON.parse(Buffer.from(key.slice(failurePrefix.length), "base64url").toString("utf8"))[0] === INVALID_BLOCKS_CLASS; }
      catch { return false; }
    });
    const rejectedHash = (hash: string) => attempted.has(transportFailureReceiptKey(decision.decisionId, INVALID_BLOCKS_CLASS, "invalid_blocks", hash));
    const rejected = () => hasRejection && rejectedHash(payloadHash());
    const reject = (): SubsystemDeliveryOutcome => {
      // Keep the receipt after repair, but block only the exact rejected wire payload.
      try { opts.onTransportFailed?.(q, INVALID_BLOCKS_CLASS, "invalid_blocks"); }
      catch (error) { return { ok: false, class: "receipt-failed", detail: (error as Error).message }; }
      return { ok: false, class: INVALID_BLOCKS_CLASS, detail: "invalid_blocks" };
    };
    const attemptPrefix = `${decision.decisionId}${PAYLOAD_ATTEMPT_PREFIX}`;
    if (hasRejection) {
      const lastAttempt = [...attempted.keys()].reverse().find((key) => key.startsWith(attemptPrefix));
      const lastHash = lastAttempt?.slice(attemptPrefix.length).split("::")[0];
      // A newer correction may have landed despite a lost response. An older
      // rejection cannot settle that ambiguity, even if rendering reverts.
      if ((!lastHash || rejectedHash(lastHash)) && rejected()) return reject();
    }

    // H — RECONCILE-BY-MARKER before any RESEND: if this decision was attempted before, the
    // prior outcome is ambiguous (a timeout may have posted). Search where the message would
    // live (the thread, else channel history) for the message's STRUCTURAL identity; FOUND →
    // already delivered, record + ack, never repost. A scan that can't be read, or reads
    // only part of the history, is not proof either way: it warns and posts once
    // (at least once) rather than indefinitely stranding a human notification.
    // fix-r3 (R2 exactly-once): the identity is reconcileToken(decisionId) — a bounded,
    // decision-scoped token the renderer reserves OUTSIDE the clamp budget, so it is
    // GUARANTEED present in the scanned top-level text at any ordinary length, and ordinary
    // prose quoting a qitem id can never reproduce it (it embeds the daemon-minted
    // decisionId in a delimited form). Producer and scanner call the same function: one
    // identity, same bytes, both sides.
    const marker = reconcileToken(decision.decisionId);
    let possibleRepeat = q.possibleRepeat === true;
    if (attempted.has(decision.decisionId)) {
      const scan = await fetchRecentMessageTexts(opts.botToken, channel, threadTs, opts.fetchImpl, undefined, undefined, marker);
      const matched = scan.messages.find((m) => m.text.includes(marker));
      if (matched) {
        log(`reconcile: marker "${marker}" FOUND at ts=${matched.ts || "(missing)"} — prior ambiguous post landed; ack without repost`);
        // S14 repair (R2 HOLD): the matched message's REAL Slack ts is the thread
        // anchor. Mirror the normal-post order exactly — root-open (ThreadSeatMap +
        // rebuild stamp) first, then the same-row receipt, only then durable
        // delivered/seen/release — so a reply to the REAL root routes to the row
        // owner instead of generically. A synthetic ts here was the defect.
        if (matched.ts) {
          // OPR.0.5.6.14 — same retain-and-repair contract as the normal-post
          // receipt: a throwing receipt write retains the decision for the next
          // replay (the marker stays findable; no repost can occur).
          try {
            if (threadTs === undefined) opts.onPostedRoot?.(q, matched.ts, channel);
            else opts.onPostedPart?.(q, matched.ts, threadTs, channel);
            opts.onPosted?.(q, matched.ts, threadTs);
          } catch (e) {
            log(`receipt write FAILED on reconcile for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — retained for the next replay`);
            return { ok: false, class: "receipt-failed", detail: (e as Error).message };
          }
        } else {
          // Degraded, stated: a matched message without ts cannot anchor a thread;
          // keep the ack (never repost) but say loudly that routing stays generic.
          log(`reconcile: matched message carries NO ts — receipt degraded to synthetic; thread routing unavailable for ${q.qitemId ?? decision.decisionId}`);
          opts.onPosted?.(q, "reconciled", threadTs);
        }
        opts.delivered.mark(decision.decisionId, "reconciled-delivered");
        if (markEpisode && q.qitemId) {
          const key = q.notificationKey ?? q.qitemId;
          opts.outboundSeen.mark(key, "posted");
          opts.release?.(key);
        }
        return { ok: true };
      }
      const incomplete = scan.ok ? scan.incomplete : scan.error ?? "reconcile scan failed";
      if (incomplete) {
        log(`reconcile WARNING: incomplete scan for ${decision.decisionId}: ${incomplete} — marker not located; attempting one post`);
        possibleRepeat = true;
      } else {
        log(`reconcile: marker "${marker}" absent — safe to send`);
      }
    }

    if (rejected()) return reject();

    const input = postInput(possibleRepeat);
    // Marked ATTEMPTED durably BEFORE the post: from here any outcome is ambiguous until 2xx.
    try {
      opts.attempted.mark(decision.decisionId, "attempted");
    } catch (e) {
      // Only a post the gateway already marked as a possible repeat goes on without its attempt record.
      if (!q.possibleRepeat) throw e;
      log(`attempt record FAILED for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — posting once, marked as a possible repeat`);
    }
    if (hasRejection) {
      // Unique ids preserve attempt order in the store's Set, including retries
      // of the same correction. Ordinary posts need no extra record.
      opts.attempted.mark(`${attemptPrefix}${payloadHash()}::${randomUUID()}`, "payload-attempted");
    }
    const stopSignal = opts.stopSignal;
    const res = await postChatMessage(
      opts.botToken,
      input,
      opts.fetchImpl,
      undefined,
      stopSignal ? (ms: number) => abortableSleep(ms, stopSignal) : undefined,
    );
    if (!res.ok) {
      const permanent = res.status === 200 && res.error === "invalid_blocks";
      // An unreadable 2xx may have posted: the replay reconciles by marker before any resend, as for a lost response.
      const failureClass = permanent ? INVALID_BLOCKS_CLASS
        : res.responseUnreadable ? POSSIBLY_POSTED_CLASS
        : res.status === 0 ? "transport" : `http-${res.status}`;
      if (permanent) log(`Slack rejected ${q.qitemId ?? decision.decisionId}: invalid_blocks — permanent failure; this payload will not be reposted`);
      // Persist the receipt input before the row write. A throwing row write
      // stays repairable across restart and blocks any later resend until the
      // authoritative transition lands.
      if (opts.onTransportFailed || permanent) {
        const receiptKey = transportFailureReceiptKey(decision.decisionId, failureClass, res.error ?? "", permanent ? payloadHash() : undefined);
        let receiptRetained = false;
        let retentionError: string | undefined;
        try {
          opts.attempted.mark(receiptKey, "transport-failure-receipt-pending");
          receiptRetained = true;
        } catch (e) {
          retentionError = (e as Error).message;
          log(`transport-failed receipt backup FAILED for ${q.qitemId ?? decision.decisionId}: ${retentionError} — authoritative row write still attempted`);
        }
        try {
          opts.onTransportFailed?.(q, failureClass, res.error ?? "");
        } catch (e) {
          const disposition = receiptRetained
            ? "retained for repair before resend"
            : `NOT retained; backup failed first: ${retentionError}`;
          log(`transport-failed receipt write FAILED for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — ${disposition}`);
          return { ok: false, class: "receipt-failed", detail: (e as Error).message };
        }
        if (permanent && !receiptRetained) {
          return { ok: false, class: "receipt-failed", detail: `permanent Slack rejection could not be retained: ${retentionError}` };
        }
        if (receiptRetained) {
          try {
            opts.attempted.mark(
              `${receiptKey}${TRANSPORT_FAILURE_RECEIPT_REPAIRED}`,
              "transport-failure-receipt-repaired",
            );
          } catch (e) {
            log(`transport-failed receipt repair marker FAILED for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — authoritative receipt landed; pending marker retained for idempotent repair`);
            return { ok: false, class: "receipt-failed", detail: (e as Error).message };
          }
        }
      }
      return { ok: false, class: failureClass, detail: res.error };
    }
    // OPR.0.5.6.14 — the 8f291c37 shape dies by RETAIN-AND-REPAIR: a receipt
    // write that throws after a successful post is a clean retained outcome
    // (never an escaped throw); the replay reconciles by marker — the message
    // IS in the channel — and retries the idempotent receipt without reposting.
    // #2234: record where Slack actually put the message, not where it was asked to. Without the posted message in its
    // answer, the requested placement stands.
    const placedThreadTs = res.threadTs === undefined ? threadTs : res.threadTs ?? undefined;
    try {
      if (threadTs !== undefined && placedThreadTs === undefined) opts.onThreadMissing?.(q, threadTs, channel);
      if (placedThreadTs === undefined) opts.onPostedRoot?.(q, res.ts, channel);
      else opts.onPostedPart?.(q, res.ts, placedThreadTs, channel);
      opts.onPosted?.(q, res.ts, placedThreadTs);
    } catch (e) {
      log(`receipt write FAILED after successful post for ${q.qitemId ?? decision.decisionId}: ${(e as Error).message} — retained; replay reconciles by marker and retries the idempotent receipt`);
      return { ok: false, class: "receipt-failed", detail: (e as Error).message };
    }
    // Delivered is complete only after the authoritative row receipt succeeds. A receipt
    // failure retains the decision; replay reconciles by marker and retries the idempotent receipt.
    opts.delivered.mark(decision.decisionId, "delivered");
    if (markEpisode && q.qitemId) {
      const key = q.notificationKey ?? q.qitemId;
      opts.outboundSeen.mark(key, "posted");
      opts.release?.(key);
    }

    // Local attachments use Slack's external upload flow in the conversation thread.
    // HTTPS evidence already appeared as a link in the posted message. Unsupported
    // local files are skipped. A failed upload is logged without reposting the decision.
    // A writer whose roots were recorded with the reference (a scoped grant) has it attached only from inside them.
    const local = localAttachment();
    if (local && "skipped" in local) {
      log(`ATTACHMENT skipped for ${q.qitemId ?? decision.decisionId}: ${path.basename(String(q.evidenceRef))} ${local.skipped} (text delivered; attachment missing)`);
    } else if (local) {
      const intoThread = placedThreadTs ?? res.ts;
      const up = await getUploadURLExternal(opts.botToken, local.filename, local.bytes.length, opts.fetchImpl);
      if (up.ok && up.uploadUrl && up.fileId) {
        const put = await uploadBytesExternal(up.uploadUrl, local.bytes, opts.fetchImpl);
        if (put.ok) {
          const done = await completeUploadExternal(
            opts.botToken,
            // #300: the title is shown in Slack like the text, so it gets the same secret redaction.
            { files: [{ id: up.fileId, title: redactSecrets(q.summary ?? local.filename) }], channelId: channel, threadTs: intoThread },
            opts.fetchImpl,
          );
          if (done.ok) log(`uploaded ${local.filename} into thread ${intoThread ?? "(root)"} for ${q.qitemId ?? decision.decisionId}`);
          else log(`ATTACHMENT upload complete FAILED for ${q.qitemId ?? decision.decisionId}: ${done.error} (text delivered; attachment missing)`);
        } else {
          log(`ATTACHMENT byte upload FAILED for ${q.qitemId ?? decision.decisionId}: ${put.error} (text delivered; attachment missing)`);
        }
      } else {
        log(`ATTACHMENT upload-url FAILED for ${q.qitemId ?? decision.decisionId}: ${up.error} (text delivered; attachment missing)`);
      }
    }

    log(`delivered ${decision.decisionId}${q.qitemId ? ` (qitem ${q.qitemId})` : ""}`);
    return { ok: true };
  };
}

type DeliveryPart = OutboundPostPayload & { media?: SlackMediaRef[]; bodyOpenFence?: string };

/** #897 — the most Slack messages one ask may post: the primary plus its thread replies. */
export const MAX_HUMAN_MESSAGE_PARTS = 20;
const CONTINUES_NOTE = "The rest of this brief follows in this thread.";
const DETAIL_NOTE = "Supplemental detail follows in this thread.";

/** #897 — what an ask's first attempt chose: the mention it rendered and, for a split, the length of
 *  each piece. It is kept with the attempt, so a retry posts the same parts under the same ids even
 *  if the mention has changed since. */
interface DeliveryPlan { mention?: string; body?: number[]; detail?: number[] }

const DELIVERY_PLAN = "::delivery-plan::";

function recordedPlan(attempted: Set<string>, decisionId: string): DeliveryPlan | undefined {
  const prefix = `${decisionId}${DELIVERY_PLAN}`;
  // The newest plan wins: a retry that had to plan again keeps its new plan after the first.
  const key = [...attempted.keys()].filter((candidate) => candidate.startsWith(prefix)).at(-1);
  return key ? JSON.parse(Buffer.from(key.slice(prefix.length), "base64url").toString("utf8")) as DeliveryPlan : undefined;
}

/** Whether an ask's first message can already be in Slack; later parts post only after it lands. It can be if
 *  it was delivered or its receipt was kept, or if it was attempted and a scan finds its marker or reads only
 *  part of the history or can't be read at all. */
async function firstMessageMayHaveLanded(
  opts: SubsystemSlackDeliveryOpts, q: DeliveryPart, decisionId: string, firstId: string,
): Promise<"found" | "maybe" | "absent"> {
  if (opts.delivered.load().has(firstId)) return "found";
  const attempted = opts.attempted.load();
  if ([...attempted.keys()].some((key) => key.startsWith(`${decisionId}::primary-receipt::`))) return "found";
  if (!attempted.has(firstId)) return "absent";
  const marker = reconcileToken(firstId);
  // #192: look where the first message went: its first attempt's channel, with the same precedence
  // a supplemental part uses (recorded, else this ask's channel, else the default), and that
  // channel's thread. With no map this is the default channel, as before.
  const channel = firstAttemptChannel(opts, attempted, firstId, q) ?? opts.resolveChannel?.(q) ?? opts.channel;
  const scan = await fetchRecentMessageTexts(opts.botToken, channel, opts.resolveThreadTs?.(q, channel), opts.fetchImpl, undefined, undefined, marker);
  if (scan.messages.some((m) => m.text.includes(marker))) return "found";
  return !scan.ok || scan.incomplete ? "maybe" : "absent";
}

/** The pieces splitForSlack cut, replayed from their recorded lengths; undefined if they no longer add up. */
function replayPieces(text: string, lengths: number[] | undefined): string[] | undefined {
  const rest = redactSecrets(text).trimEnd();
  if (!lengths || lengths.reduce((sum, n) => sum + n, 0) !== rest.length) return undefined;
  let at = 0;
  return lengths.map((n) => rest.slice(at, (at += n)));
}

function partIdFor(decisionId: string, count: number, index: number): string {
  return count === 1 ? decisionId : `${decisionId}:part:${index + 1}`;
}

/** Render one part exactly as deliverSinglePart will, throwing HumanMessageShapeError if it can't. */
function renderPart(opts: SubsystemSlackDeliveryOpts, q: DeliveryPart, part: DeliveryPart, index: number, partId: string) {
  const partEvidence = evidenceAttachment(part.media, part.evidenceRef);
  return buildOutboundMessage(part, {
    sourceLabel: opts.sourceLabel,
    attribution: attributionFromSession(part.sourceSession),
    machine: opts.machine?.() ?? undefined,
    machineFallback: opts.machineFallback,
    mentionUserId: index === 0 ? opts.resolveMentionUserId?.(q) : undefined,
    reconcileMarker: reconcileToken(partId),
    mediaRefs: partEvidence.mediaRefs,
    evidenceLink: partEvidence.evidenceLink,
  });
}

/** #897 — a brief or supplemental detail too long for one message: the primary keeps the
 *  subject, the start of the brief, any options and the evidence; the rest follows as
 *  numbered replies in its thread, each sized to its own message limits. */
function splitIntoParts(opts: SubsystemSlackDeliveryOpts, q: DeliveryPart, decisionId: string, recorded?: DeliveryPlan): { parts: DeliveryPart[]; plan: DeliveryPlan } {
  const reply = (summary: string): DeliveryPart => ({ ...q, humanDetail: undefined, humanQuestions: undefined, summary, media: [], evidenceRef: null });
  const widest = `${MAX_HUMAN_MESSAGE_PARTS} of ${MAX_HUMAN_MESSAGE_PARTS}`;
  // A part's room is what its subject, options, evidence, sender and marker leave of both limits.
  const roomFor = (part: DeliveryPart, index: number, reserve = 0): number => {
    const frame = renderPart(opts, q, { ...part, body: "" }, index, partIdFor(decisionId, 2, index));
    return Math.min(SLACK_SECTION_CAP, SLACK_TEXT_CAP - frame.text.length - 1) - reserve - CODE_FENCE_ROOM;
  };
  const primary: DeliveryPart = { ...q, humanDetail: undefined };
  // A retry replays its first attempt's cuts, so no piece moves between the parts already posted and the rest.
  const body = replayPieces(q.body ?? "", recorded?.body) ?? splitForSlack(q.body ?? "", (i) => i === 0
    ? roomFor(primary, 0, Math.max(CONTINUES_NOTE.length, DETAIL_NOTE.length) + 2)
    : roomFor(reply(`Continued (${widest})`), i));
  const first = Math.max(body.length, 1);
  const detail = q.humanDetail
    ? replayPieces(q.humanDetail, recorded?.detail) ?? splitForSlack(q.humanDetail, (j) => roomFor(reply(`Supplemental detail (${widest})`), first + j))
    : [];
  // A brief that fits keeps the usual note; only a brief that continues says so.
  const note = body.length > 1 ? CONTINUES_NOTE : DETAIL_NOTE;
  const parts: DeliveryPart[] = [{ ...primary, body: body[0] ? `${body[0]}\n\n${note}` : note }];
  // A piece cut inside a code fence keeps rendering as code in the next part.
  const fences = (pieces: string[]) => { let open = ""; return pieces.map((piece) => { const start = open; open = openFenceAfter(piece, open); return start; }); };
  const bodyFences = fences(body);
  for (let k = 1; k < body.length; k++) parts.push({ ...reply(`Continued (${k + 1} of ${body.length})`), body: body[k], bodyOpenFence: bodyFences[k] });
  // #1013 — a detail piece carries the human's own content, never the agent packet, so the
  // parked-gate state must not ride it (the gate check would eat its body like the packet's).
  const detailFences = fences(detail);
  detail.forEach((piece, j) => parts.push({ ...reply(`Supplemental detail (${j + 1} of ${detail.length})`), body: piece, state: null, bodyOpenFence: detailFences[j] }));
  if (parts.length > MAX_HUMAN_MESSAGE_PARTS) {
    throw new HumanMessageShapeError(`This brief needs ${parts.length} Slack messages (maximum ${MAX_HUMAN_MESSAGE_PARTS}). Shorten it, or put the long part in a file and link it.`);
  }
  return { parts, plan: { body: body.map((piece) => piece.length), detail: detail.map((piece) => piece.length) } };
}

/** One authored primary and, optionally, one coherent supplemental reply; a brief or
 * detail too long for that is posted as more numbered thread replies (#897). The
 * existing attempted/delivered stores and marker reconciler own each stable part.
 * Preflight ALL parts before posting; the episode receipt is written only after
 * every required part. A restart retries missing parts and the final receipt. */
/** Whether an earlier attempt of this exact decision may already be in Slack, answered without posting anything:
 *  `unattempted` (never tried, or nothing of it recorded), or the reconciler's own verdict on its first message. A gate
 *  that would hold, trim or ack a decision asks this first, so a post that landed but lost its response is reconciled
 *  rather than sent again in another form. `found` means the whole post: for a post split into parts, a found first
 *  part with the post not yet recorded complete is `partial` (later parts may still be missing). */
export async function deliveryLanding(opts: SubsystemSlackDeliveryOpts, decision: OutboundDecision):
  Promise<"unattempted" | "found" | "partial" | "maybe" | "absent"> {
  if (opts.delivered.load().has(decision.decisionId)) return "found";
  const attempted = opts.attempted.load();
  const multipart = `${decision.decisionId}:part:1`;
  const firstId = attempted.has(decision.decisionId) ? decision.decisionId : attempted.has(multipart) ? multipart : null;
  if (!firstId) return "unattempted";
  const first = await firstMessageMayHaveLanded(opts, (decision.payload ?? {}) as DeliveryPart, decision.decisionId, firstId);
  return first === "found" && firstId === multipart ? "partial" : first;
}

/** Whether a post split into parts was started (its first part attempted) but isn't recorded complete. No Slack read. */
export function multipartUnfinished(opts: SubsystemSlackDeliveryOpts, decision: OutboundDecision): boolean {
  return !opts.delivered.load().has(decision.decisionId) && opts.attempted.load().has(`${decision.decisionId}:part:1`);
}

/** Whether any attempt of this decision was made (its single message or its first part). No Slack read. */
export function wasAttempted(opts: SubsystemSlackDeliveryOpts, decision: OutboundDecision): boolean {
  const attempted = opts.attempted.load();
  return attempted.has(decision.decisionId) || attempted.has(`${decision.decisionId}:part:1`);
}

export type SubsystemSlackDeliverFn = SubsystemDeliverFn & {
  landing: (decision: OutboundDecision) => ReturnType<typeof deliveryLanding>;
  unfinished: (decision: OutboundDecision) => boolean;
  attempted: (decision: OutboundDecision) => boolean;
};

export function subsystemSlackDeliver(opts: SubsystemSlackDeliveryOpts): SubsystemSlackDeliverFn {
  const fn: SubsystemDeliverFn = async (decision) => {
    if (opts.delivered.load().has(decision.decisionId)) return { ok: true };
    let q = (decision.payload ?? {}) as DeliveryPart;
    // #897 — the first attempt decides the shape from the real render and records it; a retry renders
    // with the recorded mention and cuts, so it can't switch between one message and a split or move a cut.
    let recorded: DeliveryPlan | undefined;
    try { recorded = recordedPlan(opts.attempted.load(), decision.decisionId); }
    catch (error) { return { ok: false, class: "receipt-failed", detail: `delivery plan is unreadable: ${(error as Error).message}` }; }
    // Choose the full question before preflight and splitting, not only at the final post. A multipart retry keeps
    // that form from its recorded cuts, even after its first part established a thread for the remaining parts.
    if (q.reminder) {
      const attempted = opts.attempted.load();
      const channel = firstAttemptChannel(opts, attempted, decision.decisionId, q)
        ?? firstAttemptChannel(opts, attempted, partIdFor(decision.decisionId, 2, 0), q)
        ?? opts.resolveChannel?.(q) ?? opts.channel;
      if (recorded?.body || opts.resolveThreadTs?.(q, channel) === undefined) {
        q = { ...q, reminder: null };
        decision = { ...decision, payload: q };
      }
    }
    let parts: DeliveryPart[] = q.humanDetail
      ? [
          { ...q, humanDetail: undefined, body: `${q.body ?? ""}\n\n${DETAIL_NOTE}` },
          // #1013 — the supplemental part carries the gate's own human detail; the parked-gate
          // state must not ride it, or the gate check would eat this body the way it eats the packet.
          { ...q, humanDetail: undefined, humanQuestions: undefined, summary: `Supplemental detail: ${q.summary ?? ""}`, body: q.humanDetail, media: [], evidenceRef: null, state: null },
        ]
      : [q];
    const authored = parts;
    /** The parts a plan renders to, preflighted; with no plan, decide one from the real render. */
    const choose = (kept?: DeliveryPlan) => {
      // A post marked as made without the person's quiet hours never mentions them, whatever a recovered read or a saved
      // plan would say: it's permission to deliver, not to alert. The plan's cuts and part ids stay as they are.
      const mention = q.quietUnreadable ? undefined : kept ? kept.mention : opts.resolveMentionUserId?.(q);
      const planned: SubsystemSlackDeliveryOpts = { ...opts, resolveMentionUserId: () => mention };
      // A kept plan checks only the parts still to post: delivered parts are acknowledged, never rendered again.
      const delivered = kept ? opts.delivered.load() : new Set<string>();
      const preflight = (candidate: DeliveryPart[]) => {
        for (const [index, part] of candidate.entries()) {
          const id = partIdFor(decision.decisionId, candidate.length, index);
          if (!delivered.has(id)) renderPart(planned, q, part, index, id);
        }
      };
      if (kept?.body) {
        const split = splitIntoParts(planned, q, decision.decisionId, kept).parts;
        preflight(split);
        return { parts: split, planned, plan: kept };
      }
      try {
        preflight(authored);
        return { parts: authored, planned, plan: { mention } };
      } catch (error) {
        if (kept || !(error instanceof HumanMessageShapeError)) throw error;
        // #897 — too long for the authored parts: split, and refuse only if that can't fit.
        const split = splitIntoParts(planned, q, decision.decisionId);
        if (split.parts.length < 2) throw error;
        preflight(split.parts);
        return { parts: split.parts, planned, plan: { mention, ...split.plan } };
      }
    };
    let chosen: ReturnType<typeof choose>;
    let replanned = false;
    let partlyPosted = false;
    try {
      try {
        chosen = choose(recorded);
      } catch (error) {
        if (!recorded || !(error instanceof HumanMessageShapeError)) throw error;
        // A recorded plan that no longer renders (the sender label or the rendering changed between
        // attempts) is planned afresh, as before #897, only if none of it can be in Slack yet: new cuts or
        // ids could otherwise repeat or lose text. If some may be, the rest is refused, loudly, unless the
        // whole ask was one message that is found in Slack, which is simply delivered.
        const firstId = partIdFor(decision.decisionId, recorded.body ? 2 : authored.length, 0);
        const landed = await firstMessageMayHaveLanded(opts, q, decision.decisionId, firstId);
        if (landed !== "absent") partlyPosted = true;
        if (landed === "found" && !recorded.body && authored.length === 1) {
          // #899 — the one message is the whole ask, and it is in Slack: acknowledge it through the
          // reconcile receipt, which finds it by marker before rendering, instead of refusing it.
          const keptMention = recorded.mention;
          return await deliverSinglePart({ ...opts, resolveMentionUserId: () => keptMention })(decision);
        }
        if (partlyPosted) throw error;
        chosen = choose();
        replanned = true;
      }
    } catch (error) {
      const detail = (error as Error).message;
      try { opts.onTransportFailed?.(q, "human-message-unrenderable", detail, partlyPosted); }
      catch (receiptError) { return { ok: false, class: "receipt-failed", detail: (receiptError as Error).message }; }
      return { ok: false, class: "human-message-unrenderable", detail };
    }
    parts = chosen.parts;
    const { planned } = chosen;
    if (!recorded || replanned) {
      try { opts.attempted.mark(`${decision.decisionId}${DELIVERY_PLAN}${Buffer.from(JSON.stringify(chosen.plan)).toString("base64url")}`, "delivery-plan"); }
      catch (error) {
        // A post the gateway already marked as a possible repeat keeps its plan in memory for this one attempt.
        if (!q.possibleRepeat) return { ok: false, class: "receipt-failed", detail: `delivery plan not kept: ${(error as Error).message}` };
        (opts.log ?? (() => {}))(`delivery plan record FAILED for ${q.qitemId ?? decision.decisionId}: ${(error as Error).message} — posting once, marked as a possible repeat`);
      }
    }
    const partId = (index: number) => partIdFor(decision.decisionId, parts.length, index);
    if (parts.length === 1) return deliverSinglePart(planned)(decision);

    const rootPrefix = `${decision.decisionId}::primary-receipt::`;
    const retained = [...opts.attempted.load()].find((key) => key.startsWith(rootPrefix));
    let primary: { messageTs: string; threadTs?: string } | undefined = retained
      ? JSON.parse(Buffer.from(retained.slice(rootPrefix.length), "base64url").toString("utf8"))
      : undefined;
    for (const [index, part] of parts.entries()) {
      if (index > 0 && (!primary || primary.messageTs === "reconciled")) {
        return { ok: false, class: "receipt-failed", detail: "Supplemental delivery requires the actual primary Slack timestamp; retain for reconciliation." };
      }
      const outcome = await deliverSinglePart({
        ...planned,
        onTransportFailed: opts.onTransportFailed
          ? (_part, failureClass, detail) => opts.onTransportFailed!(q, failureClass, detail, index > 0)
          : undefined,
        resolveMentionUserId: index === 0 ? planned.resolveMentionUserId : undefined,
        resolveThreadTs: index === 0 ? opts.resolveThreadTs : () => primary!.threadTs ?? primary!.messageTs,
        // #192: a supplemental part goes where the primary went (its recorded channel), never to a
        // channel re-resolved after a remap; without a record, resolution as before.
        resolveChannel: index === 0
          ? opts.resolveChannel
          : (part) => firstAttemptChannel(opts, opts.attempted.load(), partId(0), part) ?? opts.resolveChannel?.(part) ?? opts.channel,
        // #2234: a later part has the primary's thread, so this fires only when Slack posted it top-level because that root was
        // deleted between parts. It then opens a root of its own for the same conversation, as a single part does.
        onPostedRoot: opts.onPostedRoot,
        onPosted: (_part, messageTs, threadTs) => {
          if (index !== 0) return;
          if (messageTs === "reconciled") throw new Error("Primary reconciliation has no Slack timestamp; multipart delivery remains incomplete.");
          primary = { messageTs, threadTs };
          opts.attempted.mark(rootPrefix + Buffer.from(JSON.stringify(primary)).toString("base64url"), "primary-receipt");
        },
      }, false)({ ...decision, decisionId: partId(index), payload: part });
      if (!outcome.ok) return outcome;
    }
    try {
      if (!primary) throw new Error("Primary receipt unavailable; retain multipart delivery.");
      opts.onPosted?.(q, primary.messageTs, primary.threadTs);
      opts.delivered.mark(decision.decisionId, "all-parts-delivered");
      if (q.qitemId) {
        const key = q.notificationKey ?? q.qitemId;
        opts.outboundSeen.mark(key, "posted");
        opts.release?.(key);
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, class: "receipt-failed", detail: (error as Error).message };
    }
  };
  return Object.assign(fn, {
    landing: (decision: OutboundDecision) => deliveryLanding(opts, decision),
    unfinished: (decision: OutboundDecision) => multipartUnfinished(opts, decision),
    attempted: (decision: OutboundDecision) => wasAttempted(opts, decision),
  });
}
