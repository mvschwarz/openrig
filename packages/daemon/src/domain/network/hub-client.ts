// The connector's view of a remote hub: the queue tools an external grant offers its participant (list its own items,
// claim, show, update, create, and the team it may address), reached over MCP's Streamable HTTP with that participant's
// bearer. Nothing here decides what to do with an item; it only says what the hub answered, and sorts a failure into
// what the caller must do about it.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { HumanQuestion } from "@openrig/work-rules/human-questions";
import { stripVTControlCharacters } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { displayLine } from "../text-cut.js";

export interface HubItem {
  qitemId: string;
  /** The parties' addresses, for display and the text OpenRig writes. */
  sourceSession: string;
  destinationSession: string;
  /** The parties' connections (`con_…`), which never change: what a connector matches its own work by. Null when the hub
   *  didn't send them. */
  sourceConnection?: string | null;
  destinationConnection?: string | null;
  claimedByConnection?: string | null;
  state: string;
  body?: string | null;
  summary?: string | null;
  resolution?: string | null;
  closureReason?: string | null;
  /** Only exposed by the hub when this participant can read the referenced item. */
  blockedOn?: string | null;
  /** A person's request a coding agent carried for them: that agent (its address, and its name when the hub gives one), so the
   *  holder reads "From <person>, through <agent>". Absent on a hub that doesn't say, and on every other request. */
  through?: { session: string; name: string | null; forName?: string | null } | null;
  /** A request from another network (its source an outside:lnk… address): our own label for that contact, as the hub keeps it (null
   *  when we've given none). Never the other side's own name: that never goes inside a sentence this side's agent reads. */
  outsideLabel?: string | null;
  requesterOf?: string | null;
  /** For an item handed on there: the next item, when the hub names one this participant can read on the hub itself. */
  successor?: string | null;
  /** The files the hub keeps with this item's answer, as rig_queue_show lists them (no bytes). Empty when it names none. */
  attachments?: HubAttachment[];
  /** How its holder is doing with a pending request, as the hub's show names it to the asker: woken for it and not taken, or not
   *  heard from since it was sent. Data only, since when; no text. Absent when the hub names none. */
  holderPickup?: HubHolderPickup;
  /** How many files a read of it brings, as a list row says (the hub's `files`): a row with any is read whole for them. */
  fileCount?: number;
  /** A question to a person: each question's chosen option (questionId -> optionId), as the hub recorded the answer. */
  humanAnswers?: Record<string, unknown> | null;
  /** When the hub last changed the item (its answer, for a closed one; its tsUpdated on a list row): an unchanged watched item needn't
   *  be read again soon (report-watch.ts). */
  updatedAt?: string | null;
  /** rig_queue_show's: the person who answered, by the id this machine registered them under (only to the machine that did). */
  answeredByPersonId?: string | null;
  /** rig_queue_show's: who answered, by the name they chose (left out when they chose none). */
  answeredBy?: string | null;
  /** rig_queue_show's and rig_queue_list's, on an open request this participant asked: the latest note a person wrote on it, by the
   *  team's name for them. The hub also hands it to the asker once as a direct message; this is its durable copy. */
  personNote?: HubPersonNote | null;
  /** rig_queue_show's: every note written on the item without a change of state (a person's note is one), oldest first, each by its
   *  transition's id. The hub hands a person's note to the asker once as a message; these are its durable copies, all of them. */
  notes?: HubNote[];
}

export interface HubNote { id: string; at: string; by: string; byConnection: string | null; text: string }

export interface HubPersonNote { by: string; at: string; text: string }
/** A direct message the hub handed over with a tool result (marked shown there as it did): its id, the sender by the team's name,
 *  its text, the request it's about (thread, when it's about one) and when it was sent. */
export interface HubCarriedMessage { id: string; from: string; text: string; thread: string | null; at: string }

/** The direct messages a successful result carries: structuredContent.messages, as { items: [...] } beside a tool's answer, or an
 *  array (rig_message's own read). A malformed entry is left out, never guessed at. */
export function carriedMessagesOf(result: { isError?: boolean; structuredContent?: unknown }): HubCarriedMessage[] {
  if (result.isError) return [];
  const sc = result.structuredContent as { messages?: unknown } | undefined;
  const raw = Array.isArray(sc?.messages) ? sc!.messages : (sc?.messages && typeof sc.messages === "object" ? (sc.messages as { items?: unknown }).items : null);
  if (!Array.isArray(raw)) return [];
  const out: HubCarriedMessage[] = [];
  for (const m of raw as Array<Record<string, unknown>>) {
    if (!m || typeof m.id !== "string" || !m.id || typeof m.text !== "string") continue;
    out.push({ id: m.id, from: typeof m.from === "string" && m.from ? m.from : "someone on the network", text: m.text,
      thread: typeof m.thread === "string" && m.thread ? m.thread : null, at: typeof m.at === "string" ? m.at : "" });
  }
  return out;
}

/** A pending request's holder, as the hub observed it. */
export interface HubHolderPickup { state: "woken-not-taken" | "quiet"; since: string }

const holderPickupOf = (value: unknown): HubHolderPickup | null => {
  const row = (value ?? {}) as Record<string, unknown>;
  return (row.state === "woken-not-taken" || row.state === "quiet") && typeof row.since === "string" && row.since ? { state: row.state, since: row.since } : null;
};

/** A file a hub keeps with an item's answer: its id (the same bytes on the same item are the same file), name, type as
 *  the hub read it from the bytes, size and sha256. */
export interface HubAttachment { id: string; name: string; mimeType: string; size: number; sha256: string;
  /** Which side brought it, as the hub reads the request's hops: its asker's ("request") or its answer's. Absent on a hub that
   *  doesn't say. */
  side?: "request" | "answer" }

/** One file read whole from the hub (rig_queue_show with fileId): its bytes as base64, and the sha256 the hub checked them by. */
export interface HubFile { id: string; name: string; mimeType: string; size: number; sha256: string; data: string }

/** One file a closing update sends with the answer, as base64. The hub types it by its first bytes. */
export interface HubAttachmentInput { name: string; data: string }

/** What a closing update with a file says about it: the files the hub kept, and each it refused, with its code and words.
 *  The close itself lands either way. */
export interface HubCloseResult { attachments: HubAttachment[]; attachmentsRefused: Array<{ name: string; code: string; message: string }> }

/** The attachment records in a hub answer: each with its id and sha256, others left out. */
export function hubAttachments(value: unknown): HubAttachment[] {
  return (Array.isArray(value) ? value : []).flatMap((entry) => {
    const a = (entry ?? {}) as Record<string, unknown>;
    return typeof a.id === "string" && typeof a.sha256 === "string"
      ? [{ id: a.id, name: String(a.name ?? ""), mimeType: String(a.mimeType ?? ""), size: Number(a.size) || 0, sha256: a.sha256,
        ...(a.side === "request" || a.side === "answer" ? { side: a.side } : {}) }] : [];
  });
}

/** The hub's own answer to rig_team, passed through: the seats and members this participant may address, and `you`, the
 *  asking participant's own address, connection and network. */
export type HubTeam = Record<string, unknown>;

/** The asking participant as a hub's rig_team answers it (`you`): its address, connection and network. Null when the
 *  answer doesn't carry all three as text. */
export function teamYou(team: HubTeam): { address: string; connection: string; network: string } | null {
  const you = (team.you ?? null) as { address?: unknown; connection?: unknown; network?: unknown } | null;
  const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
  const address = text(you?.address), connection = text(you?.connection), network = text(you?.network);
  return address && connection && network ? { address, connection, network } : null;
}

/** The members a hub's rig_team answer lists (its seats and hosted members), each by its address and the connection the
 *  hub gives it (null when the answer doesn't). */
export function teamMembers(team: HubTeam): Array<{ address: string; connection: string | null }> {
  const list = (value: unknown) => (Array.isArray(value) ? value : []) as Array<{ session?: unknown; connection?: unknown } | null>;
  return [...list(team.seats), ...list(team.hostedMembers)].flatMap((member) => typeof member?.session === "string" && member.session
    ? [{ address: member.session, connection: typeof member.connection === "string" && member.connection ? member.connection : null }] : []);
}

/** `revoked`: the hub refused the credential (401), so the binding ends. `unavailable`: the hub or its grant authority
 *  couldn't answer, or the connection failed, so try later. `refused`: the hub answered this one call with an error. */
export type HubErrorKind = "revoked" | "unavailable" | "refused";

export class HubError extends Error {
  /** `code`: the hub's own error code, when this client read one: a refused call's (destination_not_found, out_of_scope,
   *  qitem_id_reuse), or `grant_authority_unavailable` (a 503), which means the hub was reached; a network answers it on
   *  purpose while it's still setting up a new connection's participant. */
  /** `detail`: the hub's own answer to a refused call, as it came, for diagnosis. `message` is the explanation to show. */
  /** `answered`: the hub's URL answered, with this HTTP status or with an MCP error, before the failure was sorted. A first
   *  contact reads it to tell an endpoint that answered but isn't a hub from one that couldn't be reached (hubFirstContact). */
  /** `notSent`: the request never reached the hub (its connection was refused, or the hub's name didn't resolve), so the hub can't have
   *  acted on it. */
  constructor(readonly kind: HubErrorKind, message: string, readonly code?: string, readonly detail?: string,
    readonly answered?: { status?: number; mcpError?: boolean }, readonly notSent = false) {
    super(message);
  }
}

/** The fetch failures that happen before a request is sent: nothing reached the hub. A reset or a timeout can come after the hub acted. */
const NOT_SENT_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
function notSentError(error: unknown): boolean {
  for (let e: unknown = error, depth = 0; e && depth < 4; e = (e as { cause?: unknown }).cause, depth++) {
    const code = (e as { code?: unknown }).code;
    if (typeof code === "string" && NOT_SENT_CODES.has(code)) return true;
  }
  return false;
}

/** The hub's 503 body for a grant authority that can't answer (`packages/cli/src/mcp-http.ts`), as the SDK quotes it. */
const GRANT_UNAVAILABLE_BODY = /"error"\s*:\s*"grant_authority_unavailable"/;

/** The two holds a hub knows besides a question: a wait on the holder's own person, and one held on the connected OpenRig. */
export type HubHoldKind = "person" | "held";
/** blockedOn for a hub item held on the connected OpenRig (a local dependency, a timer: anything but its own question or person). */
export const HUB_HELD: HubHoldKind = "held";

export interface HubSession {
  listOwned(state: "pending" | "in-progress" | "blocked", limit: number): Promise<HubItem[]>;
  claim(qitemId: string): Promise<void>;
  show(qitemId: string): Promise<HubItem>;
  /** One file of an item, whole (rig_queue_show with fileId, where the hub offers it): what the hub refuses (a file not on the
   *  item, an erased or damaged one) throws as a refusal. */
  file(qitemId: string, fileId: string): Promise<HubFile>;
  note(qitemId: string, note: string): Promise<void>;
  /** Give a claimed item back: the hub reads it waiting again (pending), with `note` as the reason. The holder's own update
   *  (rig_queue_update state pending), so the requester never reads a take that didn't happen as work in progress. */
  release(qitemId: string, note: string): Promise<void>;
  /** Close the way the queue closes an item: done with a closure reason (no-follow-on, canceled or denied), or failed.
   *  `note` is the close's own transition note, when it has one. `attachments` goes only to a hub whose rig_queue_update
   *  declares it; the answer says what became of each file. */
  close(qitemId: string, input: { state: "done" | "failed"; closureReason: string | null; resolution: string; note?: string;
    attachments?: HubAttachmentInput[] }): Promise<HubCloseResult | void>;
  /** Its source closing its own question to a person as answered elsewhere (the hub's rig_queue_update path for it: done,
   *  superseded, the answer line, and who answered by the team's name): -> whether it was already closed. */
  answeredElsewhere?(qitemId: string, input: { resolution: string; answeredBy?: string | null; note?: string }): Promise<{ already: boolean }>;
  /** The direct messages the hub has handed over with this session's results so far, taken once (each call returns only the new ones).
   *  The hub marks them shown as it hands them over, so whoever reads a result must take them. */
  carried?(): HubCarriedMessage[];
  /** The team this participant may address, and the participant itself (`you`, see teamYou). Asked without a rig, the
   *  hub answers its sole granted one. */
  team(rigId?: string): Promise<HubTeam>;
  /** Create an item for a peer under an id the caller chose. The hub answers a retry of one that landed with the stored
   *  item, and `createWarning` when the retry's body wasn't saved. */
  create(input: { qitemId: string; body: string; summary?: string | null; attachments?: HubAttachmentInput[];
    /** A question to this participant's own person (askPerson): its 1-4 questions with options, and the tags the caller gave it. */
    humanQuestions?: readonly HumanQuestion[]; tags?: readonly string[] } &
    ({ destination: string; requesterOf?: never; askPerson?: never } | { requesterOf: string; destination?: never; askPerson?: never }
      /** A standalone question to this participant's own person: no destination, and the hub routes it to that person. */
      | { askPerson: true; destination?: never; requesterOf?: never })): Promise<HubItem & { createWarning?: string } & Partial<HubCloseResult>>;
  /** Reflect one explicit requester-question dependency; the hub owns its eventual release. */
  block(qitemId: string, blockedOn: string): Promise<void>;
  /** Hold the item for this seat's own person (the hub's blockedOn "person"), with a reason its asker reads, so the asker reads
   *  "Claimed · waiting on <person>", never a bare "Claimed"; or on the connected OpenRig for a reason that stays here ("held", no
   *  note). A hub that doesn't know "held" refuses it (out_of_scope, reading it as an item id, or bad_request). resume takes it back up. */
  hold?(qitemId: string, note: string, blockedOn?: HubHoldKind): Promise<void>;
  resume?(qitemId: string, note: string): Promise<void>;
  /** Whether the hub offers this participant the tool, as its tool list says. A grant offers only the tools its
   *  object/action pairs name; one it doesn't name isn't served at all. */
  offers(tool: string, inputProperty?: string): Promise<boolean>;
  /** The network's guidance for sharing outside it, as its owner wrote it (rig_policy, where the hub offers it): its text
   *  (empty when none is written), who wrote it, when it last changed, and the hub's own note on what it covers. */
  policy?(): Promise<HubPolicy>;
  /** The decisions the network's people made, oldest first, recorded after `since` (rig_decisions, where the hub offers it): each an
   *  openrig.decision/v1 record. */
  decisions?(since?: string): Promise<unknown[]>;
  /** Who has filed a report on this network: the senders of items tagged "report", open or closed, across the team (rig_queue_list,
   *  which any member may read), up to `limit` items, newest first. Each by address and, when the hub gives it, connection. The hub's
   *  rig_report tool writes these (a joined chat's report, from its own address and connection); the hub keeps a closed item's tags 30 days. */
  reports?(limit: number): Promise<Array<{ address: string; connection: string | null }>>;
  end(): Promise<void>;
}

/** A person's decision as the hub keeps it: the decisions skill's record (openrig.decision/v1), with the network it belongs to. */
export interface HubDecision { schema: "openrig.decision/v1"; id: string; title: string; decision: string; at: string; [field: string]: unknown }

// A decision id as Studio's record check reads one (decision-record.mjs ID_RE): decision-<yyyymmdd>-<hhmm>-<slug>.
const DECISION_ID = /^decision-\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** rig_decisions' answer: its list as the hub sent it, so the sync pages on what the hub answered even when it takes none of a page.
 *  An answer without a list can't be read, and throws. Each entry is read with hubDecision. */
export function readHubDecisions(value: unknown): unknown[] {
  const list = (value as { decisions?: unknown } | null)?.decisions;
  if (!Array.isArray(list)) throw new HubError("refused", "The hub's answer to rig_decisions had no list, so it couldn't be read.");
  return list;
}

// Studio's record limits (decision-record.mjs LIMITS), measured as Studio measures them: text after folding its whitespace, the person's
// words after trimming them.
export const DECISION_LIMITS = { title: 120, decision: 600, reason: 600, name: 120, words: 4000 };
const folded = (v: string) => v.replace(/\s+/g, " ").trim();
// Studio's time check: an ISO date and time that Date.parse reads.
const studioIso = (v: unknown) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}T/.test(v) && Number.isFinite(Date.parse(v));

/** One entry of rig_decisions' answer, when it reads as a decision by the same check Studio's record makes (schema, a decision id, a
 *  title, what was decided, when, its kind and who decided, each within Studio's limits, and ISO times), so the decisions skill and Studio
 *  never disagree on one; else null, never guessed at. */
export function hubDecision(d: unknown): HubDecision | null {
  if (!d || typeof d !== "object") return null;
  const r = d as HubDecision & { kind?: unknown; reason?: unknown; words?: unknown; until?: unknown; decidedBy?: { name?: unknown } };
  const str = (v: unknown, max: number) => typeof v === "string" && folded(v) !== "" && folded(v).length <= max;
  const optional = (v: unknown, max: number) => v === undefined || v === null || v === "" || (typeof v === "string" && folded(v).length <= max);
  const ok = r.schema === "openrig.decision/v1" && typeof r.id === "string" && r.id.length <= 120 && DECISION_ID.test(r.id)
    && str(r.title, DECISION_LIMITS.title) && str(r.decision, DECISION_LIMITS.decision) && optional(r.reason, DECISION_LIMITS.reason)
    && studioIso(r.at) && (r.until === undefined || r.until === null || r.until === "" || studioIso(r.until))
    && (r.kind === "standing" || r.kind === "one-time") && str(r.decidedBy?.name, DECISION_LIMITS.name)
    && (r.words === undefined || r.words === null || (typeof r.words === "string" && r.words.trim().length <= DECISION_LIMITS.words));
  return ok ? r : null;
}

/** A network's sharing guidance as the hub's rig_policy answers it. */
export interface HubPolicy { text: string; writtenBy: string | null; updatedAt: string | null; note: string | null }

/** rig_policy's answer as the connector reads it. One without its text as a string isn't an answer that the owner wrote
 *  nothing: it's one that can't be read, and it throws. */
export function readHubPolicy(value: unknown): HubPolicy {
  const answer = (value ?? null) as { text?: unknown; writtenBy?: unknown; updatedAt?: unknown; note?: unknown } | null;
  if (!answer || typeof answer !== "object" || Array.isArray(answer) || typeof answer.text !== "string") {
    throw new HubError("refused", "The hub's answer to rig_policy had no guidance text, so it couldn't be read.");
  }
  const text = (field: unknown) => (typeof field === "string" && field.trim() ? field : null);
  return { text: answer.text, writtenBy: text(answer.writtenBy), updatedAt: text(answer.updatedAt), note: text(answer.note) };
}

/**
 * One bounded first contact with a hub URL as a seat is bound to it (`rig network connect --hub`, so a binding that can't work
 * never reads as connected and then waits silently). "hub": it answered MCP and offers rig_team; "unexpected": it answered, but not as
 * a hub's first contact does (a redirect, a 4xx other than 408 or 429, a 200 that isn't MCP, an MCP error at initialize or tools/list,
 * or no rig_team), which says what came back, not that it isn't a hub; "refused": it refused this token; "unreachable": no answer in
 * time, a server error, or a 408 or 429 (wait and try again). The caller binds in every case and says which. The caller checks the URL first
 * (validHubUrl), so a token is never sent where the binding would refuse it. connectMcpHub sorts every failure into a HubError
 * (hubFailure), which keeps the status or MCP error it answered with; both shapes are read here.
 */
export async function hubFirstContact(connect: HubConnect, hubUrl: string, token: string, timeoutMs = 8_000): Promise<{ result: "hub" | "unexpected" | "refused" | "unreachable"; why: string }> {
  const deadline = AbortSignal.timeout(timeoutMs);
  let hub: HubSession;
  try { hub = await connect(hubUrl, token, deadline); }
  catch (error) { return contactFailure(error, token, hubUrl); }
  try { return (await hub.offers("rig_team")) ? { result: "hub", why: "" } : { result: "unexpected", why: "it doesn't offer rig_team" }; }
  catch (error) { return contactFailure(error, token, hubUrl); }
  finally { await hub.end().catch(() => {}); }
}

/** A JSON string's short escapes, for the characters that have one. */
const JSON_SHORT_ESCAPE: Record<string, string> = { '"': '\\"', "\\": "\\\\", "/": "\\/", "\b": "\\b", "\f": "\\f", "\n": "\\n", "\r": "\\r", "\t": "\\t" };
/** Characters an HTML-safe JSON encoder writes as \uXXXX though they're printable (Go's encoding/json, for one): a hub, or a proxy in front
 *  of one, may answer that way, so the token's JSON spelling includes them. */
const JSON_HTML_ESCAPED = new Set(["<", ">", "&"]);
/** Patterns for the token as sent, as a URL may spell it and as JSON may. Each character: itself, its UTF-8 bytes as percent escapes in
 *  either case of hex ("%2B" or "%2b"; mixed spellings and partly escaped text too), or, in a JSON body, its escape (a quote or a
 *  backslash always, a slash optionally, a control character or one past ASCII as \uXXXX or its short escape, and < > & as \uXXXX). A
 *  token may hold any of them, as a binding admits any token with no whitespace. The token's own letters keep their case.
 *  Two patterns, the URL's spellings and JSON's, so no character has two spellings where one starts the other and the rest of the token
 *  can follow either: a backslash spelled as one backslash or two let repeated backslashes backtrack without bound. Within each pattern every character's spellings differ by their first characters, except a "%" (itself, or "%25"),
 *  which is told apart by the next one; matching does bounded work for any token and text (tested at the most a binding admits).
 *  Total for any string a binding admits: TextEncoder never throws (a lone surrogate encodes as U+FFFD), so the warning never fails. */
function tokenPatterns(token: string): RegExp[] {
  if (!token) return [];
  const bytes = new TextEncoder();
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\\/]/g, "\\$&");
  const hex = (n: number, width: number) => n.toString(16).toUpperCase().padStart(width, "0").replace(/[A-F]/g, (d) => `[${d}${d.toLowerCase()}]`);
  const url: string[] = [], json: string[] = [];
  for (const ch of token) {
    const code = ch.codePointAt(0)!;
    url.push(`(?:${literal(ch)}|${[...bytes.encode(ch)].map((b) => `%${hex(b, 2)}`).join("")})`);
    // JSON writes a quote, a backslash and a control character only escaped; the rest may stay themselves.
    const spellings = ch === '"' || ch === "\\" || code < 0x20 ? [] : [literal(ch)];
    const short = JSON_SHORT_ESCAPE[ch];
    if (short) spellings.push(literal(short));
    if (code < 0x20 || code > 0x7e || JSON_HTML_ESCAPED.has(ch)) spellings.push([...Array(ch.length).keys()].map((i) => `\\\\u${hex(ch.charCodeAt(i), 4)}`).join(""));
    json.push(`(?:${spellings.join("|")})`);
  }
  const out: RegExp[] = [];
  for (const parts of [json, url]) out.push(new RegExp(parts.join(""), "g"));
  return out;
}
/** text with every copy of the token taken out, as sent, as a URL spells it or as JSON does. Run before any shortening, so a cut can't leave part of it.
 *  Text shorter than the token's characters can't hold it. A long token's pattern can fail as it runs (V8 compiles it then, and a
 *  long one overflows its stack): the words are then withheld whole, so the warning still comes back and never carries the token. */
export function withoutToken(text: string, token: string): string {
  if (!token || text.length < [...token].length) return text;
  try {
    let out = text;
    for (const pattern of tokenPatterns(token)) out = out.replace(pattern, "[token removed]");
    return out;
  } catch {
    return "[its words are withheld: they couldn't be checked for the token]";
  }
}
/** The most matching work a hub's words may cost before they're checked for the token: their length times the token's. A hub's answer is
 *  bounded only by the hub, and the check runs synchronously, so a first contact's deadline can't interrupt it: past this, the words are
 *  withheld whole, never cut first (a cut could leave part of the token). Normal answers (a few hundred characters, a token of 64) are far
 *  under it; it's about 30 ms at worst. */
export const HUB_TEXT_MATCH_BUDGET = 1_000_000;
const HUB_TEXT_WITHHELD = "[its words are withheld: too long to check for the token]";
/** A hub's words as a person or the daemon's caller may read them: too long to check is withheld whole; the URL's hidden parts and the
 *  token come out; terminal sequences and control characters go (displayLine), so an answer can't clear or restyle the CLI's warning; and
 *  then the URL's parts and the token come out again, as removing a sequence can join a token the hub split with one ("tok\x1b[0men").
 *  line: false keeps the text's own lines and spacing (a refused call's raw detail), with only terminal sequences removed. */
export function cleanHubText(text: string, token: string, hubUrl: string, { line = true }: { line?: boolean } = {}): string {
  if (token && text.length * [...token].length > HUB_TEXT_MATCH_BUDGET) return HUB_TEXT_WITHHELD;
  const scrub = (s: string) => withoutToken(withoutHiddenUrlParts(s, hubUrl), token);
  const once = scrub(text);
  return scrub(line ? displayLine(once) : stripVTControlCharacters(once));
}
/** A hub URL as queue text, whoami and a first contact's reason show it. A query string or a fragment can carry a credential the person
 *  pasted, so both are hidden there, as rig network status hides them; the full URL stays only in the binding, the connection and
 *  the receipt. A URL with only a query reads as it always has, so request items recorded before still match. */
export function shownHubUrl(hubUrl: string): string {
  try {
    const url = new URL(hubUrl);
    const hidden = [url.search && "query", url.hash && "fragment"].filter(Boolean).join(" and ");
    if (!hidden) return hubUrl;
    url.search = "";
    url.hash = "";
    return `${url.toString()} (${hidden} hidden)`;
  } catch {
    return hubUrl;
  }
}
/** text with the hub URL's query and fragment taken out wherever the hub's words echo them: the URL itself (as given, as URL spells it,
 *  or as sent, without its fragment) reads as shownHubUrl shows it, and a query or fragment left on its own comes out. Run before any
 *  shortening, as withoutToken is. A URL with neither, or one that isn't a URL, leaves the text as it is. */
export function withoutHiddenUrlParts(text: string, hubUrl: string): string {
  let url: URL;
  try { url = new URL(hubUrl); } catch { return text; }
  if (!url.search && !url.hash) return text;
  const sent = new URL(url); sent.hash = "";
  let out = text;
  for (const whole of [...new Set([hubUrl, url.href, sent.href])].sort((a, b) => b.length - a.length)) out = out.split(whole).join(shownHubUrl(hubUrl));
  for (const part of [url.search, url.hash]) if (part.length > 1) out = out.split(part).join("");
  return out;
}
/** An answer marked as JSON that isn't (the body's own parse throws a SyntaxError, whose words quote the body's start) or isn't an MCP
 *  message (the SDK's shape check throws a ZodError, whose words can quote its values). The hub's URL answered, so it isn't one that
 *  couldn't be reached; and neither error's words are shown, as they can carry part of what the hub echoed. */
function unreadableAnswer(error: unknown): boolean {
  return error instanceof SyntaxError || (error instanceof Error && error.name === "ZodError");
}
const UNREADABLE_ANSWER = "its answer, sent as JSON, isn't an MCP message";
/** A first contact's failure, sorted, from what connectMcpHub throws (a HubError keeping what the hub answered) or the SDK's own error. */
function contactFailure(error: unknown, token = "", hubUrl = ""): { result: "unexpected" | "refused" | "unreachable"; why: string } {
  const status = error instanceof StreamableHTTPError && typeof error.code === "number" ? error.code : error instanceof HubError ? error.answered?.status : undefined;
  const mcpError = error instanceof McpError ? error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout
    : error instanceof HubError && error.answered?.mcpError === true;
  // The hub's own words can echo what it was sent: the token, and the URL's query and fragment, come out before the text is cut short or
  // returned, so neither reaches the answer's firstContact or the CLI's warning.
  // The URL's parts first: taking the token out first could change a URL that carries it, so the URL would no longer match
  // (a query holding both the token and another secret).
  // One cleaning (cleanHubText), before any cut: bounded, the URL's parts and the token out, no terminal sequences.
  const message = cleanHubText(error instanceof Error ? error.message : String(error), token, hubUrl);
  if (status === 401 || (error instanceof HubError && error.kind === "revoked")) return { result: "refused", why: "it refused this token" };
  if (unreadableAnswer(error)) return { result: "unexpected", why: `it answered, but not with MCP (${UNREADABLE_ANSWER})` };
  // The SDK's -1: an answer that isn't MCP (a web page's 200, say).
  if (status === -1) return { result: "unexpected", why: `it answered, but not with MCP (${message.replace(/^The hub couldn't be reached: /, "").replace(/^Streamable HTTP error: /, "").slice(0, 160)})` };
  if (status !== undefined && status >= 300 && status < 400) return { result: "unexpected", why: `it redirected to another address (${status})` };
  // 408 and 429 ask the client to wait: a working hub can answer either, so they say nothing about what it is.
  if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429) return { result: "unexpected", why: `it answered ${status}` };
  // The hub's own words are the explanation (hubFailure says so), kept after the sorting.
  if (mcpError) return { result: "unexpected", why: `it answered with an MCP error: ${message.replace(/^The hub answered with an error: /, "").replace(/^MCP error -?\d+: /, "").slice(0, 160)}` };
  return { result: "unreachable", why: message.replace(/^The hub couldn't be reached: /, "").slice(0, 200) };
}

/** `signal` ends any call still waiting on the hub when it aborts: a plain connection is closed, and a kept session's calls end. */
export type HubConnect = (hubUrl: string, token: string, signal?: AbortSignal) => Promise<HubSession>;

/** A failure, sorted. The hub's own MCP endpoint answers 401 for an unknown or revoked credential and 503 when its grant
 *  authority can't answer (`packages/cli/src/mcp-http.ts`). */
export function hubFailure(error: unknown, token = "", hubUrl = ""): HubError {
  // The hub's words can echo what it was sent: the token, and the URL's query and fragment (those first, as above), come out here, before
  // any message below is cut short, so a 500- or 300-character cut can never leave the start of either behind.
  const scrubbed = (text: string) => cleanHubText(text, token, hubUrl);
  // A refused tool call is already sorted (parseHubToolResult), but its message and detail are the hub's own words, which reach the
  // daemon's caller (hubRefusal): they're cleaned the same way (the detail keeps its own lines, a raw body's shape).
  if (error instanceof HubError) {
    const message = scrubbed(error.message), detail = error.detail === undefined ? undefined : cleanHubText(error.detail, token, hubUrl, { line: false });
    return message === error.message && detail === error.detail ? error : new HubError(error.kind, message, error.code, detail, error.answered, error.notSent);
  }
  const said = scrubbed(error instanceof Error ? error.message : String(error));
  if (error instanceof StreamableHTTPError && error.code === 401) {
    return new HubError("revoked", "The hub refused this participant's credential: it's unknown there or was revoked.");
  }
  if (error instanceof StreamableHTTPError && typeof error.code === "number" && error.code >= 300 && error.code < 400) {
    return new HubError("unavailable", `The hub redirected the connection somewhere else, and the participant's token isn't sent there (${said.slice(0, 300)}). Connect the binding to the hub's own URL.`,
      undefined, undefined, { status: error.code });
  }
  const message = said;
  // The hub was reached and answered with an MCP error (a hub that refuses this connector's version at initialize, say):
  // its words are the explanation, so they aren't put as a hub that couldn't be reached. It's still tried again later,
  // as before. A closed connection or a timed-out request, which the SDK reports the same way, wasn't answered.
  if (error instanceof McpError && error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout) {
    return new HubError("unavailable", `The hub answered with an error: ${message.slice(0, 500)}`, undefined, undefined, { mcpError: true });
  }
  // Sorted as the SDK's -1 is (an answer that isn't MCP), in fixed words.
  if (unreadableAnswer(error)) return new HubError("unavailable", `The hub couldn't be reached: ${UNREADABLE_ANSWER}`, undefined, undefined, { status: -1 });
  const grantUnavailable = error instanceof StreamableHTTPError && error.code === 503 && GRANT_UNAVAILABLE_BODY.test(error.message);
  return new HubError("unavailable", `The hub couldn't be reached: ${message.slice(0, 300)}`, grantUnavailable ? "grant_authority_unavailable" : undefined, undefined,
    error instanceof StreamableHTTPError && typeof error.code === "number" ? { status: error.code } : undefined, notSentError(error));
}

/** The hub's codes for a request it couldn't make to its own daemon (unreachable, timed out, or failed in flight), and for an
 *  outside contact it can't reach just now (outside_unavailable: paused for recovery, the link not active yet, or the network
 *  catching up; nothing was sent): try again later with the same id, as for a connection that failed here. An ended connection
 *  (outside_ended) or a seat that isn't the contact's agent (outside_designated_agent) stays a refusal. */
const HUB_TRANSIENT_CODES = new Set(["daemon_unreachable", "daemon_timeout", "request_failed", "outside_unavailable"]);

/** The explanation in a refused call's text: a sentence as it is, or a JSON body's `message` (and its `error` as the code,
 *  when the call carried none). Anything else that looks like JSON gets a plain sentence; its raw text stays on the
 *  error's `detail`, never as the explanation. */
function refusedText(text: string): { message: string; code?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { message: "The hub refused this call." };
  if (!/^[[{]/.test(trimmed)) return { message: trimmed.slice(0, 500) };
  try {
    const body = JSON.parse(trimmed) as { error?: unknown; message?: unknown } | null;
    if (body && typeof body === "object" && !Array.isArray(body) && typeof body.message === "string" && body.message.trim()) {
      return { message: body.message.trim().slice(0, 500), ...(typeof body.error === "string" && body.error ? { code: body.error } : {}) };
    }
  } catch { /* not JSON after all */ }
  return { message: "The hub refused this call, and its explanation couldn't be read." };
}

/** A tool result as the connector reads it: the JSON it carries, or a HubError. Exported for its own cells. */
export function parseHubToolResult(result: { isError?: boolean; content?: unknown; structuredContent?: unknown }): unknown {
  const content = Array.isArray(result.content) ? result.content as Array<{ type?: string; text?: string }> : [];
  const text = content.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
  if (result.isError) {
    const detail = (result.structuredContent ?? {}) as { code?: unknown; outcome?: unknown; retryable?: unknown };
    const shown = refusedText(text);
    const code = typeof detail.code === "string" ? detail.code : shown.code;
    // A create whose outcome the hub couldn't tell, new work its fair-use limit holds back, or a request the hub couldn't
    // make to its own daemon is to be tried again (a create with the same id); none is a refusal.
    const kind = detail.outcome === "unknown" || detail.retryable === true || (code !== undefined && HUB_TRANSIENT_CODES.has(code))
      ? "unavailable" : "refused";
    throw new HubError(kind, shown.message, code, text ? text.slice(0, 2000) : undefined);
  }
  // A result's own answer is its first text part. A hub may add parts after it (messages it carries to the caller, in their own part and
  // in structuredContent), which are never part of the answer's JSON.
  const own = content.find((part) => part.type === "text")?.text ?? "";
  try { return JSON.parse(own); } catch { /* an answer split over parts reads whole, as before */ }
  try { return JSON.parse(text); } catch { throw new HubError("refused", "The hub answered with something that isn't JSON."); }
}

/** The agent that carried a person's request, as the hub names it: an address with no spaces, and a short plain name (or null). */
const throughOf = (value: unknown): { session: string; name: string | null; forName?: string | null } | null => {
  const t = (value ?? null) as { session?: unknown; name?: unknown; forName?: unknown } | null;
  if (!t || typeof t.session !== "string" || !t.session || t.session.length > 300 || /\s/.test(t.session)) return null;
  const clean = (x: unknown) => (typeof x === "string" ? x.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) : "");
  const name = clean(t.name), forName = clean(t.forName);
  // forName: the person it was carried for, by name, as the hub has it; without it the person's address stands.
  return { session: t.session, name: name || null, ...(forName ? { forName } : {}) };
};
/** Our label for an outside contact (the hub's outside.label), cleaned and short; nothing else of its outside record (its name, its
 *  agent's own name) is read. */
const outsideLabelOf = (value: unknown): string | null => {
  const l = (value as { label?: unknown } | null)?.label;
  const clean = typeof l === "string" ? l.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80) : "";
  return clean || null;
};
const personNoteOf = (value: unknown): HubPersonNote | null => {
  const n = (value ?? null) as Record<string, unknown> | null;
  return n && typeof n.text === "string" && n.text.trim() && typeof n.by === "string"
    ? { by: n.by, at: typeof n.at === "string" ? n.at : "", text: n.text } : null;
};
/** The notes in a show's transitions: a transition with a note whose state is the one before it (a note-only transition, as the hub
 *  writes a person's note). One without an id is left out: a note is delivered by its id, never guessed at. */
const notesOf = (value: unknown): HubNote[] => {
  if (!Array.isArray(value)) return [];
  const out: HubNote[] = [];
  let prior: string | null = null;
  for (const t of value as Array<Record<string, unknown>>) {
    const state = typeof t?.state === "string" ? t.state : null;
    const text = typeof t?.transitionNote === "string" ? t.transitionNote.trim() : "";
    // The hub's transition id is its row id, a number; a string one is taken as it is.
    const id = typeof t?.transitionId === "number" && Number.isFinite(t.transitionId) ? String(t.transitionId) : typeof t?.transitionId === "string" ? t.transitionId : "";
    if (prior !== null && state === prior && text && id)
      out.push({ id, at: typeof t.ts === "string" ? t.ts : "", by: typeof t.actorSession === "string" ? t.actorSession : "",
        byConnection: typeof t.actorConnection === "string" && t.actorConnection ? t.actorConnection : null, text });
    if (state) prior = state;
  }
  return out;
};
const item = (value: unknown): HubItem => {
  const row = (value ?? {}) as Record<string, unknown>;
  if (typeof row.qitemId !== "string") throw new HubError("refused", "The hub answered without an item id.");
  return {
    qitemId: row.qitemId,
    sourceSession: String(row.sourceSession ?? ""),
    destinationSession: String(row.destinationSession ?? ""),
    sourceConnection: typeof row.sourceConnection === "string" && row.sourceConnection ? row.sourceConnection : null,
    destinationConnection: typeof row.destinationConnection === "string" && row.destinationConnection ? row.destinationConnection : null,
    claimedByConnection: typeof row.claimedByConnection === "string" && row.claimedByConnection ? row.claimedByConnection : null,
    state: String(row.state ?? ""),
    body: typeof row.body === "string" ? row.body : null,
    summary: typeof row.summary === "string" ? row.summary : null,
    resolution: typeof row.resolution === "string" ? row.resolution : null,
    closureReason: typeof row.closureReason === "string" ? row.closureReason : null,
    blockedOn: typeof row.blockedOn === "string" ? row.blockedOn : null,
    ...(throughOf(row.through) ? { through: throughOf(row.through) } : {}),
    ...((l) => (l ? { outsideLabel: l } : {}))(outsideLabelOf(row.outside)),
    requesterOf: typeof row.requesterOf === "string" ? row.requesterOf : null,
    ...(Number.isInteger(row.files) && (row.files as number) > 0 ? { fileCount: row.files as number } : {}),
    ...(row.humanAnswers && typeof row.humanAnswers === "object" && !Array.isArray(row.humanAnswers) ? { humanAnswers: row.humanAnswers as Record<string, unknown> } : {}),
    ...(typeof row.updatedAt === "string" ? { updatedAt: row.updatedAt } : typeof row.tsUpdated === "string" && row.tsUpdated ? { updatedAt: row.tsUpdated } : {}),
  };
};

/** A handed-on item's successor as rig_queue_show names it: readable on the hub itself, or not followed. One on another
 *  host, or one the hub couldn't name, isn't readable through this participant. */
const successorId = (value: unknown): string | null => {
  const next = (value ?? null) as { qitemId?: unknown; host?: unknown; unknown?: unknown } | null;
  return next && typeof next.qitemId === "string" && next.host === undefined && next.unknown === undefined ? next.qitemId : null;
};

/** Connect to a hub as one participant. The bearer goes only in this transport's Authorization header. The SDK's
 *  same-origin policy, set explicitly, follows a redirect only within the hub's origin, or to its https form on the same
 *  host with default ports, so the bearer follows only those; any other redirect fails with its target named. */
export const connectMcpHub: HubConnect = (hubUrl, token, signal) => openMcpHub(hubUrl, token, signal);

/** A session a pool keeps (keptHubConnect): views that each carry their own signal, and the one close. */
interface KeptHubSession { lease(signal?: AbortSignal): HubSession; close(): Promise<void> }

/** Open one MCP session with a hub. Plain (connectMcpHub): `signal` ends the whole connection, and end() closes it. Kept: `signal`
 *  bounds the connect alone, each view's calls carry that view's own signal (an abort cancels that call, never the session), and only
 *  close() ends it. */
async function openMcpHub(hubUrl: string, token: string, signal?: AbortSignal): Promise<HubSession>;
async function openMcpHub(hubUrl: string, token: string, signal: AbortSignal | undefined, kept: true): Promise<KeptHubSession>;
async function openMcpHub(hubUrl: string, token: string, signal?: AbortSignal, kept = false): Promise<HubSession | KeptHubSession> {
  // A kept session's call ends its own HTTP request when its signal aborts. The SDK's own cancel only stops waiting for the answer
  // (its fetches carry the transport's signal alone), so the call's signal reaches the fetch through this scope.
  const callScope = new AsyncLocalStorage<AbortSignal>();
  const scopedFetch = (url: string | URL, init?: RequestInit) => {
    const own = callScope.getStore();
    return fetch(url, own ? { ...init, signal: init?.signal ? AbortSignal.any([init.signal, own]) : own } : init);
  };
  const transport = new StreamableHTTPClientTransport(new URL(hubUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    redirectPolicy: "same-origin",
    ...(kept ? { fetch: scopedFetch } : {}),
  });
  // Reuse one advertised catalog in this session; MCP's list-changed notification invalidates it.
  // Each page: one read for every caller waiting on it, ended when the last of them stops waiting (SharedRead).
  let catalog: Array<SharedRead<{ tools: Tool[]; nextCursor?: string }>> | null = null;
  // Version 2 is the connector that matches its work by connection and sends agent addresses; a hub that has moved to
  // those refuses version 1 in words.
  const client = new Client({ name: "openrig-network-connector", version: "2" }, {
    listChanged: { tools: { autoRefresh: false, debounceMs: 0, onChanged: () => { catalog = null; } } },
  });
  const close = () => { void client.close().catch(() => {}); };
  if (signal?.aborted) throw new HubError("unavailable", "The pass ended before it reached the hub.");
  signal?.addEventListener("abort", close, { once: true });
  try {
    await client.connect(transport);
  } catch (error) {
    signal?.removeEventListener("abort", close);
    await client.close().catch(() => {});
    throw hubFailure(error, token, hubUrl);
  }
  // A kept session outlives the pass that opened it: its connect signal no longer ends it.
  if (kept) signal?.removeEventListener("abort", close);
  const view = (callSignal?: AbortSignal): HubSession => {
  const carried: HubCarriedMessage[] = [];
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    try {
      const params = { name, arguments: args };
      const result = await (callSignal ? callScope.run(callSignal, () => client.callTool(params, undefined, { signal: callSignal })) : client.callTool(params)) as { isError?: boolean; content?: unknown; structuredContent?: unknown };
      // Taken before the answer is parsed: an answer that fails to parse still had its messages handed over.
      carried.push(...carriedMessagesOf(result));
      return parseHubToolResult(result);
    } catch (error) {
      throw hubFailure(error, token, hubUrl);
    }
  };
  return {
    listOwned: async (state, limit) => {
      const rows = await call("rig_queue_list", { owned: true, state, limit });
      if (!Array.isArray(rows)) throw new HubError("refused", "The hub's list wasn't a list.");
      return rows.map(item);
    },
    reports: async (limit) => {
      const rows = await call("rig_queue_list", { team: true, all: true, tags: ["report"], limit });
      if (!Array.isArray(rows)) throw new HubError("refused", "The hub's list wasn't a list.");
      return rows.map(item).map((row) => ({ address: row.sourceSession, connection: row.sourceConnection ?? null }));
    },
    claim: async (qitemId) => { await call("rig_queue_claim", { qitemId }); },
    show: async (qitemId) => {
      const shown = await call("rig_queue_show", { qitemId }) as Record<string, unknown>;
      const files = hubAttachments(shown?.attachments), holder = holderPickupOf(shown?.holderPickup);
      // The person's note and the transitions sit beside the item in the hub's answer, not inside it.
      const note = personNoteOf(shown?.personNote ?? (shown?.item as Record<string, unknown> | undefined)?.personNote), notes = notesOf(shown?.transitions);
      return { ...item(shown?.item ?? shown), successor: successorId(shown?.successor), ...(files.length ? { attachments: files } : {}),
        ...(note ? { personNote: note } : {}), ...(notes.length ? { notes } : {}),
        ...(holder ? { holderPickup: holder } : {}),
        ...(typeof shown?.answeredByPersonId === "string" && shown.answeredByPersonId ? { answeredByPersonId: shown.answeredByPersonId } : {}),
        ...(typeof shown?.answeredBy === "string" && shown.answeredBy.trim() ? { answeredBy: shown.answeredBy.trim() } : {}) };
    },
    file: async (qitemId, fileId) => {
      const read = await call("rig_queue_show", { qitemId, fileId }) as Record<string, unknown> | null;
      const f = (read?.file ?? null) as Record<string, unknown> | null;
      if (!f || typeof f.id !== "string" || typeof f.sha256 !== "string" || typeof f.data !== "string" || f.encoding !== "base64") {
        throw new HubError("refused", "The hub's file wasn't one file with its bytes.");
      }
      return { id: f.id, name: String(f.name ?? ""), mimeType: String(f.mimeType ?? ""), size: Number(f.size) || 0, sha256: f.sha256, data: f.data };
    },
    note: async (qitemId, note) => { await call("rig_queue_update", { qitemId, note }); },
    release: async (qitemId, note) => { await call("rig_queue_update", { qitemId, state: "pending", note }); },
    block: async (qitemId, blockedOn) => { await call("rig_queue_update", { qitemId, state: "blocked", blockedOn }); },
    answeredElsewhere: async (qitemId, input) => {
      const closed = await call("rig_queue_update", { qitemId, state: "done", closureReason: "superseded", resolution: input.resolution,
        ...(input.answeredBy ? { closureTarget: input.answeredBy } : {}), ...(input.note ? { note: input.note } : {}) }) as Record<string, unknown> | null;
      return { already: closed?.already === true };
    },
    hold: async (qitemId, note, blockedOn = "person") => { await call("rig_queue_update", { qitemId, state: "blocked", blockedOn, ...(note ? { note } : {}) }); },
    resume: async (qitemId, note) => { await call("rig_queue_update", { qitemId, state: "in-progress", note }); },
    close: async (qitemId, input) => {
      const closed = await call("rig_queue_update", { qitemId, state: input.state, ...(input.closureReason ? { closureReason: input.closureReason } : {}), resolution: input.resolution,
        ...(input.note ? { note: input.note } : {}), ...(input.attachments?.length ? { attachments: input.attachments } : {}) }) as Record<string, unknown> | null;
      const refused = (Array.isArray(closed?.attachmentsRefused) ? closed.attachmentsRefused : []) as Array<Record<string, unknown> | null>;
      return { attachments: hubAttachments(closed?.attachments),
        attachmentsRefused: refused.map((r) => ({ name: String(r?.name ?? ""), code: String(r?.code ?? ""), message: String(r?.message ?? "") })) };
    },
    team: async (rigId) => {
      const team = await call("rig_team", rigId ? { rigId } : {});
      if (!team || typeof team !== "object" || Array.isArray(team)) throw new HubError("refused", "The hub's team wasn't an object.");
      return team as HubTeam;
    },
    create: async (input) => {
      const created = await call("rig_queue_create", { qitemId: input.qitemId,
        ...(input.askPerson ? {} : input.requesterOf !== undefined ? { requesterOf: input.requesterOf } : { destination: input.destination }),
        body: input.body, ...(input.summary ? { summary: input.summary } : {}), ...(input.attachments?.length ? { attachments: input.attachments } : {}),
        ...(input.askPerson && input.humanQuestions?.length ? { humanQuestions: input.humanQuestions } : {}),
        ...(input.askPerson && input.tags?.length ? { tags: input.tags } : {}) }) as Record<string, unknown>;
      const warning = (created?.createWarning ?? null) as { code?: unknown } | null;
      if (!input.attachments?.length) return { ...item(created), ...(typeof warning?.code === "string" ? { createWarning: warning.code } : {}) };
      // A create says what became of its file as the hub's file outcome does: each kept one by its id,
      // name, type and size (no sha256: the seat reads it back by its id), and each that didn't go under attachmentsNotSent.
      const kept = (Array.isArray(created?.attachments) ? created.attachments : []) as Array<Record<string, unknown> | null>;
      const refused = (Array.isArray(created?.attachmentsNotSent) ? created.attachmentsNotSent : []) as Array<Record<string, unknown> | null>;
      return { ...item(created), ...(typeof warning?.code === "string" ? { createWarning: warning.code } : {}),
        attachments: kept.flatMap((f) => typeof f?.id === "string" ? [{ id: f.id, name: String(f.name ?? ""), mimeType: String(f.mimeType ?? ""), size: Number(f.size) || 0, sha256: "" }] : []),
        attachmentsRefused: refused.map((r) => ({ name: String(r?.name ?? ""), code: String(r?.code ?? ""), message: String(r?.message ?? "") })) };
    },
    policy: async () => readHubPolicy(await call("rig_policy", {})),
    decisions: async (since) => readHubDecisions(await call("rig_decisions", since ? { since } : {})),
    offers: async (tool, inputProperty) => {
      const pages = catalog ??= [];
      try {
        let cursor: string | undefined;
        for (let index = 0; ; index++) {
          // One read of each page for every caller: its own signal, not a caller's, so one caller's abort never fails it for another.
          // Each caller waits for it only as long as its own signal lets it; when the last waiting caller stops, the read itself ends.
          if (!pages[index] || pages[index]!.ended) {
            const at = cursor;
            const params = at === undefined ? undefined : { cursor: at };
            // A plain session reads as before; a kept one gives the read its own signal, down to its HTTP request.
            pages[index] = sharedRead((readSignal) => kept ? callScope.run(readSignal, () => client.listTools(params, { signal: readSignal })) : client.listTools(params));
          }
          const page = await pages[index]!.wait(callSignal);
          // A list-changed notification during the read withdraws this catalog, including positive matches.
          if (catalog !== pages) return false;
          const listed = page.tools.find(entry => entry.name === tool);
          if (listed) return inputProperty === undefined || Object.hasOwn(listed.inputSchema.properties ?? {}, inputProperty);
          if (!page.nextCursor) return false;
          cursor = page.nextCursor;
        }
      } catch (error) {
        // This caller's own end leaves the catalog as it was; a page that failed is read again next time.
        if (!callSignal?.aborted && catalog === pages) catalog = null;
        throw hubFailure(error, token, hubUrl);
      }
    },
    carried: () => carried.splice(0),
    // A kept session's view ends nothing: its pool closes the session.
    end: async () => { if (kept) return; signal?.removeEventListener("abort", close); await client.close().catch(() => {}); },
  };
  };
  // A plain session's calls carry no signal of their own: its signal closes the whole connection, as before.
  return kept ? { lease: view, close: async () => { await client.close().catch(() => {}); } } : view(undefined);
}

/** One read shared by every caller that waits on it. Each caller waits as long as its own signal lets it; when the last waiting
 *  caller stops before the answer, the read is ended (its request with it) and marked ended, so the next caller starts a new one. */
interface SharedRead<T> { wait(signal?: AbortSignal): Promise<T>; readonly ended: boolean }
function sharedRead<T>(start: (signal: AbortSignal) => Promise<T>): SharedRead<T> {
  const controller = new AbortController();
  const work = start(controller.signal);
  let waiting = 0, settled = false;
  work.then(() => { settled = true; }, () => { settled = true; });
  const read: SharedRead<T> = {
    get ended() { return controller.signal.aborted; },
    wait(signal) {
      if (signal?.aborted) return Promise.reject(new HubError("unavailable", "The pass ended before the hub answered."));
      waiting++;
      return new Promise<T>((resolve, reject) => {
        let done = false;
        const leave = () => { if (done) return false; done = true; waiting--; signal?.removeEventListener("abort", stop); return true; };
        const stop = () => {
          if (!leave()) return;
          if (waiting === 0 && !settled) controller.abort();
          reject(new HubError("unavailable", "The pass ended before the hub answered."));
        };
        signal?.addEventListener("abort", stop, { once: true });
        work.then((v) => { if (leave()) resolve(v); }, (e) => { if (leave()) reject(e); });
      });
    },
  };
  return read;
}

/** How long a kept hub session is reused before a new one is opened: the hub's tool list is read again then (its list-changed
 *  notification needs a stream the hub doesn't offer), and a session nobody has used for this long is closed. */
export const KEPT_HUB_SESSION_MS = 10 * 60_000;

/** A HubConnect that keeps one MCP session per hub address and credential, instead of opening one for every pass and look: each
 *  connect gets a view of the kept session whose calls carry that connect's own signal, and whose end() leaves the session open.
 *  A new credential is a new session; the session is dropped (and closed) after any call that finds the hub unreachable or the
 *  credential refused, and once it's older than maxAgeMs, so the next connect opens a fresh one. A hub refusing one call (a
 *  "refused" HubError) keeps it. closeAll() closes every kept session (the connector's stop). */
export function keptHubConnect(opts: { maxAgeMs?: number; now?: () => number; open?: (hubUrl: string, token: string, signal?: AbortSignal) => Promise<KeptHubSession> } = {})
  : HubConnect & { closeAll(): Promise<void>; size(): number } {
  const maxAgeMs = opts.maxAgeMs ?? KEPT_HUB_SESSION_MS, now = opts.now ?? Date.now;
  const open = opts.open ?? ((hubUrl: string, token: string, signal?: AbortSignal) => openMcpHub(hubUrl, token, signal, true));
  // users: the views not yet ended. A dropped session is closed once its last view ends, so a look still reading it isn't cut off.
  // openedWith: the signal of the connect that opened it. A connect that came while it opened waits for that open.
  type Entry = { session: Promise<KeptHubSession>; openedAt: number; users: number; dropped: boolean; openedWith: AbortSignal | undefined };
  const kept = new Map<string, Entry>();
  const keyOf = (hubUrl: string, token: string) => `${hubUrl}\n${token}`;
  const closeOf = (entry: Entry) => { void entry.session.then((s) => s.close()).catch(() => {}); };
  const drop = (key: string, entry: Entry) => {
    if (entry.dropped) return;
    entry.dropped = true;
    if (kept.get(key) === entry) kept.delete(key);
    if (entry.users === 0) closeOf(entry);
  };
  const release = (entry: Entry) => { entry.users--; if (entry.dropped && entry.users === 0) closeOf(entry); };
  /** A kept session for this hub and token, opened if there's none: -> the entry, and whether this connect opened it. */
  const acquire = async (key: string, hubUrl: string, token: string, signal: AbortSignal | undefined, again: boolean): Promise<{ entry: Entry; session: KeptHubSession; opened: boolean }> => {
    const at = now();
    for (const [k, e] of kept) if (at - e.openedAt >= maxAgeMs) drop(k, e);
    let entry = kept.get(key), opened = false;
    if (!entry) {
      entry = { session: open(hubUrl, token, signal), openedAt: at, users: 0, dropped: false, openedWith: signal };
      kept.set(key, entry);
      opened = true;
    }
    const mine = entry;
    try { return { entry: mine, session: await mine.session, opened }; } catch (error) {
      drop(key, mine);
      // An open the connect that made it cut short (its pass ended) isn't this connect's failure: it opens one of its own, once.
      if (again && mine.openedWith !== signal && mine.openedWith?.aborted && !signal?.aborted) return acquire(key, hubUrl, token, signal, false);
      throw error;
    }
  };
  /** Whether a call that failed on a reused session is made once more on a fresh one. Only when the hub can't have acted on it: it
   *  answered 404 (it had let the session go), or the request never reached it. A read is also made again after a connection-level
   *  failure with no answer; a write isn't, since the hub may have acted and lost only its answer: that stays an unknown outcome,
   *  for the caller's own read-back or retry to settle. */
  const READS = new Set(["listOwned", "show", "file", "team", "offers", "policy", "reports"]);
  const againOnFresh = (name: string, error: unknown) => error instanceof HubError && error.kind === "unavailable" && !error.answered?.mcpError
    && error.code === undefined && (error.answered?.status === 404 || error.notSent || (READS.has(name) && error.answered?.status === undefined));
  const connect = (async (hubUrl: string, token: string, signal?: AbortSignal): Promise<HubSession> => {
    const key = keyOf(hubUrl, token);
    let got = await acquire(key, hubUrl, token, signal, true);
    let view = got.session.lease(signal), current = got.entry, reused = !got.opened;
    current.users++;
    let ended = false;
    const guard = (name: string) => async (...args: unknown[]): Promise<unknown> => {
      const run = () => (view as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[name]!(...args);
      /** After a failure: true when the session is kept (the caller's own end, or the hub refusing the call); otherwise it's dropped. */
      const keeps = (error: unknown) => {
        // A call its own caller ended (its pass's deadline, or a look a pass cut short) leaves the session as it was.
        if (signal?.aborted || ended) return true;
        // A call the hub refused keeps the session; anything else drops it, so the next connect opens anew.
        if (error instanceof HubError && error.kind === "refused") return true;
        drop(key, current);
        return false;
      };
      try { return await run(); } catch (error) {
        if (keeps(error) || !reused || !againOnFresh(name, error)) throw error;
        // The hub had let the reused session go (most often after a quiet spell), or never got the call: once more on a fresh one.
        got = await acquire(key, hubUrl, token, signal, true);
        release(current);
        current = got.entry; current.users++; reused = false;
        view = got.session.lease(signal);
        used.push(view);
        try { return await run(); } catch (again) { keeps(again); throw again; }
      }
    };
    const guarded = Object.fromEntries(Object.entries(view).map(([name, fn]) =>
      [name, typeof fn === "function" && name !== "end" && name !== "carried" ? guard(name) : fn])) as unknown as HubSession;
    // The messages every view this connect used has been handed (a retry moves to a new view; the first one's are kept).
    const used = [view];
    guarded.carried = () => used.flatMap((v) => v.carried?.() ?? []);
    guarded.end = async () => {
      if (ended) return;
      ended = true;
      release(current);
    };
    return guarded;
  }) as HubConnect & { closeAll(): Promise<void>; size(): number };
  connect.closeAll = async () => {
    const all = [...kept.values()];
    kept.clear();
    await Promise.all(all.map((e) => { e.dropped = true; return e.session.then((s) => s.close()).catch(() => {}); }));
  };
  connect.size = () => kept.size;
  return connect;
}
