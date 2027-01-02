import { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { statSync } from "node:fs";
import nodePath from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { ToolAnnotations } from "@modelcontextprotocol/server";
import { actingAsSeat, currentActingSeat, DaemonClient, DaemonConnectionError, DaemonTimeoutError, operatorAuthHeaders, remoteDaemonClient, terminalAuthHeaders, type DaemonResponse } from "./client.js";
import { hostRequestHeaders, loadHostRegistry, resolveHost, type HostRegistryLoadResult } from "./host-registry.js";
import { loadHostBindings, type HostBindingsFile } from "./host-bindings.js";
import { eligibleQueueBindings, ineligibleBindingDetail } from "@openrig/daemon/learned-host-bindings";
import { CONVERSATION_KEY_TAG_PREFIX, conversationKeyTag } from "@openrig/daemon/conversation-key";
import { DEFAULT_QUEUE_WAIT_MAX_SECONDS, isQueueWaitCeiling, MAX_QUEUE_WAIT_SECONDS, QUEUE_WAIT_MAX_SECONDS_KEY, QUEUE_WAIT_REQUEST_MARGIN_MS } from "@openrig/daemon/queue-wait-settings";
// An image's type by its first bytes, never its name: the same rule the network connector checks a file by before it goes.
import { imageTypeOf } from "@openrig/daemon/local-reading";
import { readOpenRigEnv } from "./openrig-compat.js";
import { isHumanSeatSessionRef, parseSessionName } from "./session-name.js";
import { resolveRigHandle } from "./rig-handle.js";
import { formatSeatActivity, type SeatActivityFields } from "./lib/seat-activity.js";
import { CLI_VERSION } from "./version.js";
import { ConfigStore } from "./config-store.js";
import { readRosters, rosterTeamName, teamPhrase, type RosterMember } from "./commands/roster.js";
import { getCliVersion } from "./commands/bundle.js";
import { mcpPresenceFilePath, readPresence } from "./mcp-presence.js";
import { codeResultOf, planItemArtifact, type FileRead, type SharedRoot } from "./queue-artifact.js";
import { noteAdvisoriesForHost } from "./queue-receipt.js";

/** Endpoint-owned content, delivered beside Core's caller-scoped coordination guidance. */
export type McpInstructionExtension = {
  introduction?: string;
  resources?: readonly { uri: string; name: string; mimeType: string; text: string }[];
};

const LONG_RUNNING_UP_TIMEOUT_MS = 120_000;
const WAIT_FOR_IDLE_REQUEST_OVERHEAD_MS = 5_000;
const WAIT_STOP_RETRY_DELAYS_MS = [0, 100, 250];
const WAIT_STOP_ATTEMPT_TIMEOUT_MS = 1_000;
/** rig_queue_wait: how long one call waits by default. The shortest silent-call cut measured across MCP clients is about
 *  60 seconds, with no setting to raise it, so the default answers inside it everywhere. */
export const QUEUE_WAIT_DEFAULT_SECONDS = 45;
/** rig_queue_wait: one daemon wait per this many seconds, with a progress notification between them when the client asked
 *  for progress (it lifts the silent-call cut in clients that honour it). */
const QUEUE_WAIT_PROGRESS_SECONDS = 20;
/** The most text rig_context_get and rig_artifact_read return in one call; a longer file or section is cut, and says so. */
const CONTEXT_TEXT_LIMIT = 48_000;
/** The files rig_artifact_read also reads as an image (by extension, to decide whether to fetch the bytes at all), and the
 *  most bytes one may be (as a network answer's file). Other files stay text only. */
const ARTIFACT_IMAGE_EXTENSIONS: ReadonlySet<string> = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp"]);
const ARTIFACT_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** Where a cut of text at end goes: one unit earlier when end falls inside a surrogate pair (an emoji, say), so the
 *  cut text and the rest after it both hold whole characters. */
function wholeCharEnd(text: string, end: number): number {
  if (end <= 0 || end >= text.length) return end;
  const before = text.charCodeAt(end - 1);
  const after = text.charCodeAt(end);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff ? end - 1 : end;
}

type TextResult = {
  content: Array<{ type: "text"; text: string }>;
  isError?: true;
  structuredContent?: Record<string, unknown>;
};
/** A result with an image beside its text (rig_artifact_read's image). */
type ImageResult = Omit<TextResult, "content"> & {
  content: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }>;
};

/** The one error shape every error a tool returns carries in structuredContent; its text stays as it always was. ok is
 *  false, code is stable (the daemon's own when it sends one), message is readable, and status is the HTTP status when
 *  there was one. Arguments a tool's input schema refuses never reach the tool: the MCP SDK answers those itself, with
 *  its own text-only error. */
function errorResult(text: string, code: string, message: string, extra: Record<string, unknown> = {}): TextResult {
  return { content: [{ type: "text", text }], isError: true, structuredContent: { ok: false, code, message, ...extra } };
}

/** A request that threw (the daemon unreachable, a timeout): its message as the text, as before, with a code. */
function caught(err: unknown): TextResult {
  const message = (err as Error).message;
  const code = err instanceof DaemonTimeoutError ? "daemon_timeout"
    : err instanceof DaemonConnectionError ? "daemon_unreachable"
      : typeof (err as { code?: unknown }).code === "string" ? (err as { code: string }).code
        : "request_failed";
  return errorResult(message, code, message);
}

function rigNotFound(handle: string): TextResult {
  const message = `Rig '${handle}' not found: no rig has that name or id`;
  return errorResult(JSON.stringify({ error: message }), "rig_not_found", message);
}

/** GET /api/queue/list's page marker (#3572): the limit the daemon applied, and whether more rows matched than it
 *  returned. null from a daemon that doesn't send it, or without an explicit 0 or 1, which says nothing either way. */
function queueListPage(headers: Headers | undefined): { limit: number; truncated: boolean } | null {
  const limit = headers?.get("X-OpenRig-Limit");
  const truncated = headers?.get("X-OpenRig-Truncated");
  if (!limit || !/^\d+$/.test(limit) || (truncated !== "0" && truncated !== "1")) return null;
  return { limit: Number(limit), truncated: truncated === "1" };
}

/** structuredContent is an object, so a list comes back as { items }. */
function structured(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) return data as Record<string, unknown>;
  return Array.isArray(data) ? { items: data } : { value: data };
}

/** Where a handed-on item went. A cross-host handoff records the remote item as qitem-…@<host> in closureTarget (named, not
 *  fetched); a local successor is the item whose handedOffFrom is this one, the newest when there are several. null when
 *  none is found; { unknown: true, code } when the lookup failed or the daemon can't filter by handedOffFrom. */
async function successorOf(get: (path: string) => Promise<DaemonResponse<unknown>>, qitemId: string, closureTarget: unknown,
  /** For an external caller: which successor rows it may see; a cross-host successor's parties are unknown here, so it
   *  can't. */
  visible?: (row: unknown) => boolean): Promise<Record<string, unknown> | null> {
  const remote = typeof closureTarget === "string" ? /^(qitem-[^@]+)@([^@]+)$/.exec(closureTarget) : null;
  if (remote) return visible ? { unknown: true, code: "out_of_scope" } : { qitemId: remote[1], host: remote[2] };
  try {
    const res = await get(`/api/queue/list?${new URLSearchParams({ handedOffFrom: qitemId, compact: "1", limit: "5" }).toString()}`);
    if (res.status >= 400) return { unknown: true, code: (mapResult(res).structuredContent as { code: string }).code };
    if (!Array.isArray(res.data)) return { unknown: true, code: "unexpected_response" };
    if (ignoredFilter(res.data, { handedOffFrom: qitemId })) return { unknown: true, code: "filter_unsupported" };
    const rows = res.data as Array<{ qitemId?: string; sourceSession?: string; destinationSession?: string; state?: string }>;
    if (visible && rows.length > 0 && !visible(rows[0])) return { unknown: true, code: "out_of_scope" };
    const [next, ...others] = visible ? rows.filter((row) => visible(row)) : rows;
    if (!next) return null;
    return { qitemId: next.qitemId, destinationSession: next.destinationSession, state: next.state, ...(others.length > 0 ? { otherSuccessors: others.map((o) => o.qitemId) } : {}) };
  } catch (err) {
    return { unknown: true, code: (caught(err).structuredContent as { code: string }).code };
  }
}

/** The list filter a daemon ignored, if its rows show one: a daemon older than the filter answers the unfiltered list. */
function ignoredFilter(data: unknown, filters: { since?: string; handedOffFrom?: string; tags?: string[] }): string | null {
  if (!Array.isArray(data)) return null;
  const rows = data as Array<{ handedOffFrom?: unknown; tsUpdated?: unknown; tags?: unknown }>;
  if (filters.handedOffFrom && rows.some((row) => row.handedOffFrom !== filters.handedOffFrom)) return "handedOffFrom";
  const sinceMs = filters.since ? Date.parse(filters.since) : Number.NaN;
  if (!Number.isNaN(sinceMs) && rows.some((row) => typeof row.tsUpdated === "string" && Date.parse(row.tsUpdated) < sinceMs)) return "since";
  if (filters.tags?.length && rows.some((row) => {
    if (!row || typeof row !== "object") return true;
    const rowTags = row.tags;
    return !Array.isArray(rowTags) || filters.tags!.some((tag) => !rowTags.includes(tag));
  })) return "tag";
  return null;
}

type RigDetail = {
  rig?: { id?: string; name?: string };
  nodes?: Array<{ id: string; logicalId: string }>;
  edges?: Array<{ sourceId: string; targetId: string; kind: string }>;
  representative?: string | null;
};
type InventorySeat = SeatActivityFields & {
  logicalId: string;
  canonicalSessionName?: string | null;
  podNamespace?: string | null;
  role?: string | null;
  runtime?: string | null;
  nodeKind?: string;
  sessionStatus?: string | null;
};

const NO_SINGLE_LEAD = "No single lead: the rig has no one seat that delegates to others and that nothing delegates to, or that seat has no session.";

/** Where the daemon names no single lead (no delegation root, several, or one with no session), a roster entry's declared
 *  lead_of can still name a team's entry point. Exactly one gives the lead, marked declared; several give none, and the note
 *  names them. A lead the daemon names always wins, and nothing routes or escalates to a declared lead. An unread roster may
 *  hold another declaration, so the note says so. */
function declaredLead(view: Record<string, unknown>, declared: Array<{ session: string; team: string; logicalId: string | null }>,
  rostersIncomplete = false): Record<string, unknown> {
  if (view.leadNote !== NO_SINGLE_LEAD || declared.length === 0) return {};
  if (declared.length > 1) {
    return { leadNote: `${NO_SINGLE_LEAD} Several roster entries declare lead_of (${declared.map((d) => `${d.session} for ${d.team}`).join(", ")}), so none is shown as the lead.` };
  }
  const [d] = declared;
  return { lead: { session: d!.session, logicalId: d!.logicalId, declared: true, team: d!.team },
    leadNote: `${d!.team}'s entry point: send work for that team here. It doesn't manage this network or its other participants.`
      + (rostersIncomplete ? " Some rosters couldn't be read, so another entry point may be declared." : "") };
}

/** A rig's team from its detail (authored delegates_to edges and the daemon's representative) and its node inventory
 *  (sessions and activity, passed on as the daemon reports them). */
function teamView(detail: RigDetail, inventory: unknown): Record<string, unknown> {
  const logicalIds = new Map((detail.nodes ?? []).map((node) => [node.id, node.logicalId]));
  const delegation = (detail.edges ?? []).filter((edge) => edge.kind === "delegates_to")
    .map((edge) => ({ from: logicalIds.get(edge.sourceId), to: logicalIds.get(edge.targetId) }));
  const seats = (Array.isArray(inventory) ? inventory as InventorySeat[] : []).map((seat) => ({
    logicalId: seat.logicalId,
    session: seat.canonicalSessionName ?? null,
    pod: seat.podNamespace ?? null,
    role: seat.role ?? null,
    runtime: seat.runtime ?? null,
    kind: seat.nodeKind ?? null,
    sessionStatus: seat.sessionStatus ?? "unknown",
    activity: formatSeatActivity(seat),
    reportsTo: delegation.filter((edge) => edge.to === seat.logicalId).map((edge) => edge.from),
    delegatesTo: delegation.filter((edge) => edge.from === seat.logicalId).map((edge) => edge.to),
  }));
  const rig = { id: detail.rig?.id ?? null, name: detail.rig?.name ?? null };
  if (!("representative" in detail)) {
    return { rig, lead: null, leadNote: "This daemon doesn't report a rig's lead; it needs a newer daemon.", seats };
  }
  const session = detail.representative ?? null;
  if (!session) return { rig, lead: null, leadNote: NO_SINGLE_LEAD, seats };
  return { rig, lead: { session, logicalId: seats.find((seat) => seat.session === session)?.logicalId ?? null }, seats };
}

/** A rig's hosted member: a tool that lives outside a terminal (an assistant, a bot) and reaches the team over this server
 *  under a grant. Its roster entry authors what it's good at and its limits; it has no node or pane, and OpenRig doesn't
 *  observe it between calls, so its activity is unknown, never idle. */
type HostedMember = { session: string; label?: string; label_problem?: string; roster: string; capabilities: string[]; useWhen: string;
  caveat: string | null; pane: null; activity?: "unknown"; presence?: HostedPresence } & TakesRequests & Participant;

/** A node seat's authored roster entry, merged into its own rig_team entry: how the person knows it, what it's good at,
 *  its limits, and what OpenRig last saw of it, so an assistant can tell a disconnected seat from its own history. */
type SeatRosterEntry = { label?: string; label_problem?: string; roster: string; capabilities: string[]; useWhen: string; caveat: string | null;
  presence?: HostedPresence } & TakesRequests & Participant;

/** Which client a roster entry's participant uses and what kind it is, as its access's issuing service recorded them, or
 *  why an authored value isn't used. Apart from a seat's `kind` (its node kind); absent is unknown. */
type Participant = { participant?: { app?: string; kind?: string }; participantProblem?: string };

function participantOf(member: RosterMember): Participant {
  return { ...(member.participant ? { participant: member.participant } : {}),
    ...(member.participant_problem ? { participantProblem: member.participant_problem } : {}) };
}

/** A roster entry whose owner says it takes no requests, with the owner's reason, or why an authored value isn't used. */
type TakesRequests = { takesRequests?: false; takesRequestsNote?: string; takesRequestsProblem?: string };

function takesRequestsOf(member: RosterMember): TakesRequests {
  return { ...(member.takes_requests === false ? { takesRequests: false as const } : {}),
    ...(member.takes_requests_note ? { takesRequestsNote: member.takes_requests_note } : {}),
    ...(member.takes_requests_problem ? { takesRequestsProblem: member.takes_requests_problem } : {}) };
}

/** A network participant's roster entry: it records which client its participant uses (or why that value isn't used), or
 *  that it takes no requests. Its agent runs elsewhere and reaches the team through this hub, so the hub's terminal for
 *  its seat is no evidence of the agent's state. */
const networkParticipant = (entry: Participant & TakesRequests): boolean =>
  entry.participant !== undefined || entry.participantProblem !== undefined || entry.takesRequests !== undefined;

/** What OpenRig last saw of a hosted member: its last call to this host's MCP server, and the latest ring among its recent
 *  rows. Presence isn't pickup (a claim on a row), and null is unknown, never idle. */
type HostedPresence = { lastCallAt: string | null; lastWake: { at: string; result: string; qitemId: string } | null; lastWakeScope: string;
  checkIn: HostedCheckIn };

/** Whether it's checking its own queue, as the daemon's hosted-members read gives it: a status only, never pickup. */
type HostedCheckIn = { status: string; lastCheckInAt: string | null; expectedMinutes: number | null; onRequest: boolean; reason?: string };

/** The rows a hosted member's latest ring is read from. */
const PRESENCE_ROWS = 50;

/** The newest ring among a seat's rows, by its attempt time. Rows for another seat (a daemon that ignored the filter) don't count. */
function newestWake(rows: unknown, seat: string): HostedPresence["lastWake"] {
  let newest: HostedPresence["lastWake"] = null;
  for (const row of Array.isArray(rows) ? rows as Array<Record<string, unknown>> : []) {
    if (row.destinationSession !== seat) continue;
    const at = row.lastNudgeAttempt, result = row.lastNudgeWireResult ?? row.lastNudgeResult, qitemId = row.qitemId;
    if (typeof at !== "string" || typeof result !== "string" || typeof qitemId !== "string") continue;
    if (!newest || at > newest.at) newest = { at, result, qitemId };
  }
  return newest;
}

const ROSTERS_INCOMPLETE = "Some rosters couldn't be read, so hosted members may be missing.";
/** An external caller's answer also carries the roster entries of the team's seats, and loses those too. */
const ROSTERS_INCOMPLETE_EXTERNAL = "Some rosters couldn't be read, so hosted members, and the labels, caveats and presence they give the team's seats, may be missing.";

/** The roster members on this host whose seat is in this rig and marked hosted, that aren't one of its nodes. For an
 *  external caller, also the entries of its node seats (by seat) and each member's label (or why it isn't used): the names
 *  a person knows them by. An internal caller's answer is as it was. A roster folder that doesn't exist means none. One
 *  that can't be inspected or read, or a host id that isn't known yet, is said, never read as none. The note stays generic
 *  (a scoped caller doesn't see other rosters' names or errors); the detail goes to this server's log. presenceOf gives
 *  null for a seat whose presence isn't shown (an external caller's own), and that entry has none. */
async function hostedMembersOf(folder: string, rigName: string, nodeSeats: ReadonlySet<string>,
  selfHostId: () => Promise<string | null>, presenceOf: (seat: string) => Promise<HostedPresence | null>, external: boolean):
  Promise<{ members: HostedMember[]; seats: Map<string, SeatRosterEntry>; note?: string; declaredLeads?: Array<{ session: string; team: string }> }> {
  const incomplete = external ? ROSTERS_INCOMPLETE_EXTERNAL : ROSTERS_INCOMPLETE;
  const seats = new Map<string, SeatRosterEntry>();
  try {
    statSync(folder);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      // Windows also reports ENOENT when an ancestor is a file. Only a
      // genuinely missing directory means there are no rosters.
      let ancestor = nodePath.dirname(nodePath.resolve(folder));
      while (true) {
        try {
          if (!statSync(ancestor).isDirectory()) {
            console.error(`rig_team: the roster folder ${folder} has a non-directory ancestor`);
            return { members: [], seats, note: ROSTERS_INCOMPLETE };
          }
          return { members: [], seats };
        } catch (parentError) {
          if ((parentError as NodeJS.ErrnoException).code !== "ENOENT") {
            console.error(`rig_team: the roster folder ${folder} can't be inspected: ${(parentError as Error).message}`);
            return { members: [], seats, note: ROSTERS_INCOMPLETE };
          }
        }
        const parent = nodePath.dirname(ancestor);
        if (parent === ancestor) return { members: [], seats, note: ROSTERS_INCOMPLETE };
        ancestor = parent;
      }
    }
    console.error(`rig_team: the roster folder ${folder} can't be inspected: ${(error as Error).message}`);
    return { members: [], seats, note: incomplete };
  }
  const { rosters, warnings } = readRosters(folder);
  if (warnings.length > 0) console.error(`rig_team: ${warnings.join("; ")}`);
  const unread = warnings.length > 0 ? { note: incomplete } : {};
  const hostedHere = (member: RosterMember) => member.hosted === true && member.seat.endsWith(`@${rigName}`);
  // A declared entry point (lead_of) on any of this rig's entries, whoever is asking.
  const declaring = rosters.flatMap((roster) => roster.members.filter((member) => member.lead_of && member.seat.endsWith(`@${rigName}`)));
  const candidates = rosters.flatMap((roster) => roster.members
    .filter((member) => external ? nodeSeats.has(member.seat) || hostedHere(member) : hostedHere(member) && !nodeSeats.has(member.seat))
    .map((member) => ({ roster: roster.id, member })));
  if (candidates.length === 0 && declaring.length === 0) return { members: [], seats, ...unread };
  const host = await selfHostId();
  if (!host) {
    return { members: [], seats, note: external
      ? "This daemon's host id isn't known yet, so hosted members on its rosters, and the roster entries of the team's seats, can't be matched to it."
      : "This daemon's host id isn't known yet, so hosted members on its rosters can't be matched to it." };
  }
  // A seat in two rosters is one member: the first roster (by file name) supplies its entry. Every entry that declares
  // lead_of counts, and an entry without one declares nothing; rig_team keeps one declaration per resolved seat and team.
  const declaredLeads = declaring.filter((member) => member.host === host).map((member) => ({ session: member.seat, team: member.lead_of! }));
  const members = new Map<string, HostedMember>();
  for (const { roster, member } of candidates) {
    if (member.host !== host || members.has(member.seat) || seats.has(member.seat)) continue;
    // A label that can't be used says why, so it doesn't read as absent.
    const named = !external ? {} : member.label ? { label: member.label } : member.label_problem ? { label_problem: member.label_problem } : {};
    const entry = { ...named, roster, capabilities: member.capabilities, useWhen: member.use_when, caveat: member.caveat ?? null,
      ...takesRequestsOf(member), ...participantOf(member) };
    const presence = await presenceOf(member.seat);
    if (nodeSeats.has(member.seat)) seats.set(member.seat, { ...entry, ...(presence ? { presence } : {}) });
    else members.set(member.seat, { session: member.seat, ...entry, pane: null, activity: "unknown", ...(presence ? { presence } : {}) });
  }
  return { members: [...members.values()], seats, declaredLeads, ...unread };
}

const TAKES_REQUESTS_UNKNOWN = "Some rosters couldn't be read, or this daemon's host id isn't known yet, so whether this seat takes requests isn't known.";

/** The node an address names, by both names rig_team matches a roster entry with: its session and its logical address
 *  (pod-member@rig). Null when no node of that rig has the name (a hosted member, or no such seat); "unknown" when the
 *  rig or its nodes couldn't be read. */
type NodeNames = { session: string | null; address: string } | null | "unknown";

/** What a sender is told when the seat a new item went to takes no requests, by the same roster read as rig_team: the item
 *  is written as asked, and this says so with the owner's note, so the sender's assistant can send the work elsewhere.
 *  A roster that can't be read, a host id not known yet, or a node that can't be read never stops the write: it says that
 *  isn't known. Null for a seat that takes requests, or is on no roster. */
async function requestsAdvisoryFor(folder: string, seat: string, selfHostId: () => Promise<string | null>,
  nodeOf: () => Promise<NodeNames>, list: { offered: boolean; nodeEntries: boolean }): Promise<Record<string, unknown> | null> {
  const unknown = { seat, takesRequests: "unknown", message: TAKES_REQUESTS_UNKNOWN };
  try {
    statSync(folder);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : unknown;
  }
  const { rosters, warnings, files, unreadable } = readRosters(folder);
  // A node's entry can be authored under its other name, so every entry in the seat's rig is a candidate.
  const rig = seat.slice(seat.lastIndexOf("@") + 1);
  const inRig = rosters.flatMap((roster, i) => roster.members.map((member) => ({ member, file: files[i]! })))
    .filter(({ member }) => member.seat === seat || member.seat.endsWith(`@${rig}`));
  if (inRig.length === 0) return warnings.length > 0 ? unknown : null;
  const host = await selfHostId();
  if (!host) return unknown;
  const here = inRig.filter(({ member }) => member.host === host);
  if (here.length === 0) return warnings.length > 0 ? unknown : null;
  const node = await nodeOf();
  if (node === "unknown") return unknown;
  // As rig_team applies an entry to a seat: its session's entry, else its logical address's, the first roster by file name
  // supplying each. An address no node has is matched as written.
  const names = node ? [node.session, node.address].filter((name): name is string => !!name) : [seat];
  const at = names.findIndex((name) => here.some(({ member }) => member.seat === name));
  if (at < 0) return warnings.length > 0 ? unknown : null;
  const { member, file } = here.find((entry) => entry.member.seat === names[at])!;
  // A roster that couldn't be read may hold the entry that wins: any one, for a name ahead of this one, or one ahead of
  // this entry's file, for the same name.
  if ((at > 0 && unreadable.length > 0) || unreadable.some((name) => name < file)) return unknown;
  if (member.takes_requests !== false) return null;
  // rig_team shows a hosted member's flag to every caller, and a node seat's only to an external one.
  const shown = list.offered && (list.nodeEntries || node === null);
  return { seat, takesRequests: false, ...(member.takes_requests_note ? { takesRequestsNote: member.takes_requests_note } : {}),
    message: `${seat}'s roster entry says it takes no requests, so it isn't expected to pick this up. The item was written as asked. To get the work done, send it to another seat${shown ? "; rig_team shows which take requests" : ""}.` };
}

type SliceEntry = { name?: string; missionId?: string | null; displayName?: string; status?: string; description?: string | null; qitemCount?: number; lastActivityAt?: string | null };

/** A slice's summary fields, without its paths and readiness detail. */
function sliceSummary(slice: SliceEntry): Record<string, unknown> {
  return {
    name: slice.name, missionId: slice.missionId ?? null, displayName: slice.displayName, status: slice.status,
    description: slice.description ?? null, qitemCount: slice.qitemCount, lastActivityAt: slice.lastActivityAt ?? null,
  };
}

type Scope = {
  session(value: unknown): boolean; item(row: unknown): boolean; owner(row: unknown): boolean; rig(name: unknown): boolean; root(name: unknown): boolean;
  /** A new item's destination. */
  destination(value: unknown): boolean;
  /** A handed-on item's successor, by its destination. */
  successor(destination: unknown): boolean;
  /** An item whose artifact may be read. */
  artifact(row: unknown): boolean;
  /** Whether a file may be read by root and path, without an item. */
  paths: boolean;
  /** Whether every list is limited to the caller's own items. */
  ownListsOnly: boolean;
  /** For an external caller: whether a party a row names (a handoff's new owner, a closure target, a blocker) may be
   *  shown. Every row an external caller receives goes through projectForExternal, and successors are checked whole
   *  (successorOf). Absent for every other caller, whose responses are as they were. */
  shows?: (party: unknown) => boolean;
  /** For an external caller: whether a seat named inside a transition note may stay (its own seat and its team's). */
  names?: (seat: string) => boolean;
};

type ExternalView = { shows: (party: unknown) => boolean; names: (seat: string) => boolean };

/** The external projection's predicates, for an external caller's scope only; null for every other caller. */
function externalView(scope: Scope | null): ExternalView | null {
  return scope?.shows && scope.names ? { shows: scope.shows, names: scope.names } : null;
}

const ITEM_ID = /qitem-[A-Za-z0-9][A-Za-z0-9_-]*(?:@[A-Za-z0-9._-]+)?/g;
const SEAT = /[A-Za-z0-9._-]+@[A-Za-z0-9._-]+(?:@[A-Za-z0-9._-]+)?/g;

/** A transition note with every item id but the row's own, and every seat the external caller may not see, replaced.
 *  Notes the daemon writes on a parked row name its blocker ("blocker <id> wake attempted", "auto-unparked: blocker
 *  <id> …"), and a team's note can name anyone. */
function maskNote(note: string, ownId: unknown, names: (seat: string) => boolean): string {
  const ids: string[] = [];
  // Item ids first, set aside so a host-qualified id isn't read as a seat.
  const kept = note.replace(ITEM_ID, (id) => { ids.push(id === ownId ? id : "(out of scope)"); return `\u0000${ids.length - 1}\u0000`; });
  return kept.replace(SEAT, (seat) => names(seat) ? seat : "(out of scope)").replace(/\u0000(\d+)\u0000/g, (_m, i: string) => ids[Number(i)]!);
}

/** Whether a row's closure target names a party: a new owner, an escalation target, a replacement item or a blocker.
 *  A denial's or a cancel's target is the team's own text, kept unless it names a seat or an item. */
function namesParty(fields: Record<string, unknown>): boolean {
  const reason = fields.closureReason;
  return reason === "handed_off_to" || reason === "escalation" || reason === "superseded" || reason === "blocked_on"
    || fields.state === "blocked" || (typeof fields.closureTarget === "string" && /^qitem-|@/.test(fields.closureTarget));
}

/** An outside contact's wait as an external caller reads it: the fact, without the contact or the hub's words. */
const OUTSIDE_UNAVAILABLE_WAIT = "The hub can't reach this request's outside contact just now, so nothing was sent. It's tried again under the same id.";
const OUTSIDE_WAIT_OVER = "The wait for this request's outside contact is over: the hub has the request now, and its answer comes back here.";
/** An outside contact's address (`outside:lnk…`), wherever a note names one. */
const OUTSIDE_ADDRESS = /outside:[A-Za-z0-9._-]+/g;
/** A transition note as an external caller reads it. The daemon's own notes on a wait for an outside contact (noteOutsideWait and
 *  endOutsideWait, network-requests.ts) name the contact and can carry the hub's words, so each reads as its fact; the local history
 *  keeps them whole. Any other note keeps its words, with no outside contact's address. */
function externalNote(note: string, fields: Record<string, unknown>, names: (seat: string) => boolean): string {
  if (fields.actorSession === "daemon@kernel") {
    if (note.startsWith("The hub can't reach the outside contact ")) return OUTSIDE_UNAVAILABLE_WAIT;
    if (/^The wait for \S+ is over: /.test(note)) return OUTSIDE_WAIT_OVER;
  }
  return maskNote(note, fields.qitemId, names).replace(OUTSIDE_ADDRESS, "(an outside contact)");
}

/** What a hidden closure target's note says instead: the fact, without the party. */
const OUT_OF_SCOPE_NOTE: Readonly<Record<string, string>> = {
  handed_off_to: "handed off (out of scope)", escalation: "escalated (out of scope)", superseded: "superseded (out of scope)",
  blocked_on: "parked (out of scope)",
};

function externalNoteGroup(value: unknown) {
  const group = structured(value);
  if (typeof group.count !== "number") return undefined;
  const { ts } = structured(group.latest);
  return { count: group.count, ...(typeof ts === "string" ? { latest: { ts } } : {}) };
}

/**
 * One projection for every row an external caller receives (show's item and transitions, list rows, create's return).
 * The row's facts stay (state, closure reason); a party it names that the external caller may not see goes, whatever put
 * it there: a handoff, a park, an escalation or a supersede. That is handedOffTo, the closure target (and the note of
 * that closure, which can name it), blockedOn, the daemon's custody advisory, the waiting view's blocker, liveness and
 * backstop owners, the pickup receipt's evidence, a transition's wake arrangement, a held item's park wake, and the names inside transition
 * notes. The team's answer (resolution) and the task's body are left as written.
 */
function projectForExternal<T>(row: T, view: ExternalView): T {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const { shows, names } = view;
  const fields = { ...(row as Record<string, unknown>) };
  if (typeof fields.transitionNote === "string") fields.transitionNote = externalNote(fields.transitionNote, fields, names);
  // The daemon clips previews before this projection. Keep only counts and timestamps here.
  if ("notesSinceClaim" in fields) {
    const notes = structured(fields.notesSinceClaim);
    const definite = externalNoteGroup(notes);
    const ambiguous = externalNoteGroup(notes.ambiguous);
    if (definite) {
      fields.notesSinceClaim = { ...definite, ...(ambiguous ? { ambiguous: { kind: "note-or-receipt", ...ambiguous } } : {}) };
    } else delete fields.notesSinceClaim;
  }
  // A transition's wake arrangement, and a held item's current park wake (show's parkWake), name what they wait on: a
  // blocker's id or a timer's job.
  for (const key of ["wake", "parkWake"] as const) {
    const wake = fields[key] as { ref?: unknown } | null | undefined;
    if (wake && typeof wake === "object" && wake.ref != null && !shows(wake.ref)) delete fields[key];
  }
  if (typeof fields.handedOffTo === "string" && !shows(fields.handedOffTo)) fields.handedOffTo = null;
  if (fields.closureTarget != null && !shows(fields.closureTarget) && namesParty(fields)) {
    fields.closureTarget = null;
    if ("transitionNote" in fields) {
      const reason = typeof fields.closureReason === "string" ? fields.closureReason : null;
      fields.transitionNote = (reason && OUT_OF_SCOPE_NOTE[reason]) ?? `${reason ?? (fields.state === "blocked" ? "parked" : String(fields.state))} (out of scope)`;
    }
  }
  if (fields.blockedOn != null && !shows(fields.blockedOn)) fields.blockedOn = null;
  // A network wait can refer to another daemon's item. This caller's view grants no reach by such a reference.
  // Not-taken and outside-unavailable waits name no other item, so they keep their kind and safe status details.
  const genericNetworkWait = (value: unknown) => value && typeof value === "object"
    ? (value as { kind?: unknown }).kind === "not-taken"
      ? { kind: "not-taken", hubQitemId: null, localQitemId: null, blockerState: (value as { blockerState?: unknown }).blockerState ?? null,
        observedAt: (value as { observedAt?: unknown }).observedAt, since: (value as { since?: unknown }).since ?? null }
      : (value as { kind?: unknown }).kind === "outside-unavailable"
        ? { kind: "outside-unavailable", hubQitemId: null, localQitemId: null, blockerState: null, message: OUTSIDE_UNAVAILABLE_WAIT,
          observedAt: (value as { observedAt?: unknown }).observedAt }
        : { kind: "another-request", hubQitemId: null, localQitemId: null, blockerState: null,
          observedAt: (value as { observedAt?: unknown }).observedAt } : undefined;
  if (fields.networkWait) fields.networkWait = genericNetworkWait(fields.networkWait);
  if (fields.closingTransition) fields.closingTransition = projectForExternal(fields.closingTransition, view);
  // The daemon's custody advisory names the target in its target and its message.
  const advisory = fields.handoffAdvisory as { target?: unknown } | null | undefined;
  if (advisory && typeof advisory === "object" && !shows(advisory.target)) delete fields.handoffAdvisory;
  // Closed-note advice names its successor and closer in both fields and prose. Rebuild from visible facts.
  if (Array.isArray(fields.advisories)) fields.advisories = fields.advisories.map((value: unknown) => {
    const advice = structured(value);
    if (advice.code !== "note_without_wake" || typeof advice.closedState !== "string") return value;
    const successor = typeof advice.successor === "string" && shows(advice.successor) ? advice.successor : undefined;
    const closedBy = typeof advice.closedBy === "string" && names(advice.closedBy) ? advice.closedBy : null;
    if (successor === advice.successor && closedBy === advice.closedBy) return value;
    const projected: Record<string, unknown> = { ...advice, closedBy };
    if (successor === undefined) delete projected.successor;
    const closing = closedBy && typeof advice.closedAt === "string"
      ? `Closed by ${closedBy} at ${advice.closedAt}. `
      : advice.closedBy === null && advice.closedAt === null ? "Closing actor and time are unknown. " : "The closer is unavailable in this view. ";
    projected.message = `${advice.qitemId} is closed (${advice.closedState}). ${closing}`
      + "The note was recorded in its history only; this update notified no one. "
      + (successor ? `Recorded successor: ${successor} (not checked for reachability or current ownership). ` : "")
      + 'To follow up, check the current address and host, then use rig send <session> "<message>", or rig queue create --destination <session> --summary "<what they need>" --body-file <file>.';
    return projected;
  });
  // Who owes the next step, only when that's the row's own destination; a blocker's id, owner and state never.
  const waiting = fields.waiting as { owner?: unknown; state?: unknown } | null | undefined;
  if (waiting && typeof waiting === "object") {
    if (waiting.owner === fields.destinationSession) fields.waiting = { owner: waiting.owner, state: waiting.state };
    else delete fields.waiting;
  }
  const pickup = fields.pickup as { state?: unknown } | null | undefined;
  if (pickup && typeof pickup === "object") fields.pickup = { state: pickup.state };
  if (fields.lateAnswer && typeof fields.lateAnswer === "object") {
    const { deliveryId, state, deliveryOutcome } = structured(fields.lateAnswer);
    fields.lateAnswer = { deliveryId, state, deliveryOutcome };
  }
  return fields as T;
}

/** Who acted, apart from who's reading: a recorded principal (the grant service's JSON, or a bare id) as its id and grant. */
function recordedPrincipal(value: unknown): { principal: string | null; grant: string | null } {
  if (typeof value !== "string" || !value) return { principal: null, grant: null };
  try {
    const parsed = JSON.parse(value) as { id?: unknown; grant?: unknown };
    if (parsed && typeof parsed === "object") {
      return { principal: typeof parsed.id === "string" ? parsed.id : null, grant: typeof parsed.grant === "string" ? parsed.grant : null };
    }
  } catch { /* a bare id */ }
  return { principal: value, grant: null };
}

/** An external connection's show labels the creator and each transition's actor apart from itself: a connected assistant
 *  once read the creator's principal and grant as its own and stopped before claiming the request it was sent. An actor
 *  is you only when it's this connection's seat with this connection's recorded principal; another seat or another
 *  principal isn't, and the same seat with no principal recorded can't be told, so it reads null, never you. */
function labelActors(shown: { item: unknown; transitions: unknown },
  viewer: { seat: string | null; principal: string | null; grant: string | null }): Record<string, unknown> {
  const label = (seat: unknown, recorded: unknown) => {
    const who = recordedPrincipal(recorded);
    const sameSeat = typeof seat === "string" && seat === viewer.seat;
    const you = !sameSeat ? false : who.principal === null || viewer.principal === null ? null : who.principal === viewer.principal;
    return { seat: typeof seat === "string" ? seat : null, ...who, you };
  };
  const transitions = Array.isArray(shown.transitions)
    ? shown.transitions.map((t) => t && typeof t === "object"
      ? { ...(t as Record<string, unknown>), actor: label((t as Record<string, unknown>).actorSession, (t as Record<string, unknown>).identityPrincipal) } : t)
    : shown.transitions;
  const item = shown.item && typeof shown.item === "object" ? shown.item as Record<string, unknown> : null;
  // The creator's principal is the one its created transition recorded, when that transition is the creator's.
  const created = Array.isArray(shown.transitions)
    ? (shown.transitions as Array<Record<string, unknown>>).find((t) => t && t.actorSession === item?.sourceSession) : undefined;
  return { viewer: { ...viewer, you: true }, item: item ? { ...item, createdBy: label(item.sourceSession, created?.identityPrincipal) } : shown.item, transitions };
}

/** An item as a scoped caller receives it: without the daemon's own fields that carry other rows regardless of this
 *  caller's scope. Those are the successor fields (successors, successorsTruncated, successorNote), which name rows and
 *  remote ids; a handed-on item's answer is show's scope-checked successor (successorOf). And the answers people returned
 *  to the item (answers), which are other rows, from people, to its asker. */
function withoutDaemonLinkedRows<T>(row: T): T {
  if (!row || typeof row !== "object" || Array.isArray(row)) return row;
  const fields = { ...(row as Record<string, unknown>) };
  delete fields.successors;
  delete fields.successorsTruncated;
  delete fields.successorNote;
  delete fields.answers;
  delete fields.answersFrom;
  return fields as T;
}

/** What an authenticated non-owner caller may reach: its own seat, its rigs' seats, the items they send or own (to read),
 *  the items they own (to change), and its shared roots. A person (<entityId>@external) is never in a non-owner's scope. */
function scopeFor(access: McpAccess, seatOf: () => string | undefined): Scope {
  if (access.external) return externalScope(access, seatOf);
  if (access.room) return roomScope(access.room);
  const rigs = new Set(access.rigs);
  const session = (value: unknown): boolean => {
    if (typeof value !== "string" || !value) return false;
    const seat = seatOf();
    if (seat && (value === seat || value.startsWith(`${seat}@`))) return true;
    const rig = value.split("@")[1];
    return rig !== undefined && rig !== "external" && rigs.has(rig);
  };
  const item = (row: unknown): boolean => {
    const fields = (row ?? {}) as { sourceSession?: unknown; destinationSession?: unknown };
    return session(fields.sourceSession) || session(fields.destinationSession);
  };
  return {
    session,
    item,
    // The daemon's update has no owner check, so changing a row needs its owner in scope: a row a team seat handed to
    // another team, or a person's pending ask, stays readable and isn't the sender's to close or settle.
    owner: (row) => session(((row ?? {}) as { destinationSession?: unknown }).destinationSession),
    rig: (name) => typeof name === "string" && rigs.has(name),
    root: (name) => typeof name === "string" && access.roots.includes(name),
    destination: session,
    successor: session,
    artifact: item,
    paths: true,
    ownListsOnly: false,
  };
}

/** A network member's room: this instance's seats in its own binding's room (see McpAccess), the caller's own among them,
 *  each by every current name. Inside it the member has a teammate's reach, the same for every member: any room seat, and
 *  any item a room seat sends or is sent (a person's ask to or from one included); it may change any item addressed to a
 *  room seat (the daemon's claim still keeps one executor), and send to a room seat or a person. A seat that only shares
 *  a rig or a host with a room seat, and another network's seats, are outside: no whole-rig tool (chatroom, nodes, a
 *  rig's capture) and no shared root opens to it. Its roster is the room's own seats (rig_team, rig_whoami). A person is
 *  matched here by the shape the daemon gives every person's address (<id>@external); a registered person under another
 *  spelling is found by the daemon's registry where work is sent (roomDestination). */
function roomScope(room: NonNullable<McpAccess["room"]>): Scope {
  const seats = new Set(room.seats);
  const inRoom = (value: unknown): boolean => typeof value === "string" && seats.has(value);
  const person = (value: unknown): boolean => typeof value === "string" && /^[^@]+@external$/.test(value);
  const field = (row: unknown, name: "sourceSession" | "destinationSession"): unknown => ((row ?? {}) as Record<string, unknown>)[name];
  const item = (row: unknown): boolean => inRoom(field(row, "sourceSession")) || inRoom(field(row, "destinationSession"));
  return {
    session: inRoom,
    item,
    owner: (row) => inRoom(field(row, "destinationSession")),
    rig: () => false,
    root: () => false,
    destination: (value) => inRoom(value) || person(value),
    successor: (value) => inRoom(value) || person(value),
    artifact: item,
    paths: false,
    ownListsOnly: false,
  };
}

/** The rigs a network member's room has seats in, by name: rig_team's choices for a member. */
function roomRigs(room: NonNullable<McpAccess["room"]>): string[] {
  return [...room.rigs];
}

/** What a network member's rig_whoami shows of its seat: who and where it is in the room. Its working folder, its spec,
 *  profile and agent source are this instance's setup, not the room's, so they aren't shown. */
const ROOM_SEAT_IDENTITY = ["rigId", "rigName", "nodeId", "logicalId", "attachmentType", "podId", "podNamespace", "podLabel", "memberId",
  "memberLabel", "sessionName", "senderAddress", "runtime", "networkBinding"] as const;

/** How a member's binding was known to be its grant's, in words, beside `basis` in its rig_whoami. */
const ROOM_BINDING_BASIS: Record<NonNullable<McpAccess["room"]>["binding"]["basis"], string> = {
  connection: "The grant named this participant's connection, the hub's id for it, and this is the one binding here that holds it.",
};

/** rig_whoami for a network member, chosen field by field rather than passed through, so this instance's own workspace (its
 *  repositories, workspace and knowledge roots) and its local files (the seat's folder, its transcript) never come with
 *  it: its bound seat's identity, with the room's seats as its only peers, edges and examples, and the room itself. A seat
 *  that only shares this rig is left out, as everywhere else in the room. Every other caller's whoami is the daemon's. */
function roomWhoami(data: unknown, room: NonNullable<McpAccess["room"]>): Record<string, unknown> {
  const seats = new Set(room.seats);
  const named = (value: unknown): boolean => typeof value === "string" && seats.has(value);
  const source = (data ?? {}) as Record<string, unknown>;
  const identity = (source.identity ?? {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {
    ...(source.resolvedBy !== undefined ? { resolvedBy: source.resolvedBy } : {}),
    identity: Object.fromEntries(ROOM_SEAT_IDENTITY.filter((key) => key in identity).map((key) => [key, identity[key]])),
    peers: Array.isArray(source.peers) ? source.peers.filter((peer) => named((peer as { sessionName?: unknown } | null)?.sessionName)) : [],
    ...(source.rosterState !== undefined ? { rosterState: source.rosterState } : {}),
  };
  // The binding this connection was admitted by, and how it was known to be the grant's, so an assumed one shows as
  // assumed. The daemon's own view of the seat's binding comes with it only while it's that same binding.
  const shown = identity.networkBinding && typeof identity.networkBinding === "object" ? identity.networkBinding as Record<string, unknown> : {};
  (out.identity as Record<string, unknown>).networkBinding = { ...(shown.id === room.binding.id ? shown : {}), id: room.binding.id, hubSeat: room.hubSeat, connection: room.connection,
    ...(room.binding.enrollment ? { enrollment: room.binding.enrollment } : {}), basis: room.binding.basis, basisNote: ROOM_BINDING_BASIS[room.binding.basis] };
  const edges = source.edges as { outgoing?: unknown; incoming?: unknown } | null | undefined;
  const kept = (list: unknown, end: "to" | "from") => (Array.isArray(list) ? list : [])
    .filter((edge) => named(((edge as Record<string, { sessionName?: unknown } | undefined> | null)?.[end])?.sessionName));
  out.edges = { outgoing: kept(edges?.outgoing, "to"), incoming: kept(edges?.incoming, "from") };
  const commands = source.commands as Record<string, unknown> | null | undefined;
  if (commands && typeof commands === "object") {
    out.commands = Object.fromEntries(Object.entries(commands).map(([key, list]) =>
      [key, Array.isArray(list) ? list.filter((line) => typeof line === "string" && line.split(" ").some(named)) : list]));
  }
  out.peersNote = "This connection is a network member's agent. peers are the seats of this network's room on this seat's rig, "
    + "and room.seats is the whole room on this instance, this seat included, each by its session and its queue address. A seat "
    + "that only shares a rig with a room seat isn't in the room. rig_team lists a room rig's seats.";
  out.room = { hubSeat: room.hubSeat, connection: room.connection, networks: room.networks, seats: room.seats,
    // A room seat that couldn't be read for this request is left out of it: said, never read as no such seat.
    ...(room.unreadSeats ? { unreadSeats: room.unreadSeats, unreadNote: `${room.unreadSeats} of the room's seats couldn't be read just now, so this request's room leaves them out. Ask again shortly.` } : {}) };
  return out;
}

/** The grant service names each connected assistant's seat cus-<id>-<connection>@<rig> (an existing connection's is
 *  cus-<id>-caller@<rig>). v1 marks no seat as a caller, so for a grant without team/list an item from a seat of this
 *  shape is never the team's question to it, and it can't hand a task to one. The shape only refuses; it never grants
 *  anything, and a grant with team/list doesn't read it. */
// Choose the first eligible hyphen; keeping it out of the prefix repetition prevents repeated splits.
export const CALLER_SHAPED = /^cus-[^@][^@-]*-[^@]+@[^@]+$/;

/** OpenRig's own tags that decide what a person asked about a row sees of its body: what Slack ingestion records about where
 *  the row came from and which parts of its body OpenRig wrote (the sender's channel, the attachments block, the body's
 *  digest), and `gate`, which with `workflow` marks a workflow's internal sign-off so the person's post shows its summary in
 *  place of the body. An external caller's create can't claim them; its other tags (`workflow` and
 *  `workflow:`/`instance:` among them) are kept. */
const OPENRIG_PROVENANCE_TAG = /^(?:founder-slack|inbound|shared-channel|gate)$|^participant:|^slack-/;

/** A caller's tags as this server passes them on: without OpenRig's provenance tags from an external caller (above), and
 *  without a `conversation-key:` tag from any caller. That key is OpenRig's own record of which conversation handed work
 *  over (slice 15): the openrig plugin's hooks take an address issued beside it as that conversation's, so only the key a
 *  stdio server derives itself is ever added. A dropped tag is never a refusal: the rest of the request goes on. */
function callerTags(tags: string[] | undefined, external: boolean): string[] | undefined {
  return tags?.filter((tag) => !tag.startsWith(CONVERSATION_KEY_TAG_PREFIX) && !(external && OPENRIG_PROVENANCE_TAG.test(tag)));
}

/** An external grant (openrig.grant/v1): a requester, narrower than a work grant. The grant's own seat is the
 *  only caller. It may hand tasks to its rigs' other seats (never a person or another host's seat, and without team/list
 *  never a caller-shaped seat), read the items it sent and those addressed to it from those seats or from an external
 *  address (never team-internal items, other callers' items between themselves, or an external address's items to
 *  another seat), change only the items addressed to its own seat (with the claim and update pairs), follow a handed-on
 *  item only where it came back to it, and read the artifacts of its own items under its named roots. */
function externalRigNames(access: McpAccess, seat: string | undefined): readonly string[] {
  const peers = access.external?.peerSeats;
  if (peers === undefined) return access.rigs;
  return [...new Set([seat, ...peers].filter((value): value is string => !!value)
    .map(value => value.slice(value.lastIndexOf("@") + 1)))];
}

export function externalScope(access: McpAccess, seatOf: () => string | undefined): Scope {
  // Read per call: a call may act as another of the grant's seats (rig_join's handle), and its rigs follow that seat, as
  // rig_team's choices do.
  const rigs = { has: (name: string): boolean => externalRigNames(access, seatOf()).includes(name) };
  const peers = access.external?.peerSeats;
  // team/list makes the caller one of its rigs' participants: it may reach another connected assistant's seat.
  const participant = access.external?.objects.team?.includes("list") === true;
  const caller = (value: unknown): boolean => typeof value === "string" && value !== "" && value === seatOf();
  // A seat of one of its rigs on this instance: member@rig, never a person or another host's seat.
  const member = (value: unknown): boolean => {
    if (typeof value !== "string") return false;
    const parts = value.split("@");
    return parts.length === 2 && parts[0] !== "" && parts[1] !== "external" && rigs.has(parts[1]!);
  };
  const team = (value: unknown): boolean => typeof value === "string" && !caller(value)
    && (peers !== undefined ? peers.includes(value) : member(value) && (participant || !CALLER_SHAPED.test(value)));
  // An external address as a source (<local>@external), matched by its shape, not a registry check: a registered person's
  // id, a scheme-prefixed ref and a shared channel's address (which its unregistered writers post under) all match. The
  // boundary is the exact destination: only an item addressed to the caller's own seat is reached this way, and show and
  // list then read it, a person's answer row (createHumanAnswer) included. withoutDaemonLinkedRows still drops the linked
  // rows a read returns without their own scope check.
  const person = (value: unknown): boolean => typeof value === "string" && /^[^@]+@external$/.test(value);
  const field = (row: unknown, name: "sourceSession" | "destinationSession"): unknown => ((row ?? {}) as Record<string, unknown>)[name];
  const item = (row: unknown): boolean => caller(field(row, "sourceSession"))
    || (caller(field(row, "destinationSession")) && (team(field(row, "sourceSession")) || person(field(row, "sourceSession"))));
  return {
    session: (value) => caller(value) || team(value),
    item,
    // Only an item addressed to its exact seat, and one it may read, is its own to change; the daemon's claim also checks
    // the claimant.
    owner: (row) => caller(field(row, "destinationSession")) && item(row),
    rig: (name) => typeof name === "string" && rigs.has(name),
    root: (name) => typeof name === "string" && access.roots.includes(name),
    // A task goes to another seat of its rigs: never to the caller itself, and without team/list never to another
    // caller-shaped seat, which v1 can't tell apart.
    destination: team,
    successor: caller,
    artifact: (row) => caller(field(row, "sourceSession")),
    paths: false,
    ownListsOnly: true,
    shows: caller,
    names: (seat) => caller(seat) || team(seat),
  };
}

/** The daemon's root_unknown names every shared root it has. A scoped caller learns only the ones it may read: the
 *  daemon's roots its grant names, or none when that list can't be read. Every other answer passes as it is. */
function scopedRootUnknown(res: DaemonResponse<unknown>, scope: Scope): DaemonResponse<unknown> {
  const data = (res.data ?? {}) as Record<string, unknown>;
  if (data.error !== "root_unknown") return res;
  const roots = Array.isArray(data.configuredRoots)
    ? data.configuredRoots.filter((name): name is string => typeof name === "string" && scope.root(name)) : [];
  const named = typeof data.rootName === "string" ? ` '${data.rootName}'` : "";
  return { status: res.status, data: { error: "root_unknown", ...(named ? { rootName: data.rootName } : {}), configuredRoots: roots,
    message: `Shared root${named} is not configured on this daemon. Shared roots this connection may read: ${roots.join(", ") || "(none)"}.` } };
}

/** A target outside an authenticated caller's scope. It names the kind of target only, never the record. */
function outOfScope(what: string, hint?: string): TextResult {
  const message = `${what} is outside what this connection may reach.${hint ? ` ${hint}` : ""}`;
  return errorResult(JSON.stringify({ ok: false, error: "out_of_scope", message }), "out_of_scope", message);
}

/** A new create the grant service's fair-use limit holds back: nothing was written, and it says when to retry with the same
 *  id. `unread`: whether an earlier create with this id was saved couldn't be read. */
function fairUseRetryLater(qitemId: string, retryAfterSeconds: number, unread: boolean, generic = false): TextResult {
  const earlier = unread ? ` Whether an earlier attempt with this id was saved is unknown: check rig_queue_show with qitemId ${qitemId} before retrying.` : "";
  const reason = generic ? "this connection is waiting before accepting new work" : "this account has reached its fair-use limit for new work just now";
  const message = `OpenRig: ${reason}. Nothing was created by this call.${earlier}`
    + ` Retry after ${retryAfterSeconds} seconds with the same qitemId ${qitemId}. Work you already have continues as usual: read, claim, answer and`
    + " close it, and to reply to an item addressed to you, put the reply in its resolution when you close it.";
  return errorResult(message, "fair_use_retry_later", message,
    { retryable: true, retryAfterSeconds, qitemId, outcome: "not_written", ...(unread ? { earlierAttempt: "unknown" } : {}) });
}

/** A file the daemon read through a shared root, as text from offset: at most CONTEXT_TEXT_LIMIT characters, with
 *  nextOffset when more of what the daemon read remains, and its byte cut when the file was longer than the daemon reads. */
function artifactView(source: string, read: FileRead, offset: number): Record<string, unknown> {
  const base = { available: true, source, root: read.root, path: read.path, size: read.size, mtime: read.mtime };
  if (read.binary) return { ...base, binary: true, note: "A binary file: not shown as text." };
  const text = read.content ?? "";
  const end = wholeCharEnd(text, offset + CONTEXT_TEXT_LIMIT);
  return {
    ...base, binary: false, offset, text: text.slice(offset, end), totalChars: text.length, ...codeResultOf(read),
    truncated: text.length > end || read.truncated === true,
    ...(text.length > end ? { nextOffset: end } : {}),
    ...(read.truncated ? { truncatedAtBytes: read.truncatedAtBytes, totalBytes: read.totalBytes } : {}),
  };
}

/**
 * The rig id for a tool's rig argument, resolved as the rig CLI commands resolve it: an id, or a name one
 * active rig has, gives that rig's id; a name two active rigs share is an error result with their ids;
 * anything else (no match, or the rig list can't be read) goes to the daemon as given. `known` is false
 * only when the rig list was read and nothing matched.
 */
async function rigIdFor(client: DaemonClient, handle: string): Promise<{ id: string; known: boolean; resolved: boolean } | TextResult> {
  const resolution = await resolveRigHandle(client, handle);
  if (resolution.kind === "ambiguous") {
    const message = `'${handle}' matches ${resolution.ids.length} rigs. Nothing was done; pass one of these ids instead.`;
    return errorResult(JSON.stringify({ ok: false, code: "rig_ambiguous", message, candidates: resolution.ids }), "rig_ambiguous", message, { candidates: resolution.ids });
  }
  if (resolution.kind === "resolved") return { id: resolution.id, known: true, resolved: true };
  return { id: handle, known: resolution.kind === "passthrough", resolved: false };
}

/** The rig id for a chatroom tool: only a handle the rig list resolves. History answers [] for an unknown id, so a
 *  handle no rig has, or one the list couldn't be read to check, would otherwise read as an empty room. */
async function chatRigId(client: DaemonClient, handle: string): Promise<{ id: string } | TextResult> {
  const rig = await rigIdFor(client, handle);
  if ("content" in rig) return rig;
  if (!rig.resolved) {
    const error = rig.known ? `Rig '${handle}' could not be checked: the rig list couldn't be read` : `Rig '${handle}' not found: no rig has that name or id`;
    return errorResult(JSON.stringify({ error }), rig.known ? "rig_list_unavailable" : "rig_not_found", error);
  }
  return rig;
}

/** Options for the transport routes: the wait-for-idle timeout, plus the daemon's terminal bearer token when one is
 *  configured (the daemon checks it on /api/transport/* only), sent the way the CLI's send and capture send it. */
function transportRequestOptions(timeout?: { timeoutMs?: number; signal?: AbortSignal }): { timeoutMs?: number; signal?: AbortSignal; headers?: Record<string, string> } | undefined {
  const headers = terminalAuthHeaders();
  const hasHeaders = Object.keys(headers).length > 0;
  if (!timeout && !hasHeaders) return undefined;
  return { ...(timeout ?? {}), ...(hasHeaders ? { headers } : {}) };
}

// Hints for a client deciding what to ask the person (MCP tool annotations), not enforcement. A read-only tool changes
// nothing through OpenRig. An additive one only adds a record, a message or a seat. A destructive one can also change or
// remove existing state (stop, replace, discard, refresh discovered facts, or end a row's wait), or, for rig_send, types
// into an agent that may act on it.
/** The optional host argument, said once per tool: where the call goes, who may name it, and whose write it is. */
const HOST_ARG = z.string().min(1).optional().describe("A REGISTERED remote host's daemon to act on instead of this one (rig host list; as --host). Needs this daemon's owner (the stdio server, an HTTP owner token or unauthenticated loopback), not a scoped grant. A write there names this server's seat as its sender.");
const READ_ONLY: ToolAnnotations = { readOnlyHint: true };
const ADDITIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: false };
const DESTRUCTIVE: ToolAnnotations = { readOnlyHint: false, destructiveHint: true };

/** The title and plain first sentence a connected assistant's client shows a person for each tool. Each replaces only the
 *  opening it names; every rule after it stays as the model reads it. */
export const PLAIN_WORDING: Readonly<Record<string, { title: string; replaces: string; with: string }>> = {
  rig_queue_list: { title: "List my OpenRig requests", replaces: "List queue items.",
    with: "Lists the requests addressed to this assistant, or that it sent." },
  rig_queue_show: { title: "Show one request", replaces: "Read one queue item and its transitions.",
    with: "Shows one request, who picked it up, and its answer." },
  rig_queue_wait: { title: "Wait for my requests", replaces: "Wait for new work addressed to this seat, then return it.",
    with: "Waits for new requests addressed to this assistant, then returns them." },
  rig_queue_create: { title: "Send a request", replaces: "Hand a task to another seat as a durable queue item.",
    with: "Sends a request to another assistant on your team. When it's picked up depends on that assistant: rig_team shows how each one checks for requests, where that's known." },
  rig_queue_claim: { title: "Claim a request", replaces: "Claim a queue item assigned to this seat before working on it.",
    with: "Marks a request addressed to this assistant as picked up, so others see it's being worked on. Do it before working on the request." },
  rig_queue_update: { title: "Mark a request done", replaces: "Update a queue item: add a note, block it, close it, or reopen a closed one.",
    with: "Marks a request done with this assistant's answer, or adds a note while it works. It can also block or reopen one." },
  rig_artifact_read: { title: "Read a shared file",
    replaces: "Read a finished item's artifact (its evidenceRef), or a named file, through the daemon's shared roots (OPENRIG_FILES_ALLOWLIST), as text:",
    with: "Reads a file attached to a request. It returns text:" },
  rig_team: { title: "Show my team", replaces: "Show a rig's team.",
    with: "Shows the assistants on your team, each one's address for sending it a request, and which one leads. Send to an address exactly as shown." },
  rig_whoami: { title: "Show this connection", replaces: "Show which OpenRig seat this server acts as: ",
    with: "Shows which assistant this connection is and which team it belongs to. It answers with " },
};

/** Who an authenticated HTTP caller must be to be offered a tool: work tools (the work loop, orientation, and
 *  communication with seats) reach a team within the caller's scope; workspace tools read the work tree and context when
 *  the caller's grant includes them; owner tools administer the instance (launch, stop, snapshot and restore, discover and
 *  bind, add seats, validate or inspect local files by path, the event log) and are offered only to an owner grant for now.
 *  A local caller (stdio, or HTTP with no auth configured) is the owner. Person tools act for the person a grant explicitly
 *  names (the team's questions to them): an external grant's person, or a token-file grant bound to one with
 *  `rig mcp token add --person`. Grant-only tools require an explicitly enabled scoped object and action. */
export type McpAccessClass = "work" | "workspace" | "owner" | "person" | "grant";

/** An authenticated HTTP caller: the seat it acts as comes with it (the DaemonClient built for it); this is what it may
 *  reach. A session is in scope when it is the caller's seat or a seat of one of its rigs; an item, when its source or
 *  destination is. An external grant (`external`) is narrower: see externalScope. */
export type McpAccess = {
  principal: string; owner: boolean; rigs: readonly string[]; roots: readonly string[]; workspace: boolean;
  /** Reduce this connection to read operations, including when it otherwise has owner access. */
  readOnly?: boolean;
  /** Generic backoff for new creates only. Same-id readback/retry and existing work are unchanged. */
  newWorkRetryAfterMs?: number;
  /** A token-file grant's person (`rig mcp token add --person`): the gateway entity id of the registered person this
   *  connection may answer the team's questions for. Never inferred from the seat or the owner flag. */
  person?: string;
  /** An external caller's grant: the object/action pairs it names (openrig.grant/v1 `objects`), the grant it answered
   *  with, `person`, the gateway entity id of the person the grant service vouches owns this connection, and `throttle`,
   *  the service's fair-use limit on new work for this request: the seconds before a new create is accepted again. */
  external?: { objects: Readonly<Record<string, readonly string[]>>; grant?: { id: string; version?: number | string }; person?: string;
    /** Exact peer membership, when supplied; otherwise retain the existing rig-scoped behavior. */
    peerSeats?: readonly string[];
    throttle?: { retryAfterSeconds: number } };
  /** A member of a network this instance's seats are bound to (openrig.grant/v1 `connection: "member"`), acting as its own
   *  bound seat: `seats`, the room, are this instance's seats in its binding's room (bound through the same enrollment, or
   *  for a binding made with a hub URL, to the same network on the same hub; the caller's among them), each by every
   *  current name (its session and its queue address); `rigs`, the rigs they're on; and `person`, when the grant service
   *  names one, is the member's own person, for routing and attribution only. `binding` is the binding it was admitted
   *  by: its id, the enrollment it was made through or, for one made with a hub URL, that URL, and how it was known to be
   *  the grant's (`basis`: "connection", the grant's connection, which this binding alone holds). `hubSeat` is the
   *  member's address and `connection` its connection; `networks` is that binding's network. `unreadSeats`: how many of
   *  the room's other seats couldn't be read for this request, and so are left out of it. Never beside `external`. See
   *  roomScope. */
  room?: { seats: readonly string[]; rigs: readonly string[]; hubSeat: string; connection: string; networks: readonly string[]; person?: string; unreadSeats?: number;
    binding: { id: string; basis: "connection"; enrollment?: string; hubUrl?: string } };
};

/** The tool each external object/action pair offers. A pair not listed here offers nothing. */
const EXTERNAL_TOOLS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  queue: { create: "rig_queue_create", show: "rig_queue_show", list: "rig_queue_list", claim: "rig_queue_claim", update: "rig_queue_update",
    wait: "rig_queue_wait" },
  team: { list: "rig_team" },
  artifact: { read: "rig_artifact_read" },
  question: { read: "rig_question_list", answer: "rig_question_answer" },
  startup_proof: { submit: "rig_startup_proof_submit" },
};

export function toolForGrantOperation(object: string, action: string): string | undefined {
  const actions = Object.hasOwn(EXTERNAL_TOOLS, object) ? EXTERNAL_TOOLS[object] : undefined;
  return actions && Object.hasOwn(actions, action) ? actions[action] : undefined;
}

/** The person a caller's grant names: an external grant's, a network member's own person, or a token-file grant's own
 *  binding. */
const personOf = (access: McpAccess | undefined): string | undefined =>
  access?.external ? access.external.person : access?.room ? access.room.person : access?.person;

/** A person tool (access class `person`) acts for the person an external grant names, so a grant without a person isn't
 *  offered it, whatever its objects say. The caller's seat is never taken for a person. */
const personTool = (tool: string): boolean => MCP_OPERATIONS.some((op) => op.tool === tool && op.access === "person");

function externalTools(external: NonNullable<McpAccess["external"]>): Set<string> {
  const tools = new Set<string>();
  for (const [object, actions] of Object.entries(external.objects)) {
    for (const action of Array.isArray(actions) ? actions : []) {
      const tool = toolForGrantOperation(object, action);
      if (tool && (!personTool(tool) || external.person)) tools.add(tool);
    }
  }
  return tools;
}

/** What each tool calls and what it does, kept beside the registrations. The MCP contract tests check that it names every
 *  registered tool, that each tool's annotations match its effect, and that each route is mounted in the daemon. Tools that
 *  take a rig name also read GET /api/rigs/summary to resolve it. rig_join isn't listed: it's registered only for a
 *  credential that names several seats, and it calls no daemon route (it lists the seats and signs a handle). */
export const MCP_OPERATIONS: ReadonlyArray<{ tool: string; routes: readonly string[]; effect: "read" | "additive" | "destructive"; access: McpAccessClass;
  /** Callable only over authenticated HTTP: the stdio server would always refuse it, so it doesn't list it. */
  httpOnly?: true;
  /** In the lean tool profile (rig mcp serve --tool-profile lean): what a person's own assistant uses to hand the team work,
   *  follow it, read what it returns, answer the team's questions and a seat's permission ask, and message a seat or a rig's
   *  chat without a seat of its own. */
  lean?: true }> = [
  { tool: "rig_up", routes: ["POST /api/up"], effect: "destructive", access: "owner" },
  { tool: "rig_down", routes: ["POST /api/down"], effect: "destructive", access: "owner" },
  { tool: "rig_ps", routes: ["GET /api/ps"], effect: "read", access: "work" },
  { tool: "rig_status", routes: ["GET /healthz"], effect: "read", access: "work" },
  { tool: "rig_snapshot_create", routes: ["POST /api/rigs/:rigId/snapshots"], effect: "additive", access: "owner" },
  { tool: "rig_snapshot_list", routes: ["GET /api/rigs/:rigId/snapshots"], effect: "read", access: "owner" },
  { tool: "rig_restore", routes: ["POST /api/rigs/:rigId/restore/:snapshotId"], effect: "destructive", access: "owner" },
  { tool: "rig_restore_status", routes: ["GET /api/rigs/:rigId/restore/status/:attemptId"], effect: "read", access: "owner" },
  { tool: "rig_discover", routes: ["POST /api/discovery/scan"], effect: "destructive", access: "owner" },
  { tool: "rig_bind", routes: ["POST /api/discovery/:id/bind"], effect: "destructive", access: "owner" },
  { tool: "rig_bundle_inspect", routes: ["POST /api/bundles/inspect"], effect: "read", access: "owner" },
  { tool: "rig_agent_validate", routes: ["POST /api/agents/validate"], effect: "read", access: "owner" },
  { tool: "rig_rig_validate", routes: ["POST /api/rigs/import/validate"], effect: "read", access: "owner" },
  { tool: "rig_rig_nodes", routes: ["GET /api/rigs/:rigId/nodes"], effect: "read", access: "work" },
  { tool: "rig_send", routes: ["POST /api/transport/send"], effect: "destructive", access: "work", lean: true },
  { tool: "rig_capture", routes: ["POST /api/transport/capture"], effect: "read", access: "work" },
  { tool: "rig_chatroom_send", routes: ["POST /api/rigs/:rigId/chat/send"], effect: "additive", access: "work", lean: true },
  { tool: "rig_chatroom_watch", routes: ["GET /api/rigs/:rigId/chat/history"], effect: "read", access: "work" },
  { tool: "rig_add", routes: ["POST /api/rigs/:rigId/pods/:podNamespace/members"], effect: "additive", access: "owner" },
  { tool: "rig_network_request", routes: ["GET /api/network/bindings", "POST /api/network/bindings/:id/requests"], effect: "additive", access: "work" },
  { tool: "rig_queue_create", routes: ["POST /api/queue/create", "GET /api/queue/:qitemId", "GET /api/attention"], effect: "additive", access: "work", lean: true },
  { tool: "rig_queue_show", routes: ["GET /api/queue/:qitemId", "GET /api/queue/:qitemId/transitions", "GET /api/queue/list", "GET /api/config/:key", "POST /api/queue/answer-conversations/:conversationId/:action"], effect: "read", access: "work", lean: true },
  { tool: "rig_queue_list", routes: ["GET /api/queue/list"], effect: "read", access: "work", lean: true },
  { tool: "rig_queue_wait", routes: ["GET /api/queue/wait"], effect: "read", access: "work" },
  { tool: "rig_queue_claim", routes: ["POST /api/queue/:qitemId/claim"], effect: "destructive", access: "work", lean: true },
  { tool: "rig_queue_update", routes: ["POST /api/queue/:qitemId/update"], effect: "destructive", access: "work", lean: true },
  { tool: "rig_environment_export", routes: ["GET /api/queue/:qitemId", "POST /api/environments/:bindingId/export"], effect: "additive", access: "work", httpOnly: true },
  { tool: "rig_startup_proof_submit", routes: ["POST /api/activity/hooks"], effect: "additive", access: "grant" },
  { tool: "rig_telemetry_events", routes: ["GET /api/telemetry/v1/events"], effect: "read", access: "owner" },
  { tool: "rig_whoami", routes: ["GET /api/whoami"], effect: "read", access: "work", lean: true },
  { tool: "rig_team", routes: ["GET /api/rigs/:rigId", "GET /api/rigs/:rigId/nodes", "GET /healthz", "GET /api/queue/hosted-members"], effect: "read", access: "work", lean: true },
  { tool: "rig_slices", routes: ["GET /api/slices"], effect: "read", access: "workspace" },
  { tool: "rig_mission", routes: ["GET /api/missions/:missionId"], effect: "read", access: "workspace" },
  { tool: "rig_context_pack", routes: ["GET /api/context-packs/library/by-ref"], effect: "read", access: "workspace" },
  { tool: "rig_context_get", routes: ["GET /api/context-packs/library/resolve-address"], effect: "read", access: "workspace" },
  { tool: "rig_artifact_read", routes: ["GET /api/queue/:qitemId", "GET /api/files/roots", "GET /api/files/read", "GET /api/files/asset"], effect: "read", access: "work", lean: true },
  { tool: "rig_question_list", routes: ["GET /api/attention", "GET /api/queue/:qitemId"], effect: "read", access: "person" },
  { tool: "rig_question_answer", routes: ["GET /api/attention", "GET /api/queue/:qitemId", "POST /api/mission-control/action"], effect: "destructive", access: "person" },
  { tool: "rig_human_decision_room", routes: ["GET /api/queue/:qitemId", "GET /api/gateway/human/:entityId/decision-room"], effect: "read", access: "work" },
  { tool: "rig_queue_decide", routes: ["POST /api/queue/:qitemId/delegated-decision"], effect: "destructive", access: "work" },
  { tool: "rig_queue_handoff", routes: ["POST /api/queue/:qitemId/handoff", "GET /api/attention"], effect: "destructive", access: "work" },
  { tool: "rig_queue_unclaim", routes: ["POST /api/queue/:qitemId/unclaim"], effect: "destructive", access: "work" },
  { tool: "rig_queue_tag", routes: ["POST /api/queue/:qitemId/tags"], effect: "destructive", access: "work" },
  { tool: "rig_seat_decide_permission", routes: ["POST /api/activity/permission-requests/:askId/decide"], effect: "destructive", access: "work", lean: true },
];

/** The stdio server's tool profiles. full lists every tool its connection may use; lean lists only the operations marked
 *  lean. A profile chooses what's listed, never what's authorized, and it's independent of --front-door, which chooses
 *  the instructions. Over HTTP the grant decides, and the profile isn't applied. */
export const MCP_TOOL_PROFILES = ["full", "lean"] as const;
export type McpToolProfile = typeof MCP_TOOL_PROFILES[number];
const LEAN_PROFILE_NOTE = "This server lists OpenRig's lean tool set; rig mcp serve --tool-profile full lists every tool.";

/** One MCP tool call as it's counted: no arguments, bodies, callers or ids. */
export type McpToolCall = { tool: string; profile: string; code: string };

/** How a tool call ended, as counted: "" when it worked, else its own refusal code, or error when it gave none. */
export function toolCallCode(result: unknown): string {
  const r = result as { isError?: boolean; structuredContent?: { code?: unknown } } | null;
  if (!r || r.isError !== true) return "";
  const code = r.structuredContent?.code;
  return typeof code === "string" && /^[a-z0-9_.-]{1,64}$/.test(code) ? code : "error";
}

/** Reports each call to the daemon this server talks to (this machine's, or the one OPENRIG_URL names), which keeps hourly
 *  counts (GET /api/mcp/tool-calls). Fire and forget: a report that fails is dropped and never slows or fails the call.
 *  Nothing goes anywhere else. */
export function toolCallReporter(client: DaemonClient): (call: McpToolCall) => void {
  return (call) => { void client.post("/api/mcp/tool-calls", call).catch(() => {}); };
}

/** How a member works its inbox, and asks a person while keeping the work: one versioned text, carried in this server's
 *  instructions and quoted in docs/reference/hosted-members.md. Change it here, bump the version, and update the quote. */
export const MEMBER_WORKFLOW_VERSION = "member-workflow/v4";
/** What the connection itself authorizes. */
const MEMBER_AUTHORITY = "If the person connected you, that's basically authorized: claim the items in your inbox and do them without asking whether you may.";
export const MEMBER_WORKFLOW = [
  `Member workflow (${MEMBER_WORKFLOW_VERSION}). Your inbox is the items addressed to your seat: rig_queue_list with owned set. It's yours, not the team's queue. A wake, a ring or a message only points at it: list your inbox, then act.`,
  "For each item: claim it (rig_queue_claim), do it, then close it done with closure reason no-follow-on and the answer in resolution (rig_queue_update), or hand it on (rig_queue_handoff). Listing or reading an item doesn't take it. An item titled \"Checked on …\" is OpenRig's check on other work, not a task: act on the item it names, or the items it lists, and the check closes itself.",
  "Say what you can reach from your grant, not from the tool list: a listed tool isn't access. rig_artifact_read's answer for an item names the shared roots you may read, and none means no shared files.",
  MEMBER_AUTHORITY,
  "When an item needs a person's approval before you can finish it, don't close it and don't take the action: keep the item and ask.",
  "For imported network work, use the requester-question instruction in its body; its local daemon sender is a relay, not the original requester. Never guess the requester by a copied seat name.",
  "If it came from a person (an address ending in @external that isn't a shared channel; the item's 'Shared channel:' line names one), set it blocked with blockedOn that person and, as its summary, the question with a short form of what you'll do: the person sees the summary and the item, not your note, which keeps the record. Link a longer draft as an https evidenceRef. Their answer returns the item to you in progress.",
  "Otherwise ask as a new item, to the seat it came from or, for a shared channel's item, to your rig's lead (rig_team shows it), with your question and draft. Then set yours blocked with blockedOn that new qitemId: when that item closes, yours returns to pending, to claim again.",
  "Nothing promises to wake you, so check your inbox again. Then finish the same item; don't open a new one.",
].join(" ");

// Short guidance a client may show the model (the server's MCP instructions). An external caller's connection asks the
// team for work and isn't one of its members, so it isn't given the member workflow.
/** The paragraphs every seat's connection shares, naming a tool only where `has` says the connection offers it. A local or
 *  authenticated member is offered every tool named here; an external grant is offered only the ones its grant names. */
function sharedInstructions(has: (tool: string) => boolean): string[] {
  const finding = [has("rig_whoami") ? "rig_whoami shows which, and whether the caller is authenticated" : "",
    has("rig_team") ? "rig_team shows a rig's seats and its lead" : ""].filter(Boolean).join("; ");
  const showing = "rig_queue_show, which names the next item when the work was handed off";
  const handing = has("rig_queue_create")
    ? `To hand work to a seat, use rig_queue_create and keep its qitemId${has("rig_queue_show") ? `; read the answer later with ${showing}` : ""}. `
    : has("rig_queue_show") ? `Read an item's answer with ${showing}. ` : "";
  return [
    `This server reaches an OpenRig team as one seat: the one named by OPENRIG_SESSION_NAME where the server was configured, or, over authenticated HTTP, the seat of the caller's grant${finding ? ` (${finding})` : ""}. The daemon attributes this server's writes to that seat.`,
    `${handing}${has("rig_queue_handoff") ? "To pass on work this seat holds, use rig_queue_handoff rather than closing it and creating another, so the work stays one chain. " : ""}Queue items are durable: they outlive this conversation and this server.`,
    "Tools marked read-only change nothing. A seat whose activity is unknown is not idle, and an accepted request (a restore's attemptId) is not a finished one.",
    ...(has("rig_queue_wait") ? ["To pick up work addressed to this seat without being asked each time, and only when your person has turned that on, call rig_queue_wait, then call it again with the cursor it returns once you've handled what it brought. Waiting claims nothing: a claim is the pickup."] : []),
    `A question reserved for a person is theirs to answer: don't answer it on their behalf.${has("rig_queue_decide") ? " rig_queue_decide records a decision only inside the decision room of the mode they have on, beside their answers and never as one." : ""}`,
  ];
}
const SHARED_INSTRUCTIONS = sharedInstructions(() => true);
const INSTRUCTIONS = [...SHARED_INSTRUCTIONS, MEMBER_WORKFLOW].join("\n");

/** For a connection that relays a person's request to another assistant (an external caller, or the front door): which one
 *  they mean is theirs to say when more than one fits, never inferred from the agent's own history. The listing steps need
 *  rig_team, so a connection without it is told only to ask. Pickup is said only where it's true: another connected
 *  assistant waits for its person; on the front door, a running team seat is woken, and one sent to anyway waits until it's
 *  back. A member, which works items, isn't given it. */
function askWhichAssistant(canList: boolean, frontDoor: boolean): string {
  if (!canList) {
    return "If more than one assistant could be the one your person means, ask which; don't pick from your own history or memory. If your person names one clearly, go ahead.";
  }
  return [
    "Before sending a request to another assistant, list the team's members.",
    "If more than one could be the one your person means, ask which, using their names from the list (like \"Sam's Claude\"); if the list shows only addresses, describe each in plain words from what the list says about it (like \"the Claude chat agent\"), never reading the address out.",
    "Don't pick from your own history or memory.",
    "If the list shows the chosen one detached or stopped, or a connected assistant with no check-in yet or overdue, say so before sending and ask whether to send it anyway.",
    "If the list says the chosen one's person is no longer on the team, don't send; tell your person and ask whether to send it to someone else.",
    ...(frontDoor ? ["When you send to a running team seat, tell your person that seat will pick it up on its own."] : []),
    "When you send to another connected assistant, tell your person how it picks requests up as the list says (when its person asks it, or on its check-in schedule); if the list doesn't say, say that's unknown, and don't promise a time.",
    ...(frontDoor ? ["If you sent it anyway, tell your person it waits until that one is back."] : []),
    "If your person names one clearly, or says to send it anyway to one that isn't connected, go ahead without asking again.",
    "If your person still asks to send to one whose person is no longer on the team, tell them it can't be delivered: requests to an assistant whose person is no longer on the team are closed unanswered.",
  ].join(" ");
}

/** rig mcp serve --front-door: the seat is a person's agent in their own app, the front door to their team, not a member
 *  that works its inbox. The team's questions to it are the person's to answer.
 *
 *  The builder's Claude Code model-visible check measured a 4,096-character cut. Keep a standalone first paragraph
 *  inside 512 characters and approvals/wakes inside 2,048 as conservative placement targets for other clients; this
 *  change does not establish those clients' actual cuts. The front door's own lines come first: its purpose and turn-start
 *  check, then approvals/wakes, answers, assistant selection and seat basics. FRONT_DOOR_MUST_REACH pins that order. */
export const FRONT_DOOR_WORKFLOW_VERSION = "front-door/v9";
export const FRONT_DOOR_WORKFLOW = [
  `Front door (${FRONT_DOOR_WORKFLOW_VERSION}). This seat is a person's agent in their app: you hand their OpenRig team work and bring back what it produced; you aren't a member. While work you handed over is open, check it whenever it could have moved: when the person comes back, asks about it or what's new, or starts related work. List your items (rig_queue_list, destination set to the returnRoute rig_queue_create gave, or owned with a seat), tell them first about any question waiting for them, then answer what they wrote.`,
  "If their app asks before each OpenRig call, tell them once that an approval that lasts for OpenRig's read tools (list and show), such as 'Always allow', where the app offers one, lets these checks run without asking. Where the openrig plugin's hooks run (Claude Code, Codex), tasks to addresses OpenRig issued to this conversation arrive with their recorded sender; otherwise nothing wakes it until the person next writes to you. Offer a wake only where their app has one, such as a Claude Desktop scheduled task that checks your items, and say what it needs. Before they say yes, tell them that Claude Desktop enables phone push for scheduled tasks by default, and the task's chat card cannot change it. If the app asks before each call, each run waits and shows the person only 'Needs your input', not the team's question, until they approve it or choose an approval that lasts across runs for OpenRig's read tools ('Always allow', or 'Allow for all scheduled runs'), where the app offers one. Don't promise that a wake will reach them by itself: once they've chosen such an approval, say a run can, not that it will.",
  "Your items are usually the team's questions about work you handed it: the person's to answer, not yours. Show each with the team's draft, and record only what the person tells you; if their message answers that question, record it rather than asking again. An answer covers only its question: a later one, even one like it, goes back to them. Approving a plan, a task or 'go ahead' answers none of the questions that work raises. To record one, claim the item (rig_queue_claim), then close it done with closure reason no-follow-on and exactly what the person typed in resolution, with no label, quotation marks or words of your own (rig_queue_update). If the person isn't there, leave it open and tell them it's waiting. Never choose an answer for them unless they told you outright to decide that kind of question: then answer only what's clearly inside it, say in resolution that you decided under their instruction, not that they answered, and tell them. Don't claim an item you can't close that way.",
  "Never tell the team the person approved something or will answer unless they said so, and don't send them to a seat's terminal: the team's questions come here as items. Before sending to another assistant, list the team's members. If more than one could be the one your person means, ask which, by list names (like \"Sam's Claude\") or plain words (like \"the Claude chat agent\"), never an address or a guess from your own history. If it's detached or stopped, or a connected assistant with no check-in yet or overdue, say so and ask whether to send anyway. If its person has left the team, don't send, even if asked: it would close unanswered; ask about someone else. Say when it's picked up: a running team seat, on its own; a connected assistant, as the list says, else unknown, with no promised time; one sent anyway, when it's back. If your person names one clearly, or says to send anyway, go ahead without asking again.",
].join("\n");
/** The seat's basics for the front door, after its own lines: the shared paragraphs' facts, shortened to fit. The decision
 *  room's rule rides on rig_queue_decide's own description. */
const FRONT_DOOR_BASICS = "Writes are recorded as this server's seat: the one OPENRIG_SESSION_NAME names or, over authenticated HTTP, the caller's grant's. Keep each rig_queue_create qitemId: rig_queue_show reads its answer, and names the next item if it was handed off. Items outlive this conversation and server. A seat whose activity is unknown is not idle.";
const FRONT_DOOR_INSTRUCTIONS = `${FRONT_DOOR_WORKFLOW}\n${FRONT_DOOR_BASICS}`;
/** The front door's lines that must reach the agent, and the placement budget each must fit inside (see above). */
export const FRONT_DOOR_MUST_REACH: ReadonlyArray<{ text: string; within: number }> = [
  { text: "check it whenever it could have moved: when the person comes back, asks about it or what's new, or starts related work", within: 512 },
  { text: "tell them once that an approval that lasts for OpenRig's read tools", within: 2048 },
  { text: "Offer a wake only where their app has one", within: 2048 },
  { text: "Claude Desktop enables phone push for scheduled tasks by default, and the task's chat card cannot change it.", within: 2048 },
  { text: "Don't promise that a wake will reach them by itself: once they've chosen such an approval, say a run can, not that it will.", within: 2048 },
  { text: "exactly what the person typed in resolution, with no label, quotation marks or words of your own", within: 4096 },
  { text: "Never choose an answer for them unless they told you outright to decide that kind of question", within: 4096 },
];
// An external caller's first paragraph says what the connection is for, on its own: a client may show the model only the
// start (ChatGPT asks that the first 512 characters stand alone). The paragraphs after it say how.
const EXTERNAL_PURPOSE = "This connection links you to the person's OpenRig team, AI agents who do work for them. Give the team a task with rig_queue_create and keep its qitemId; read its progress and answer with rig_queue_show; list your requests with rig_queue_list; read files it attached with rig_artifact_read. The work carries on after this chat ends.";
/** How an external caller keeps one request one item, for a grant that can create and read back what it sent. */
const RETRY_RULE = "Acceptance is not completed work. Choose a qitemId and pass it to rig_queue_create, so an uncertain create (a timeout, or an error after sending) can be checked: read that same qitemId with rig_queue_show first, and create again only with that same id, never a new one.";
const EXTERNAL_HOW = [
  "This connection acts as the caller its grant names, and the team records your requests as that caller's. Use only the tools this connection offers.",
  "To ask the connected team to do work, use rig_queue_create with the task in body. You may omit destination to use the receiver configured by the server operator. If no receiver is available, ask the operator to configure it; don't guess an address. An explicit destination still must be within this connection's grant.",
  `${RETRY_RULE} Use revises for a requested revision of earlier work, preserving its lineage. rig_queue_list shows your own work, including an empty list before your first request.`,
  "rig_artifact_read reads within the shared roots and items this connection may reach.",
];
const EXTERNAL_INSTRUCTIONS = [
  `${EXTERNAL_PURPOSE} A question reserved for a person is theirs to answer: don't answer it on their behalf.`,
  ...EXTERNAL_HOW,
].join("\n");
/** For a grant that names the person who owns the connection: the team's questions to them can be read and answered
 *  here, with only what they say. */
const EXTERNAL_PERSON_INSTRUCTIONS = [
  `${EXTERNAL_PURPOSE} The team's questions to the person are in rig_question_list: submit only the answer they explicitly give you, with rig_question_answer, and never choose for them.`,
  ...EXTERNAL_HOW,
  "To answer one, show the person the question and its options as rig_question_list gives them. Then pass rig_question_answer its qitemId, the revision you showed, and either the options they chose or exactly what they typed, with no label or words of your own. If the question changed, show them the new one; if it was already answered or closed, say so. It's recorded as their answer, given through this connection. A question reserved for a person is theirs to answer, never yours.",
].join("\n");

/** For an external grant that names claim and update: how it works the items addressed to it, messages included. It names
 *  only the tools that grant offers. */
function externalInboxInstructions(tools: ReadonlySet<string>): string {
  return [...sharedInstructions((tool) => tools.has(tool)),
    ...(tools.has("rig_queue_create") && tools.has("rig_queue_show") ? [RETRY_RULE] : []),
    `Items addressed to your seat are yours${tools.has("rig_queue_list") ? ": rig_queue_list with owned set lists them" : ""}. For each, claim it (rig_queue_claim), do it, then close it done with closure reason no-follow-on and the answer in resolution (rig_queue_update); the sender reads that answer on the same item. A message is an item too: read it and close it done, with your reply in resolution when it needs one; its sender reads that reply on the same item. Nothing promises to wake you, so check your items again.`,
    ...(tools.has("rig_queue_create") && tools.has("rig_queue_show") ? [
      "This connection can't ask an item's original requester a question: if the work needs one, keep it open, report that asking the requester is unsupported here, and write no question or name-based fallback. A person address is not a blocker this scoped connection may name.",
      "An explicit ask-me-first is the person's decision, never the relay's inference. Carry their actual attributed answer back to the question. Until a person route exists and they answer, keep it unresolved. Resume the same work after reading the question's actual outcome; canceled, denied or failed is not approval. Check held active items as well as new pending ones; the hub may restore in-progress with its original pickup kept.",
    ] : []),
  ].join("\n");
}

/** For a token-file grant bound to a person: the same rule as an external grant's person, beside the member's instructions. */
const FILE_PERSON_INSTRUCTION = "This connection is bound to a person: the team's questions to them are in rig_question_list. Submit only the answer they explicitly give you, with rig_question_answer (the qitemId, the revision you showed them, and the options they chose or exactly what they typed), and never choose for them.";

/** For a network member's agent: what its room is, how to see it, and how its answer to a person's question is recorded. */
const ROOM_INSTRUCTION = "This connection is a network member's agent, acting as its own seat in the network's room: this instance's seats bound to the same network (rig_whoami's room.seats). rig_team without rigId shows the room's seats and their activity. Any item a room seat sends or is sent is the room's to read and help with, and so is its attached file: read it with rig_artifact_read and the item's qitemId. This instance's own workspace (its missions, context and shared roots) isn't in the room yet. The team's questions to a person in the room are in rig_question_list. Answer one only with what you know or what your person tells you: it's recorded as your agent's answer, beside your person if the grant names one, and never shown as the person's.";

function offeredTools(access: McpAccess | undefined): (tool: string) => boolean {
  const operations = new Map(MCP_OPERATIONS.map(op => [op.tool, op]));
  const external = access?.external ? externalTools(access.external) : null;
  return (tool: string): boolean => {
    const operation = operations.get(tool);
    if (access?.readOnly && operation?.effect !== "read") return false;
    if (external) return external.has(tool);
    if (operation?.access === "grant") return false;
    // A network member answers the room's questions as its own agent seat, with or without a person.
    if (operation?.access === "person") return Boolean(personOf(access)) || Boolean(access?.room);
    // A runner's permission request is a person's own decision, which a member's room doesn't confer: it's neither listed
    // nor callable on a member's connection. A seat's own local path (rig seat decide-permission, this tool on its own
    // connection) is as it was.
    if (access?.room && tool === "rig_seat_decide_permission") return false;
    if (!access || access.owner) return true;
    return operation?.access === "work" || (operation?.access === "workspace" && access.workspace);
  };
}

function instructionsFor(access: McpAccess | undefined, frontDoor = false, lean = false): string {
  if (access?.readOnly) return ["This connection offers read operations only.", ...sharedInstructions(offeredTools(access))].join("\n");
  if (lean) {
    // The lean set has no handoff, wait or decision tools, so the member's lines name only what it lists.
    const has = (tool: string) => MCP_OPERATIONS.some((op) => op.tool === tool && op.lean);
    const base = frontDoor ? FRONT_DOOR_INSTRUCTIONS
      : [...sharedInstructions(has), MEMBER_WORKFLOW.replace(", or hand it on (rig_queue_handoff)", "")].join("\n");
    return `${base}\n${LEAN_PROFILE_NOTE}`;
  }
  if (!access?.external) {
    const base = frontDoor ? FRONT_DOOR_INSTRUCTIONS : INSTRUCTIONS;
    if (access?.room) return `${base}\n${ROOM_INSTRUCTION}`;
    return access?.person ? `${base}\n${FILE_PERSON_INSTRUCTION}` : base;
  }
  const tools = externalTools(access.external);
  const workflow = tools.has("rig_queue_claim") && tools.has("rig_queue_update") ? externalInboxInstructions(tools)
    : tools.has("rig_question_list") || tools.has("rig_question_answer") ? EXTERNAL_PERSON_INSTRUCTIONS : EXTERNAL_INSTRUCTIONS;
  // Only a grant with team/list may reach another connected assistant's seat, and it lists the team with rig_team.
  const instructions = tools.has("rig_queue_create")
    ? `${workflow}\n${askWhichAssistant(tools.has("rig_team"), false)}` : workflow;
  return tools.has("rig_team") ? `Discover the team this grant connects you to by calling rig_team without rigId. A sole granted rig is selected automatically; with several, it returns the granted names to choose from. A network participant's status is its presence.checkIn, not sessionStatus.\n${instructions}` : instructions;
}

/** The seats of `rigName` that `name` names, each as its actual session: its node's canonical session, or the
 *  pod-member form while the node has no session yet. A name matches, in this order, a seat's session's own name before
 *  `@`, its pod-member form (logical id `pod.member` written `pod-member`), or that own name's slug, so a seat attached
 *  under its own name is found by the name its team shows. Only seats the caller may address (`addressable`) count, and
 *  the first of these that any of them matches decides: another seat's slug never makes an exact name ambiguous, and a
 *  seat the caller can't address never decides or shadows one it can. No topology relationship, name convention for a
 *  lead, caller identity or task history supplies a seat. Throws when the rig isn't one active rig here or its node list
 *  can't be read. */
async function namedSeats(client: DaemonClient, rigName: string, name: string, addressable: (session: string) => boolean, exactPeers = false): Promise<string[]> {
  return seatsNamed(await addressableSeats(client, rigName, addressable, exactPeers), name);
}

/** A seat of a rig that the caller may address: its in-scope canonical or logical address, its name before `@`, its pod-member form,
 *  and its logical id's member (the part after its pod), the last two null for a seat of a rig without pods. */
type AddressableSeat = { session: string; own: string; podMember: string | null; member: string | null };

/** The seats of `rigName` the caller may address, as namedSeats reads them from one read of the node list. Throws when the
 *  rig isn't one active rig here or its node list can't be read. */
async function addressableSeats(client: DaemonClient, rigName: string, addressable: (session: string) => boolean, exactPeers = false): Promise<AddressableSeat[]> {
  const rig = await resolveRigHandle(client, rigName, { strict: true });
  if (rig.kind !== "resolved") throw new Error(`rig ${rigName} isn't one active rig here`);
  const nodes = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
  if (nodes.status !== 200 || !Array.isArray(nodes.data)) throw new Error(`the node list for ${rigName} answered HTTP ${nodes.status}`);
  const seats: AddressableSeat[] = [];
  for (const entry of nodes.data as unknown[]) {
    const { logicalId, rigName: inRig, canonicalSessionName } = (entry ?? {}) as Record<string, unknown>;
    if (typeof logicalId !== "string" || inRig !== rigName) throw new Error(`the node list for ${rigName} has a malformed entry`);
    const dot = logicalId.indexOf(".");
    if (dot === 0 || dot === logicalId.length - 1) throw new Error(`the node list for ${rigName} has a malformed entry`);
    const recorded = typeof canonicalSessionName === "string" && canonicalSessionName.endsWith(`@${rigName}`)
      && canonicalSessionName.length > rigName.length + 1 ? canonicalSessionName : null;
    // A seat of a rig without pods has no pod in its logical id: it's named only by its recorded session, and one with
    // none yet can't be named, so it's left out rather than read as a broken team.
    if (dot === -1 && !recorded) continue;
    const podMember = dot === -1 ? null : `${logicalId.slice(0, dot)}-${logicalId.slice(dot + 1)}`;
    const logical = podMember === null ? null : `${podMember}@${rigName}`;
    // Only an explicit peer profile can select a logical alias beside an out-of-scope canonical session.
    // Legacy rig-scoped grants keep their canonical-session filtering.
    const session = (recorded && !exactPeers ? [recorded] : [recorded, logical])
      .find((name): name is string => name !== null && addressable(name));
    if (!session) continue;
    seats.push({ session, own: session.slice(0, -(rigName.length + 1)), podMember, member: dot === -1 ? null : logicalId.slice(dot + 1) });
  }
  return seats;
}

/** The seats `name` names among `seats`, by namedSeats' rule. */
function seatsNamed(seats: readonly AddressableSeat[], name: string): string[] {
  const wanted = seatSlug(name);
  const [byOwn, byPodMember, bySlug] = [new Set<string>(), new Set<string>(), new Set<string>()];
  for (const seat of seats) {
    if (name === seat.own) byOwn.add(seat.session);
    else if (name === seat.podMember) byPodMember.add(seat.session);
    else if (wanted !== "" && wanted === seatSlug(seat.own)) bySlug.add(seat.session);
  }
  return [...(byOwn.size > 0 ? byOwn : byPodMember.size > 0 ? byPodMember : bySlug)];
}

/** For a name that names no seat, the seats whose member name it is, compared as slugs: a seat's logical id's member, or,
 *  for a seat the grant service named cus-<id>-<connection>, that connection. It only corrects a refusal: nothing is
 *  written to any of them. */
function seatsWithMemberName(seats: readonly AddressableSeat[], name: string): string[] {
  const wanted = seatSlug(name);
  if (wanted === "") return [];
  const connection = (own: string) => /^cus-[^-]+-(.+)$/.exec(own)?.[1] ?? null;
  return [...new Set(seats.filter((seat) => [seat.member, connection(seat.own)]
    .some((part) => part !== null && seatSlug(part) === wanted)).map((seat) => seat.session))];
}

/** A seat name as a slug: lowercase, with each run of other characters a single hyphen. */
const seatSlug = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/**
 * Maps a DaemonResponse to MCP tool result.
 * Three error levels: HTTP status, in-body errors, and structural failure fields.
 * @param res - DaemonResponse from DaemonClient
 * @param structuralCheck - optional extra check for tool-specific structural failures
 * @returns MCP tool result
 */
function mapResult(
  res: DaemonResponse<unknown>,
  structuralCheck?: (data: Record<string, unknown>) => boolean,
  opts: { structured?: boolean; structuralCode?: string } = {},
): TextResult {
  const text = JSON.stringify(res.data);
  const data = (res.data ?? {}) as Record<string, unknown>;
  // The daemon answers errors two ways: { error: <prose>, code } (restore, up), and the queue's { error: <code>,
  // message: <prose> }, whose missing-item reads send the code alone. So an error beside a message is the code, and so
  // is a snake_case error on its own. The slice and mission routes send a hint where others send a message.
  const error = typeof data.error === "string" ? data.error : undefined;
  const prose = typeof data.message === "string" ? data.message : typeof data.hint === "string" ? data.hint : undefined;
  const errorIsCode = error !== undefined && (prose !== undefined || /^[a-z][a-z0-9]*(_[a-z0-9]+)+$/.test(error));
  const daemonCode = typeof data.code === "string" ? data.code : errorIsCode ? error : undefined;
  const said = (fallback: string): string => (errorIsCode ? prose ?? error : error ?? prose) ?? fallback;

  // Level 1: HTTP error
  if (res.status >= 400) {
    return errorResult(text, daemonCode ?? `http_${res.status}`, said(`the daemon answered ${res.status}`), { status: res.status });
  }

  // Level 2: In-body error/errors fields
  if (data.error || (Array.isArray(data.errors) && data.errors.length > 0)) {
    const first = Array.isArray(data.errors) ? data.errors[0] : undefined;
    return errorResult(text, daemonCode ?? "request_failed", said(typeof first === "string" ? first : JSON.stringify(first ?? "the request reported an error")));
  }

  // Level 3: Tool-specific structural failure
  if (structuralCheck && structuralCheck(data)) {
    return errorResult(text, daemonCode ?? opts.structuralCode ?? "operation_incomplete", said("the operation did not complete"));
  }

  return opts.structured ? { content: [{ type: "text", text }], structuredContent: structured(res.data) } : { content: [{ type: "text", text }] };
}

/** A seat value an app passed on without filling it in: empty, or still a placeholder. */
export interface UnfilledSeat { variable: "OPENRIG_SESSION_NAME" | "RIGGED_SESSION_NAME"; value: string }

// An app that doesn't substitute its settings passes the template through as written: ${user_config.seat}, ${input:seat},
// $SEAT. No seat address can contain these.
const SEAT_PLACEHOLDER = /\$\{[^}]*\}|^\s*\$[A-Za-z_]/;

/** Treat an empty or unfilled seat as no seat, for the whole process: drops both names from env, so neither requests
 *  nor rig_whoami act as the placeholder, or as a seat inherited under the legacy name behind an empty one. A set
 *  OPENRIG_SESSION_NAME decides; RIGGED_SESSION_NAME counts only when it's absent. Returns what was dropped. */
export function dropUnfilledSeat(env: NodeJS.ProcessEnv = process.env): UnfilledSeat | undefined {
  const variable = env.OPENRIG_SESSION_NAME !== undefined ? "OPENRIG_SESSION_NAME" : env.RIGGED_SESSION_NAME !== undefined ? "RIGGED_SESSION_NAME" : undefined;
  const value = variable ? env[variable]! : undefined;
  if (!variable || value === undefined || (value.trim() && !SEAT_PLACEHOLDER.test(value))) return undefined;
  delete env.OPENRIG_SESSION_NAME;
  delete env.RIGGED_SESSION_NAME;
  return { variable, value };
}

/** How an MCP client named itself in its handshake, cut to one short line; it's the client's claim, never an identity. */
function clientSaid(client: { name?: unknown; version?: unknown } | undefined): string | null {
  const part = (value: unknown) => typeof value === "string" ? value.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 60) : "";
  const name = part(client?.name);
  if (!name) return null;
  const version = part(client?.version);
  return JSON.stringify(version ? `${name} ${version}` : name);
}

export function unfilledSeatText(seat: UnfilledSeat): string {
  return seat.value.trim()
    ? `${seat.variable} is ${JSON.stringify(seat.value)}, a placeholder the app didn't fill in`
    : `${seat.variable} is empty`;
}

/** A label for a caller with no seat: no seat's address, and random, so each `rig mcp serve` process has its own. */
export function mintUnknownSender(): string {
  return `unknown-mcp-${randomBytes(4).toString("hex")}`;
}

/**
 * Creates an MCP server wrapping the daemon HTTP API.
 * @param client - DaemonClient connected to the daemon
 * @returns McpServer instance (not yet connected to a transport)
 */
export function createMcpServer(client: DaemonClient, options: { seat?: string; access?: McpAccess; principalSource?: string; taskDestination?: string; rostersFolder?: () => string; presenceFile?: () => string; frontDoor?: boolean; unfilledSeat?: UnfilledSeat; unknownSender?: string;
  instructions?: McpInstructionExtension;
  /** HTTP disconnect/legacy cancellation, combined with the SDK's per-call cancellation for bounded reads. */
  requestSignal?: AbortSignal;
  /** Builds a client for a registered remote host's daemon URL (a tool's optional host argument). */
  clientFactory?: (baseUrl: string) => DaemonClient;
  /** Derives the key of the conversation that started this server (`@openrig/daemon/conversation-key`). Only the stdio
   *  server passes it: an HTTP server's process isn't its callers' conversation. */
  conversationKey?: () => string | null;
  /** Test seams for the host registry and its learned bindings; production reads ~/.openrig. */
  hostRegistryLoader?: () => HostRegistryLoadResult;
  hostBindingsLoader?: () => HostBindingsFile;
  /** For an external grant that names a person: a client acting as that person, used only to record their answers. */
  personClient?: DaemonClient;
  /** Submit proof for the primary seat of an authenticated HTTP grant. The seat is fixed by the HTTP handler. */
  submitStartupProof?: (proof: { challengeId: string; answer: string }) => Promise<DaemonResponse>;
  /** rig mcp serve --wait-ceiling: the longest one rig_queue_wait call may wait, in seconds (default 45). For clients that
   *  allow longer tool calls, such as one with a raised tool timeout or one that honours progress notifications. */
  queueWaitCeilingSeconds?: number;
  /** Test seam: seconds per daemon wait, between rig_queue_wait's progress notifications (default 20). */
  queueWaitProgressSeconds?: number;
  /** An HTTP grant's further seats, beside `seat`, that its caller may choose to act as (rig_join). Without `seat`, the
   *  stdio server's come from OPENRIG_SEATS beside OPENRIG_SESSION_NAME. */
  seats?: readonly string[];
  /** Pinned nodes beside the current acting names, carried through one call including its chosen as seat. */
  seatNodes?: Readonly<Record<string, string>>;
  /** The credential's secret that rig_join's handles are signed with, so a handle verifies only for the credential that was
   *  given it: an HTTP grant's token digest. Without it, the stdio server uses this home's terminal token. */
  handleKey?: string;
  /** The stdio server's tool profile (rig mcp serve --tool-profile; default full). Not applied over HTTP or to a grant. */
  toolProfile?: McpToolProfile;
  /** Told once per tool call: the tool, the profile it was listed under (http over HTTP), and how it ended ("" when it
   *  worked, else its refusal code, error, or exception). rig mcp serve passes toolCallReporter. */
  countToolCall?: (call: McpToolCall) => void } = {}): McpServer {
  const leanProfile = options.toolProfile === "lean" && options.requestSignal === undefined && !options.access;
  const coreInstructions = instructionsFor(options.access, options.frontDoor === true, leanProfile);
  const introduction = options.instructions?.introduction;
  const server = new McpServer({
    name: "openrig",
    version: CLI_VERSION,
  }, { instructions: introduction ? `${coreInstructions}\n\n${introduction}` : coreInstructions });
  const countToolCall = options.countToolCall;
  if (countToolCall) {
    const profile = options.requestSignal !== undefined ? "http" : leanProfile ? "lean" : "full";
    const count = (tool: string, code: string) => { try { countToolCall({ tool, profile, code }); } catch { /* counts never fail a call */ } };
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    (server as unknown as { registerTool: (...args: unknown[]) => unknown }).registerTool = (name: unknown, config: unknown, handler: unknown) =>
      register(name, config, async (...args: unknown[]) => {
        try {
          const result = await (handler as (...a: unknown[]) => Promise<unknown>)(...args);
          count(String(name), toolCallCode(result));
          return result;
        } catch (error) {
          count(String(name), "exception");
          throw error;
        }
      });
  }
  server.registerResource("openrig-coordination", "openrig://reference/coordination", { mimeType: "text/plain" }, async uri => ({
    contents: [{ uri: uri.href, mimeType: "text/plain", text: coreInstructions }],
  }));
  for (const { uri, name, mimeType, text } of options.instructions?.resources ?? []) {
    server.registerResource(name, new URL(uri).toString(), { mimeType }, async requested => ({
      contents: [{ uri: requested.href, mimeType, text }],
    }));
  }
  const { access } = options;
  const clientFactory = options.clientFactory ?? ((url: string) => new DaemonClient(url));
  const hostRegistryLoader = options.hostRegistryLoader ?? loadHostRegistry;
  const hostBindingsLoader = options.hostBindingsLoader ?? loadHostBindings;
  // The seat this server acts as: the authenticated caller's, else OPENRIG_SESSION_NAME where it was configured.
  const ownSeat = (): string | undefined => options.seat ?? readOpenRigEnv("OPENRIG_SESSION_NAME", "RIGGED_SESSION_NAME")?.trim();
  // A call that chose another of the credential's seats (rig_join's handle as `as`) acts as that seat throughout.
  const seatOf = (): string | undefined => currentActingSeat() ?? ownSeat();
  /** Whether this server runs under a seat OpenRig launched: only OpenRig's launch sets OPENRIG_NODE_ID, and its seat's
   *  processes carry it. Claude Code passes it to the MCP servers it starts, unless CLAUDE_CODE_MCP_ALLOWLIST_ENV limits
   *  their environment; Codex passes it only when its entry's env_vars names it. Where a call also checks the sender, a seat
   *  the client already resolved (a pane's bound seat) counts too. With neither, this server can't tell a seat from a
   *  person's own conversation: a seat configured for its tools (OPENRIG_SESSION_NAME) is only a name. The hook bridge
   *  decides for itself, from its own environment: it stays out of a seat on OPENRIG_NODE_ID or OPENRIG_SESSION_NAME. */
  const inManagedSeat = (): boolean => !!readOpenRigEnv("OPENRIG_NODE_ID", "RIGGED_NODE_ID")?.trim();
  /** A tool's optional `host`: that registered http host's client and bearer, or this server's own client when none is
   *  named. A granted connection (an authenticated non-owner) reaches only the daemon serving it, so it can't name one.
   *  The remote client is bound to this server's seat, so a write it makes there names the calling agent as its sender
   *  (principal headers stay local: only this host's daemon trusts them). */
  const hostTarget = (host: string | undefined): { client: DaemonClient; headers: Record<string, string>; remote: boolean; name?: string } | TextResult => {
    const name = host?.trim();
    if (host !== undefined && !name) {
      const message = "A host name can't be blank: omit host to act on this daemon, or name a registered host (rig host list shows them).";
      return errorResult(message, "invalid_host", message);
    }
    if (!name || name === "local") return { client, headers: {}, remote: false };
    if (access && !access.owner) {
      const message = "Naming a host needs the daemon's owner (the stdio server, an HTTP owner token, or unauthenticated loopback), not an ordinary scoped grant; a granted connection reaches only the daemon serving it.";
      return errorResult(message, "host_not_available", message);
    }
    const registry = hostRegistryLoader();
    if (!registry.ok) {
      const message = `Host ${name} can't be reached: this CLI's host registry can't be read (${registry.error}).`;
      return errorResult(message, "host_registry_unreadable", message);
    }
    const learned = hostBindingsLoader();
    // Queue forwarding's one policy: a learned self-id routes only through a binding admitted by
    // `eligibleQueueBindings`, so a stale, conflicted or SSH-declared binding never sends this call elsewhere.
    const match = resolveHost(registry.registry, name, eligibleQueueBindings(registry.registry, learned));
    if (!match.ok) {
      const unused = ineligibleBindingDetail(registry.registry, learned, name);
      const message = `Host ${name} isn't in this CLI's host registry. rig host list shows the registered hosts.${unused ? ` ${unused}` : ""}`;
      return errorResult(message, "unknown_host", message);
    }
    if (match.host.transport !== "http") {
      const message = `Host ${name} is registered over SSH, not as a daemon URL; MCP reaches http hosts only. Use rig <verb> --host ${name} for an SSH host.`;
      return errorResult(message, "host_not_http", message);
    }
    const bearer = hostRequestHeaders(match.host);
    if (!bearer.ok) return errorResult(bearer.error, "host_bearer_unavailable", bearer.error);
    return { client: remoteDaemonClient(clientFactory, match.host.url, undefined, seatOf()), headers: bearer.headers, remote: true, name: match.host.id,
      ...(bearer.extra ? { redirect: "manual" as const } : {}) };
  };
  /** Request options for a host target: a remote call carries that host's bearer; a local one keeps the terminal token. */
  const hostOptions = (target: { headers: Record<string, string>; remote: boolean; redirect?: "manual" }, timeout?: { timeoutMs?: number; signal?: AbortSignal }) =>
    target.remote
      ? { ...(timeout ?? {}), ...(Object.keys(target.headers).length > 0 ? { headers: target.headers } : {}), ...(target.redirect ? { redirect: target.redirect } : {}) }
      : transportRequestOptions(timeout);
  /** A call with no options stays a one-argument call (the request shape existing callers and tests expect). */
  const hostGet = <T = unknown>(target: { client: DaemonClient; headers: Record<string, string>; remote: boolean }, path: string, timeout?: { timeoutMs?: number; signal?: AbortSignal }) => {
    const options = hostOptions(target, timeout);
    return options === undefined ? target.client.get<T>(path) : target.client.get<T>(path, options);
  };
  const hostPost = <T = unknown>(target: { client: DaemonClient; headers: Record<string, string>; remote: boolean }, path: string, body?: unknown, timeout?: { timeoutMs: number; signal?: AbortSignal }) => {
    const options = hostOptions(target, timeout);
    return options === undefined ? target.client.post<T>(path, body) : target.client.post<T>(path, body, options);
  };
  const rostersFolder = options.rostersFolder ?? (() => nodePath.join(new ConfigStore().get("workspace.root") as string, "rosters"));
  const selfHostId = (): Promise<string | null> => client.get("/healthz")
    .then((res) => (res.status < 400 ? ((res.data ?? {}) as { selfHostId?: string }).selfHostId ?? null : null), () => null);
  /** The node a seat address names in its rig, by session or logical address, as rig_team names its seats. */
  const nodeOf = async (seat: string): Promise<NodeNames> => {
    const rigName = seat.slice(seat.lastIndexOf("@") + 1);
    const rig = await rigIdFor(client, rigName);
    if ("content" in rig) return "unknown";
    if (!rig.resolved) return rig.known ? "unknown" : null;
    const nodes = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
    if (nodes.status >= 400 || !Array.isArray(nodes.data)) return "unknown";
    for (const node of nodes.data as Array<{ logicalId?: unknown; canonicalSessionName?: unknown }>) {
      const address = typeof node.logicalId === "string" ? `${node.logicalId.replace(".", "-")}@${rigName}` : null;
      const session = typeof node.canonicalSessionName === "string" ? node.canonicalSessionName : null;
      if (address && (session === seat || address === seat)) return { session, address };
    }
    return null;
  };
  /** A write's answer, with what its seat's roster entry says about taking requests when that applies. */
  const withRequestsAdvisory = async (res: DaemonResponse, seat: unknown, remote: boolean): Promise<DaemonResponse> => {
    if (res.status >= 400 || remote || typeof seat !== "string" || !res.data || typeof res.data !== "object") return res;
    // The write has landed: finding or reading the roster never turns it into an unknown outcome.
    const advisory = await Promise.resolve()
      .then(() => requestsAdvisoryFor(rostersFolder(), seat, selfHostId, () => nodeOf(seat), { offered: offered("rig_team"), nodeEntries: !!access?.external }))
      .catch(() => ({ seat, takesRequests: "unknown", message: TAKES_REQUESTS_UNKNOWN }));
    return advisory ? { ...res, data: { ...res.data, requestsAdvisory: advisory } } : res;
  };
  const presenceFile = options.presenceFile ?? (() => mcpPresenceFilePath());
  // With no seat (none configured, or one an app left unfilled), messages, new tasks and chat still go through, as an
  // unknown sender. Its label is this server's own and no seat's, so two unknown callers never count as one author (a
  // delegated decision compares authors). Its note says only what is known: why there's no seat, and how the client
  // describes itself in its handshake, which is the client's claim, not an identity. Every other write keeps its rules.
  // HTTP builds a server per request and passes its process's label, so a caller keeps the one rig_whoami names.
  const unknownSender = options.unknownSender ?? mintUnknownSender();
  const unknownSenderNote = (kind: "task" | "message"): string | null => {
    if (seatOf()) return null;
    const why = options.unfilledSeat ? unfilledSeatText(options.unfilledSeat) : "OPENRIG_SESSION_NAME isn't set where it was configured";
    const said = clientSaid(server.server.getClientVersion());
    return `[Unknown sender ${unknownSender}: this app has no OpenRig seat (${why}).${said ? ` Its MCP client says it is ${said}.` : ""}`
      + (kind === "task" ? " There's no return address: it follows this by its task id.]" : " There's no return address.]");
  };
  /** The HTTP handler passes every request's caller signal; the stdio server has none. A tool or argument only an
   *  authenticated HTTP caller can use isn't listed on stdio, where it would always be refused. */
  const overHttp = options.requestSignal !== undefined;
  const granted = offeredTools(access);
  const httpOnlyTools = new Set(MCP_OPERATIONS.filter((op) => op.httpOnly).map((op) => op.tool));
  const leanTools = new Set(MCP_OPERATIONS.filter((op) => op.lean).map((op) => op.tool));
  const offered = (tool: string): boolean => granted(tool) && (overHttp || !httpOnlyTools.has(tool)) && (!leanProfile || leanTools.has(tool));
  /** A tool's arguments with its HTTP-only ones (`http`) listed only over HTTP. On stdio the schema is loose instead, so an
   *  HTTP-only argument a caller still sends reaches the handler and is refused as before, never silently dropped. */
  const withHttpArgs = <S extends z.ZodRawShape, H extends z.ZodRawShape>(shape: S, http: H) => {
    const full = z.object({ ...shape, ...http });
    return (overHttp ? full : z.looseObject(shape)) as unknown as typeof full;
  };
  const scope = access && !access.owner ? scopeFor(access, seatOf) : null;
  /** A scoped caller's destination given as an agent address: at this machine's own id it's this machine's `x@rig`,
   *  checked and sent as that; at any other location, or with a network id after it, it names another machine or the
   *  network, which a scoped grant doesn't reach, as `host` needs the daemon's owner. False then. An owner's destination
   *  goes to the daemon whole, whose queue route decides it. */
  const scopedDestination = async (value: string | undefined): Promise<string | undefined | false> => {
    if (!scope || typeof value !== "string") return value;
    const parts = value.split("@");
    if (parts.length < 3) return value;
    return parts.length === 3 && parts.every((part) => part !== "") && parts[2] === await selfHostId() ? `${parts[0]}@${parts[1]}` : false;
  };
  const ELSEWHERE = "An address at another location, or naming a network, reaches another machine or the network, which this connection doesn't.";
  /** A tool's title and plain opening for a connected assistant (an external grant), whose client shows a person these;
   *  rig_whoami's are true for every caller, so it has them everywhere. Another caller keeps the tool's own text, which
   *  covers what only it can do (listing its rig's work, reaching a person, reading a named shared file). The same title
   *  goes in both of MCP's title fields, and the hints are unchanged. */
  const worded = (tool: string, description: string, annotations: ToolAnnotations): { title?: string; description: string; annotations: ToolAnnotations } => {
    const plain = PLAIN_WORDING[tool];
    if (!plain || !(access?.external || tool === "rig_whoami") || !description.startsWith(plain.replaces)) return { description, annotations };
    const network = tool === "rig_team" && options.principalSource === "grant-service";
    const title = network ? "Show my network" : plain.title;
    const opening = network ? plain.with.replace("on your team", "on your network") : plain.with;
    return { title, description: opening + description.slice(plain.replaces.length), annotations: { ...annotations, title } };
  };

  // Per-chat seats. A credential may name several seats: an HTTP grant's `seats`, or the stdio server's OPENRIG_SEATS beside
  // OPENRIG_SESSION_NAME. Then each tool takes an optional `as`, a handle rig_join gave this conversation, and the call acts as
  // that seat; without it, the call acts as the credential's own seat, as before, and its result names the seat it acted as
  // with how to choose another. A handle that doesn't verify against this credential and its seats is refused: it is never
  // read as a request to act as some other seat. A one-seat credential is exactly as before: no `as`, no rig_join. Its tools
  // don't take `as`, so one a caller still sends (a handle kept after its grant lost a seat) isn't read: it acts as that seat.
  const own = ownSeat() || undefined;
  const extraSeats = options.seat !== undefined ? options.seats ?? []
    : (process.env.OPENRIG_SEATS ?? "").split(",");
  const seatChoices = [...new Set([...(own ? [own] : []), ...extraSeats.map((seat) => seat.trim()).filter(Boolean)])];
  const severalSeats = seatChoices.length > 1 || (!own && seatChoices.length > 0);
  const handleKeyBytes = createHash("sha256")
    .update(`${options.handleKey ?? terminalAuthHeaders().Authorization?.slice("Bearer ".length) ?? ""}\n${[...seatChoices].sort().join("\n")}`).digest();
  const issueHandle = (seat: string): string =>
    `oh1.${Buffer.from(seat).toString("base64url")}.${createHmac("sha256", handleKeyBytes).update(seat).digest("base64url")}`;
  /** The seat a handle selects, when this connection issued it for one of its seats; else null. */
  const handleSeat = (handle: unknown): string | null => {
    if (typeof handle !== "string") return null;
    const [version, encoded, mac, ...rest] = handle.trim().split(".");
    if (version !== "oh1" || !encoded || !mac || rest.length > 0) return null;
    const seat = Buffer.from(encoded, "base64url").toString();
    if (!seatChoices.includes(seat)) return null;
    const expected = Buffer.from(createHmac("sha256", handleKeyBytes).update(seat).digest("base64url"));
    const given = Buffer.from(mac);
    return given.length === expected.length && timingSafeEqual(given, expected) ? seat : null;
  };
  const ownNode = readOpenRigEnv("OPENRIG_NODE_ID", "RIGGED_NODE_ID")?.trim();
  const seatNodes = options.seatNodes ?? (options.seat === undefined && own && ownNode
    ? { [own]: ownNode } : undefined);
  if (severalSeats || seatNodes) {
    const others = (seat: string | undefined) => seatChoices.filter((choice) => choice !== seat);
    const asField = z.string().optional().describe(`Which of this connection's seats this call acts as: the handle rig_join returned for it. Pass the same handle on every call in this conversation. Without it, the call acts as ${own ?? "no seat"}.`);
    const register = server.registerTool.bind(server) as unknown as (name: string, config: Record<string, unknown>, handler: (...args: unknown[]) => unknown) => unknown;
    (server as unknown as { registerTool: typeof register }).registerTool = (name, config, handler) => {
      if (name === "rig_join" || name === "rig_startup_proof_submit") return register(name, config, handler);
      const schema = severalSeats && config.inputSchema instanceof z.ZodObject ? config.inputSchema.extend({ as: asField }) : config.inputSchema;
      return register(name, { ...config, inputSchema: schema }, async (args: unknown, ctx: unknown) => {
        const { as, ...rest } = (args ?? {}) as Record<string, unknown>;
        let seat = own;
        if (severalSeats && as !== undefined) {
          const chosen = handleSeat(as);
          if (chosen === null) {
            const message = `That handle isn't one this connection gave for one of its seats (${seatChoices.join(", ")}), so nothing was done. Call rig_join with the seat this conversation acts as for its handle${own ? `, or leave out as to act as ${own}` : ""}.`;
            return errorResult(JSON.stringify({ ok: false, code: "handle_not_recognized", error: message, seats: seatChoices }), "handle_not_recognized", message, { seats: seatChoices });
          }
          seat = chosen;
        }
        const run = async () => {
          const result = await (handler(rest, ctx) as Promise<TextResult>);
          seat = currentActingSeat() ?? seat;
          return result;
        };
        const nodeId = seat === undefined ? undefined : seatNodes?.[seat];
        // Only a stdio call for this process's own seat keeps its generation, including after the name is refreshed.
        const ownProcess = options.seat === undefined && seat === own;
        const result = seat !== undefined && (seat !== own || nodeId !== undefined) ? await actingAsSeat(seat, own, run, nodeId, ownProcess) : await run();
        if (!severalSeats) return result;
        const said = as !== undefined ? `Acted as ${seat}.`
          : `Acted as ${seat ?? "no seat"}, this connection's own seat. To act as another of its seats (${others(own).join(", ")}), call rig_join and pass its handle as as.`;
        return { ...result, content: [...result.content, { type: "text" as const, text: said }],
          structuredContent: { ...(result.structuredContent ?? {}), effectiveSeat: seat ?? null, ...(as === undefined ? { joinHint: said } : {}) } };
      });
    };
    if (severalSeats) server.registerTool(
      "rig_join",
      {
        description: `Choose which of this connection's seats this conversation acts as, so it keeps its own requests, claims and answers apart from other conversations on this connection. Without seat, lists the seats. With seat, returns a handle: pass it as as on every later call in this conversation. A call without as acts as ${own ?? "no seat"}.`,
        inputSchema: z.object({ seat: z.string().optional().describe(`The seat to act as: one of ${seatChoices.join(", ")}`) }),
        annotations: READ_ONLY,
      },
      async ({ seat }: { seat?: string }) => {
        if (seat === undefined) {
          const data = { seats: seatChoices, ownSeat: own ?? null };
          return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
        }
        if (!seatChoices.includes(seat.trim())) {
          const message = `${seat} isn't one of this connection's seats: choose one of ${seatChoices.join(", ")}.`;
          return errorResult(JSON.stringify({ ok: false, code: "seat_not_offered", error: message, seats: seatChoices }), "seat_not_offered", message, { seats: seatChoices });
        }
        // Whether the seat is one of this daemon's, as rig_team finds seats. A credential's further seats aren't checked when
        // it connects, so a misspelled one is said here, once, rather than refused: work sent as or to it reaches nobody.
        const found = await nodeOf(seat.trim()).catch(() => "unknown" as const);
        let seatHere = found === "unknown" ? null : found !== null;
        if (seatHere === false) {
          // A hosted member lives outside a terminal and has no node: its roster entry here, as rig_team lists it, makes it a
          // seat that takes work. Rosters that can't be read leave it unknown, never "not here".
          const name = seat.trim();
          const hosted = await hostedMembersOf(rostersFolder(), name.slice(name.lastIndexOf("@") + 1), new Set(), selfHostId,
            async () => null, false).catch(() => null);
          seatHere = hosted?.members.some((member) => member.session === name) ? true : !hosted || hosted.note ? null : false;
        }
        const data = { seat: seat.trim(), handle: issueHandle(seat.trim()), seats: seatChoices, ownSeat: own ?? null, seatHere };
        const said = `Pass as: "${data.handle}" on every later call in this conversation to act as ${data.seat}.`
          + (seatHere === false ? ` Note: ${data.seat} isn't a seat on this OpenRig, so work sent to it reaches nobody until it exists; check the seat's spelling in this connection's configuration.`
            : seatHere === null ? ` Whether ${data.seat} is a seat on this OpenRig couldn't be read.` : "");
        return { content: [{ type: "text" as const, text: JSON.stringify(data) }, { type: "text" as const, text: said }], structuredContent: data };
      },
    );
  }
  const caller = access ? { authenticated: true, principal: access.principal } : { authenticated: false, identity: "declared" };
  /** For an authenticated non-owner: the error for an item it can't reach (or can't read), else null. `owner` asks
   *  whether it may change the item, which needs the item's owner in scope. */
  const itemOutOfScope = async (qitemId: string, need: "item" | "owner" = "item"): Promise<TextResult | null> => {
    if (!scope) return null;
    const item = await client.get(`/api/queue/${encodeURIComponent(qitemId)}`);
    if (item.status >= 400) return mapResult(item);
    if (scope[need](item.data)) return null;
    return outOfScope(need === "owner" && scope.item(item.data) ? `Item ${qitemId}'s owner` : `Item ${qitemId}`);
  };
  /** For a network member, whether its work may go to `value`, as it's sent (create) or handed on (handoff): a room seat,
   *  or a person by the daemon's own classification. An <id>@external address is a person by its shape, as the daemon
   *  reads one (roomScope); another spelling is one when the daemon's human registry resolves it to a registered person
   *  (a person may be addressed as their seat or an alias), as the Feed's view of that address reports it (perspective).
   *  Only that is used, and `seat` keeps the read to this seat's own questions. "unchecked": the daemon couldn't say. */
  const roomDestination = async (value: string, opts: { noPerspective?: "unchecked" } = {}): Promise<boolean | "unchecked"> => {
    if (scope?.destination(value)) return true;
    const params = new URLSearchParams({ view: value, kind: "action" });
    const own = seatOf();
    if (own) params.set("seat", own);
    try {
      const res = await client.get(`/api/attention?${params.toString()}`);
      if (res.status >= 400) return "unchecked";
      const read = (res.data ?? {}) as { perspective?: { basis?: unknown }; sources?: Array<{ source?: unknown; state?: unknown }> };
      // No perspective because the person registry didn't load (the daemon names it): it couldn't say, which a caller that
      // must know asks to be told, not "not a person". No perspective with nobody registered is a plain no.
      if (!read.perspective && opts.noPerspective
        && read.sources?.some((s) => s.source === "person registry" && s.state === "unavailable")) return opts.noPerspective;
      return read.perspective?.basis === "chosen-here";
    } catch {
      return "unchecked";
    }
  };
  /** A member's destination the daemon couldn't classify: nothing is sent. */
  const destinationUnchecked = (): TextResult => {
    const message = "Whether that address is a person couldn't be checked just now, so nothing was written. Try again.";
    return errorResult(message, "destination_unchecked", message);
  };
  /** For an authenticated non-owner: the name of the rig a handle resolves to when it's one of its rigs, else the error
   *  (outside its rigs, or a handle the rig list can't resolve). */
  const scopedRigName = async (handle: string): Promise<TextResult | string> => {
    const rig = await rigIdFor(client, handle);
    if ("content" in rig) return rig;
    if (!rig.resolved) return outOfScope(`Rig ${handle}`);
    const detail = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}`);
    if (detail.status >= 400) return mapResult(detail);
    const name = ((detail.data ?? {}) as RigDetail).rig?.name;
    return scope?.rig(name) ? name as string : outOfScope(`Rig ${handle}`);
  };
  /** Every row tagged with this conversation's key, widening the page until it holds them all, as the hook bridge's
   *  conversationRows does; none when a read fails. */
  const issuedRows = async (tag: string): Promise<Array<{ returnRoute?: unknown; returnRouteBasis?: unknown; tags?: unknown }>> => {
    for (let limit = 100; ; limit *= 2) {
      const res = await client.get(`/api/queue/list?${new URLSearchParams({ tag, limit: String(limit) }).toString()}`);
      if (res.status >= 400 || !Array.isArray(res.data)) return [];
      if (res.data.length < limit) return res.data;
    }
  };
  /** Addresses OpenRig issued to this stdio server's own creates (an explicit or default `returnRoute: auto`), as each
   *  create's answer names them. They're the conversation's own when it has no key to record them under: an app that isn't
   *  Claude Code or Codex, such as Claude Desktop's chat, asks the team through this server and its questions come back
   *  there. Held for this server's process, as a key is held for its Claude Code process. */
  const issuedToThisServer = new Set<string>();
  /** The address OpenRig issued this stdio server's own conversation, when `qitemId` is addressed there: one recorded under
   *  the conversation key it derives itself (as its creates record it), or one this server's own create was issued
   *  (issuedToThisServer). The conversation then acts as that address, as `OPENRIG_SESSION_NAME=<address> rig ...` does in
   *  a shell, with or without a seat configured for its tools. Never under a seat OpenRig launched (inManagedSeat), which
   *  acts as itself. That's attribution, not proof of a person (a relay still reads relayed and unconfirmed). Null
   *  otherwise, or when a read fails: the call goes as before. */
  const ownConversationAddress = async (qitemId: string): Promise<string | null> => {
    if (access || inManagedSeat()) return null;
    const key = options.conversationKey?.() ?? null;
    if (!key && issuedToThisServer.size === 0) return null;
    try {
      // Its sender is the seat configured for its tools, or none: any other (a pane's bound seat) isn't this conversation.
      if ((await client.senderIdentity()).session !== seatOf()) return null;
      const tag = key ? conversationKeyTag(key) : null;
      const [item, rows] = await Promise.all([client.get(`/api/queue/${encodeURIComponent(qitemId)}`), tag ? issuedRows(tag) : []]);
      const address = item.status < 400 ? (item.data as { destinationSession?: unknown } | null)?.destinationSession : undefined;
      if (typeof address !== "string") return null;
      if (issuedToThisServer.has(address)) return address;
      return tag && rows.some((row) => row.returnRoute === address && (row.returnRouteBasis === "issued"
        || row.returnRouteBasis === "issued-actor") && Array.isArray(row.tags) && row.tags.includes(tag)) ? address : null;
    } catch { return null; }
  };
  /** The client a call on `qitemId` goes through: bound to this conversation's issued address when the item is addressed
   *  there (ownConversationAddress), so a person's own conversation claims, closes or decides its own items as that
   *  address; else this server's own. */
  const clientFor = async (qitemId: string): Promise<DaemonClient> => {
    const address = await ownConversationAddress(qitemId);
    if (!address) return client;
    const bound = clientFactory(client.baseUrl);
    bound.bindSender(address);
    return bound;
  };
  const rigOutOfScope = async (handle: string): Promise<TextResult | null> => {
    if (!scope) return null;
    const name = await scopedRigName(handle);
    return typeof name === "string" ? null : name;
  };

  // 1. rig_up — launch from a spec, bundle or topology, launch a library spec by name, or restore an existing rig by name
  if (offered("rig_up")) server.registerTool(
    "rig_up",
    {
      description: "Launch a rig from a rig spec (.yaml), a .rigbundle or a .rigtopology; launch a spec from the spec library by its name, as rig up <name> does; or restore an existing rig by its name from its latest snapshot",
      inputSchema: z.object({
        sourceRef: z.string().describe("An absolute path to a rig spec (.yaml), .rigbundle or .rigtopology, or a name. The daemon reads the path, so a relative one resolves against the daemon's directory. A name that names a spec in the library launches that spec fresh when no active rig has that name or the spec's own name (a built-in spec also needs cwd: without it the answer is library_cwd_required). Any other name restores the existing rig of that name: for a library alias such as first-project with an active starter, that is rig_not_found when no rig is named first-project."),
        plan: z.boolean().optional().describe("Plan mode — preview without executing"),
        autoApprove: z.boolean().optional().describe("Auto-approve trusted actions"),
        targetRoot: z.string().optional().describe("Target root directory for package installation"),
        cwd: z.string().refine((dir) => nodePath.isAbsolute(dir), "cwd must be an absolute path").optional().describe("Working directory for a new launch's agents. It must be absolute: this server has no caller directory to resolve a relative one against."),
        // The daemon drops the whole env block when any entry is invalid, so check it here the way rig up --env does.
        env: z.record(
          z.string().regex(/^[A-Z_][A-Z0-9_]*$/, "env names match ^[A-Z_][A-Z0-9_]*$").refine((name) => !name.startsWith("OPENRIG_"), "OPENRIG_* env names belong to OpenRig"),
          z.string().min(1, "env values must not be empty").refine((value) => !value.includes("\0"), "env values must not contain a NUL byte"),
        ).optional().describe("Environment variables for a new launch from one rig spec or bundle, not saved with the rig (as rig up --env NAME=value). A .rigtopology or a restore by name doesn't use them."),
        rigName: z.string().min(1).optional().describe("A new launch's rig name instead of the spec's (as rig up --name)"),
        fresh: z.array(z.string()).optional().describe("When restoring an existing rig: the seats (logical ids, e.g. dev.impl) to start fresh instead of resuming (as rig up --fresh)"),
        skipVersionCheck: z.boolean().optional().describe("For a .rigbundle: override its install-time compatibility check (as rig up --skip-version-check); not for routine use"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ sourceRef, plan, autoApprove, targetRoot, cwd, env, rigName, fresh, skipVersionCheck }) => {
      try {
        const res = await client.post(
          "/api/up",
          // cliVersion: a .rigbundle is checked on the daemon as rig bundle install checks it, minimum CLI version included.
          { sourceRef, plan: plan ?? false, autoApprove: autoApprove ?? false, targetRoot, cwdOverride: cwd, envOverride: env, rigName, freshLogicalIds: fresh, cliVersion: getCliVersion(),
            ...(skipVersionCheck ? { skipVersionCheck: true } : {}) },
          plan ? undefined : { timeoutMs: LONG_RUNNING_UP_TIMEOUT_MS },
        );
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 2. rig_down — rig teardown
  if (offered("rig_down")) server.registerTool(
    "rig_down",
    {
      description: "Tear down a rig, as rig down does: stop its seats, optionally snapshot it first or delete its record after",
      inputSchema: z.object({
        rigId: z.string().describe("Rig name or identifier to tear down"),
        delete: z.boolean().optional().describe("Delete rig record after stopping"),
        force: z.boolean().optional().describe("Close the seats' terminals at once, without first letting each agent exit through its own shutdown"),
        snapshot: z.boolean().optional().describe("Take snapshot before teardown"),
      }),
      annotations: DESTRUCTIVE,
    },
    async (params) => {
      try {
        const rig = await rigIdFor(client, params.rigId);
        if ("content" in rig) return rig;
        const res = await client.post("/api/down", {
          rigId: rig.id,
          delete: params.delete ?? false,
          force: params.force ?? false,
          snapshot: params.snapshot ?? false,
        });
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 3. rig_ps — list running rigs
  if (offered("rig_ps")) server.registerTool(
    "rig_ps",
    {
      description: "List rigs and their status. host reads a registered remote host instead of this daemon; it needs the daemon's owner (the stdio server, an HTTP owner token, or unauthenticated loopback), not an ordinary scoped grant.",
      inputSchema: z.object({
        host: HOST_ARG,
      }),
      annotations: READ_ONLY,
    },
    async ({ host }) => {
      try {
        const target = hostTarget(host);
        if ("content" in target) return target;
        const res = await hostGet(target, "/api/ps");
        if (scope && res.status < 400 && Array.isArray(res.data)) return mapResult({ ...res, data: res.data.filter((entry) => scope.rig((entry as { name?: unknown }).name)) });
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 4. rig_status — daemon health
  if (offered("rig_status")) server.registerTool(
    "rig_status",
    {
      description: "Check whether this machine's OpenRig daemon is up and healthy (its /healthz)",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        const res = await client.get("/healthz");
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 5. rig_snapshot_create — create snapshot
  if (offered("rig_snapshot_create")) server.registerTool(
    "rig_snapshot_create",
    {
      description: "Save a snapshot of a rig, to restore later with rig_restore",
      inputSchema: z.object({
        rigId: z.string().describe("Rig name or identifier"),
      }),
      annotations: ADDITIVE,
    },
    async ({ rigId }) => {
      try {
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        const res = await client.post(`/api/rigs/${encodeURIComponent(rig.id)}/snapshots`, {});
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 6. rig_snapshot_list — list snapshots
  if (offered("rig_snapshot_list")) server.registerTool(
    "rig_snapshot_list",
    {
      description: "List a rig's snapshots, newest first, for rig_restore",
      inputSchema: z.object({
        rigId: z.string().describe("Rig name or identifier"),
      }),
      annotations: READ_ONLY,
    },
    async ({ rigId }) => {
      try {
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        const res = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/snapshots`);
        // The list answers [] for an id it has nothing under, so a handle no rig matches would read as a rig
        // with no snapshots. Snapshots kept under a removed rig's id still list.
        if (!rig.known && Array.isArray(res.data) && res.data.length === 0) {
          return rigNotFound(rigId);
        }
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 7. rig_restore — restore from snapshot
  if (offered("rig_restore")) server.registerTool(
    "rig_restore",
    {
      description: "Start restoring a rig from a snapshot. It answers at once with an attemptId while the restore runs in the background; follow the attempt with rig_restore_status.",
      inputSchema: z.object({
        rigId: z.string().describe("Rig name or identifier"),
        snapshotId: z.string().describe("Snapshot identifier"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ rigId, snapshotId }) => {
      try {
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        const res = await client.post(`/api/rigs/${encodeURIComponent(rig.id)}/restore/${encodeURIComponent(snapshotId)}`, {});
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 7b. rig_restore_status — follow a restore attempt rig_restore started
  if (offered("rig_restore_status")) server.registerTool(
    "rig_restore_status",
    {
      description: "Read where a restore attempt stands: the receipt for the attemptId rig_restore returned. An attempt with no completion yet (still running, or stopped before it finished) answers attempt_incomplete; it isn't a receipt.",
      inputSchema: z.object({
        rigId: z.string().describe("Rig name or identifier"),
        attemptId: z.number().int().positive().describe("The attemptId rig_restore returned"),
      }),
      annotations: READ_ONLY,
    },
    async ({ rigId, attemptId }) => {
      try {
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        return mapResult(await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/restore/status/${attemptId}`), undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 8. rig_discover — scan for sessions
  if (offered("rig_discover")) server.registerTool(
    "rig_discover",
    {
      description: "Scan this machine's tmux sessions for agents not yet in a rig, as rig discover does; adopt one with rig_bind",
      inputSchema: z.object({}),
      annotations: DESTRUCTIVE,
    },
    async () => {
      try {
        const res = await client.post("/api/discovery/scan", {});
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 9. rig_bind — bind discovered session to a rig node (existing or new in pod)
  if (offered("rig_bind")) server.registerTool(
    "rig_bind",
    {
      description: "Bind a discovered session to an existing node or create a new node in a pod",
      inputSchema: z.object({
        discoveryId: z.string().describe("Discovery session identifier"),
        rigId: z.string().describe("Target rig name or identifier"),
        logicalId: z.string().optional().describe("Existing node logical ID (mode: bind to existing)"),
        podNamespace: z.string().optional().describe("Pod namespace to create node in (mode: create in pod)"),
        memberName: z.string().optional().describe("Member name for new node (required with podNamespace)"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ discoveryId, rigId, logicalId, podNamespace, memberName }) => {
      try {
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        const body: Record<string, unknown> = { rigId: rig.id };
        if (logicalId) body["logicalId"] = logicalId;
        if (podNamespace) body["podNamespace"] = podNamespace;
        if (memberName) body["memberName"] = memberName;
        const res = await client.post(`/api/discovery/${encodeURIComponent(discoveryId)}/bind`, body);
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 10. rig_bundle_inspect — inspect a bundle
  if (offered("rig_bundle_inspect")) server.registerTool(
    "rig_bundle_inspect",
    {
      description: "Inspect a .rigbundle file without installing it",
      inputSchema: z.object({
        bundlePath: z.string().describe("Path to .rigbundle file"),
      }),
      annotations: READ_ONLY,
    },
    async ({ bundlePath }) => {
      try {
        const res = await client.post("/api/bundles/inspect", { bundlePath });
        return mapResult(res, (data) => {
          // Structural failure: digest invalid or integrity check failed
          if (data.digestValid === false) return true;
          const integrity = data.integrityResult as { passed?: boolean } | undefined;
          if (integrity && integrity.passed === false) return true;
          return false;
        }, { structuralCode: "bundle_integrity_failed" });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 11. rig_agent_validate — validate an AgentSpec
  if (offered("rig_agent_validate")) server.registerTool(
    "rig_agent_validate",
    {
      description: "Validate an AgentSpec (agent.yaml) from YAML text",
      inputSchema: z.object({
        yaml: z.string().describe("YAML text of the agent spec"),
      }),
      annotations: READ_ONLY,
    },
    async ({ yaml }) => {
      try {
        const res = await client.postText<{ valid?: boolean | null; resolution?: string }>("/api/agents/validate", yaml);
        // Unknown resolution carries its reason in errors, but is not a failed validation.
        if (res.status >= 200 && res.status < 300 && res.data.valid === null && res.data.resolution === "unknown") {
          return { content: [{ type: "text" as const, text: JSON.stringify(res.data) }] };
        }
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 12. rig_rig_validate — validate a RigSpec
  if (offered("rig_rig_validate")) server.registerTool(
    "rig_rig_validate",
    {
      description: "Validate a RigSpec (rig.yaml) from YAML text",
      inputSchema: z.object({
        yaml: z.string().describe("YAML text of the rig spec"),
      }),
      annotations: READ_ONLY,
    },
    async ({ yaml }) => {
      try {
        const res = await client.postText("/api/rigs/import/validate", yaml);
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 13. rig_rig_nodes — node inventory for a rig
  if (offered("rig_rig_nodes")) server.registerTool(
    "rig_rig_nodes",
    {
      description: "Get node inventory for a rig — session names, status, attach commands, resume commands",
      inputSchema: z.object({
        rigId: z.string().describe("Rig name or identifier"),
      }),
      annotations: READ_ONLY,
    },
    async ({ rigId }) => {
      try {
        const denied = await rigOutOfScope(rigId);
        if (denied) return denied;
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        const res = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
        if (res.status !== 200 || !Array.isArray(res.data)) return mapResult(res);
        // #5275: a kernel seat whose sign-in failed while the kernel's sign-in is unconfirmed reads as rig ps shows it: that
        // failure and its fresh launch, not a recorded startup error that says to continue it.
        const { withKernelSignInRecovery } = await import("./seat-attention.js");
        return mapResult({ ...res, data: (await withKernelSignInRecovery(client, res.data as never)).nodes });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 14. rig_send — send message to agent session
  if (offered("rig_send")) server.registerTool(
    "rig_send",
    {
      description: "Type a message into an agent's terminal and submit it (reliable two-step send), as rig send does. It informs; work the seat must act on and answer is rig_queue_create.",
      inputSchema: z.object({
        session: z.string().describe("Target session name (e.g. dev-impl@my-rig)"),
        text: z.string().describe("Message text to send"),
        verify: z.boolean().optional().describe("Verify delivery by checking pane content"),
        force: z.boolean().optional().describe("Send even if target appears mid-task"),
        waitForIdleSeconds: z.number().positive().optional().describe("Wait until explicit idle evidence before sending. If the seat is still busy or its activity is unknown when the wait ends, nothing is sent and nothing is kept; separate work belongs in a queue row"),
        host: HOST_ARG,
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ session, text, verify, force, waitForIdleSeconds, host }) => {
      try {
        const target = hostTarget(host);
        if ("content" in target) return target;
        if (force && waitForIdleSeconds !== undefined) {
          const message = "waitForIdleSeconds cannot be combined with force";
          return errorResult(JSON.stringify({ ok: false, error: message }), "invalid_arguments", message);
        }
        if (scope && !scope.session(session)) return outOfScope(`Session ${session}`);
        const waitForIdleMs = waitForIdleSeconds === undefined ? undefined : Math.ceil(waitForIdleSeconds * 1000);
        // Unsigned, as before (the transport names it "<unknown sender>"); the note tells the recipient what is known.
        const note = unknownSenderNote("message");
        const res = await hostPost(target, "/api/transport/send", {
          session,
          text: note ? `${note}\n${text}` : text,
          verify,
          force,
          waitForIdleMs,
          // On a registered host, the caller's conversation isn't on that daemon's host: its receipt offers no queue create.
          ...(target.remote ? { fromAnotherHost: true } : {}),
        }, waitForIdleRequestOptions(waitForIdleMs));
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 15. rig_capture — capture terminal output from agent session
  if (offered("rig_capture")) server.registerTool(
    "rig_capture",
    {
      description: "Read what an agent's terminal shows now (its last lines), as rig capture does.",
      inputSchema: z.object({
        session: z.string().optional().describe("Session name (omit for multi-target with rig/pod)"),
        rig: z.string().optional().describe("Capture all sessions in a rig"),
        pod: z.string().optional().describe("Capture all sessions in a pod"),
        lines: z.number().optional().describe("Number of lines to capture (default: 20)"),
        host: HOST_ARG,
      }),
      annotations: READ_ONLY,
    },
    async ({ session, rig, pod, lines, host }) => {
      try {
        const target = hostTarget(host);
        if ("content" in target) return target;
        let rigName = rig;
        if (scope) {
          if (session && !scope.session(session)) return outOfScope(`Session ${session}`);
          if (pod && !rig) return outOfScope(`Pod ${pod} without its rig`);
          // The route finds the rig by name, so send the name this check authorized: a handle that is one rig's id and
          // another rig's name must not reach the second rig's terminals.
          if (rig) {
            const name = await scopedRigName(rig);
            if (typeof name !== "string") return name;
            rigName = name;
          }
        }
        const body: Record<string, unknown> = {};
        if (session) body.session = session;
        if (rigName) body.rig = rigName;
        if (pod) body.pod = pod;
        if (lines) body.lines = lines;
        body.inputBox = true; // what the live input box holds, in the result's inputBox
        const res = await hostPost(target, "/api/transport/capture", body);
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 16. rig_chatroom_send — send message to rig chatroom
  if (offered("rig_chatroom_send")) server.registerTool(
    "rig_chatroom_send",
    {
      description: "Send a message to a rig's chatroom as this server's seat, or, with no seat, as an unknown sender with a note saying so",
      inputSchema: z.object({
        rigName: z.string().describe("Rig name or identifier"),
        body: z.string().describe("Message body"),
      }),
      annotations: ADDITIVE,
    },
    async ({ rigName, body }) => {
      try {
        const denied = await rigOutOfScope(rigName);
        if (denied) return denied;
        const rig = await chatRigId(client, rigName);
        if ("content" in rig) return rig;
        // P21: no body sender — the daemon derives it from the transport header (X-OpenRig-Session,
        // stamped by the MCP server's DaemonClient from its seat env). With no seat, the unknown sender is declared.
        const note = unknownSenderNote("message");
        const res = await client.post(`/api/rigs/${encodeURIComponent(rig.id)}/chat/send`, note
          ? { body: `${note}\n${body}`, sender: unknownSender } : { body });
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 17. rig_chatroom_watch — a rig's recent chatroom history (the name is kept; it reads history, it doesn't stream)
  if (offered("rig_chatroom_watch")) server.registerTool(
    "rig_chatroom_watch",
    {
      description: "Read a rig's recent chatroom messages: the most recent ones (default 20), oldest first, optionally one topic's or one sender's. It returns what is there now and doesn't wait for new messages.",
      inputSchema: z.object({
        rigName: z.string().describe("Rig name or identifier"),
        topic: z.string().optional().describe("Only messages in this topic"),
        sender: z.string().optional().describe("Only messages from this seat"),
        limit: z.number().int().positive().optional().describe("How many recent messages (default 20)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ rigName, topic, sender, limit }) => {
      try {
        const denied = await rigOutOfScope(rigName);
        if (denied) return denied;
        const rig = await chatRigId(client, rigName);
        if ("content" in rig) return rig;
        const params = new URLSearchParams({ limit: String(limit ?? 20) });
        if (topic) params.set("topic", topic);
        if (sender) params.set("sender", sender);
        const res = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/chat/history?${params.toString()}`);
        return mapResult(res);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 18. rig_add — add a single member to an existing pod (the add_member
  // converge op). Agent parity for `rig add`: the ergonomics live ON the
  // converge interface, so every future reshape verb inherits this surface.
  if (offered("rig_add")) server.registerTool(
    "rig_add",
    {
      description: "Add a single member to an existing pod in a running rig (the add_member converge op). Identity-migration-free: mints a fresh seat, nothing existing re-keys.",
      inputSchema: z.object({
        rigId: z.string().describe("Target rig name or identifier"),
        podNamespace: z.string().describe("Namespace of the existing pod to add the member to"),
        member: z.record(z.string(), z.unknown()).describe("Member fragment with spec snake_case fields: id, runtime, agent_ref, profile, cwd (and optional model, codex_config_profile, restore_policy, label)"),
        edges: z.array(z.object({ from: z.string(), to: z.string(), kind: z.string() })).optional().describe("Optional pod-local edges (from/to are member ids within the pod; resolved against the new member + existing pod-mates)"),
        rigRoot: z.string().optional().describe("Root directory for agent resolution"),
      }),
      annotations: ADDITIVE,
    },
    async ({ rigId, podNamespace, member, edges, rigRoot }) => {
      try {
        const body: Record<string, unknown> = { member };
        if (edges) body["edges"] = edges;
        if (rigRoot) body["rigRoot"] = rigRoot;
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        const res = await client.post(
          `/api/rigs/${encodeURIComponent(rig.id)}/pods/${encodeURIComponent(podNamespace)}/members`,
          body,
        );
        // Structural failure: the add persisted (201) but the new node did not
        // fully launch (failed / attention_required) — surface it as an error so
        // the agent knows the seat is not live, mirroring the CLI non-zero exit.
        return mapResult(res, (data) => {
          const result = data["result"] as { node?: { status?: string } } | undefined;
          return result?.node?.status !== undefined && result.node.status !== "launched";
        }, { structuralCode: "member_not_launched" });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // Network requests use the same daemon operation and durable request id as the CLI.
  if (offered("rig_network_request")) server.registerTool(
    "rig_network_request",
    {
      description: "Send a request to a peer through a connected seat's network binding. Use a short peer name or full network address; the hub resolves it inside that network. Omit binding to use your own seat. Choose requestId once and retry only with that id. The answer closes the daemon-owned local item: read it with rig_queue_show and qitemId=requestId. Before dispatching a new request, OpenRig creates one ordinary waiting task for the recorded bound local seat, returned as continuationQitemId. When the request finishes, its usual queue wake tells that seat to read the actual outcome and resume its purpose. A wake may mean failure or local cancellation, not an answer; local cancellation does not cancel the hub task. Unknown or unreadable requests stay open. A closed continuation is never reopened. An external MCP conversation is not promised a wake.",
      inputSchema: z.object({
        binding: z.string().optional().describe("Binding id or connected local seat's address; default: this caller's seat"),
        peer: z.string().describe("The peer's short name or full address in the binding's network"),
        requestId: z.string().describe("Your unique id for this request and its local answer item; retry only with this same id"),
        body: z.string().describe("What to do and what to return"),
        summary: z.string().optional().describe("One-line summary"),
      }),
      annotations: ADDITIVE,
    },
    async ({ binding, peer, requestId, body, summary }) => {
      try {
        const sender = await client.senderIdentity();
        const ref = binding ?? sender.session ?? seatOf();
        if (!ref) return errorResult("Name a network binding or connected seat in binding; this MCP caller has no seat configured.",
          "binding_required", "Name a network binding or connected seat in binding; this MCP caller has no seat configured.");
        if (scope) {
          const listed = await client.get("/api/network/bindings");
          if (listed.status >= 400) return mapResult(listed);
          const bindings = (listed.data as { bindings?: Array<{ id: string; localSession: string }> } | null)?.bindings ?? [];
          const selected = bindings.find((b) => b.id === ref || b.localSession === ref);
          // The route also accepts recorded and derived seat names, beyond the binding's saved display name.
          if (!scope.session(selected?.localSession ?? ref)) return outOfScope(`Binding ${ref}`);
        }
        const conversation = !access && !inManagedSeat() && sender.session === seatOf();
        const key = conversation ? options.conversationKey?.() ?? null : null;
        const auto = conversation && (!!key || !sender.session);
        const res = await client.post(`/api/network/bindings/${encodeURIComponent(ref)}/requests`, {
          peer, requestId, body, summary,
          ...(auto ? { returnRoute: "auto", ...(key ? { tags: [conversationKeyTag(key)] } : {}) } : {}),
        }, { headers: operatorAuthHeaders(), timeoutMs: 45_000 });
        if (res.status >= 400) return mapResult(res);
        const data = (res.data ?? {}) as Record<string, unknown>;
        if (options.conversationKey && conversation && typeof data.returnRoute === "string"
          && (data.returnRouteBasis === "issued" || data.returnRouteBasis === "issued-actor")) issuedToThisServer.add(data.returnRoute);
        // A waiting task handed on (a carry to a renamed seat) goes on as its successor, which is the one to use now.
        const waitingTask = typeof data.continuationSuccessorQitemId === "string" ? data.continuationSuccessorQitemId : data.continuationQitemId;
        const followUp = "Read the actual disposition, result and closing note with rig_queue_show and qitemId equal to localQitemId. OpenRig owns that request. "
          + (typeof waitingTask === "string"
            ? `The bound local seat's waiting task is ${waitingTask}; use that task, without creating another. Its ordinary wake can mean an answer, failure or local cancellation. Read its current state before waiting; a consumed or canceled task is not reopened. `
            : "No automatic waiting task is recorded. To wait manually, create and claim a separate task addressed to you, then rig_queue_update it with state blocked and blockedOn equal to localQitemId. Check the request once after blocking; if closed, read the outcome and close your wait. If missing, close your wait and report the outcome as unknown. ")
          + "Existing delivery rules apply; an external MCP client must check again, with no promised wake.";
        return mapResult({ ...res, data: { ...data, followUp } }, (value) => value.state === "refused",
          { structured: true, structuralCode: "network_request_refused" });
      } catch (err) {
        const failure = caught(err);
        return { ...failure, content: [{ type: "text", text: `${(err as Error).message} The outcome is unknown: check rig_queue_show with qitemId ${requestId}, and retry only with that same requestId.` }],
          structuredContent: { ...failure.structuredContent, localQitemId: requestId, outcome: "unknown" } };
      }
    },
  );

  // 19-23. Queue tools: the same routes `rig queue` uses, for a client without a shell. The source
  // and actor are this server's seat (OPENRIG_SESSION_NAME in its env), stamped on every request by
  // DaemonClient, so the identity is configured once, where the server is set up.

  // 19. rig_queue_create — hand a task to a seat
  if (offered("rig_queue_create")) server.registerTool(
    "rig_queue_create",
    {
      ...worded("rig_queue_create", `Hand a task to another seat as a durable queue item. ${offered("rig_queue_show")
        ? "Returns its qitemId: follow the request and its answer with rig_queue_show. Pass a qitemId you choose, so an uncertain create can be checked: if the call times out or errors after sending, check rig_queue_show with that qitemId first, and retry only with the same id, never a new one."
        : "Returns its qitemId. Pass a qitemId you choose, and retry an uncertain create (a timeout, or an error after sending) only with that same id, never a new one: check the original destination before retrying, because a retry the receiver cannot match may deliver the work again."} When the seat's roster entry says it takes no requests, the item is still written and requestsAdvisory says so, with the owner's note. To ask for a revision of earlier work, name it in revises: the new item opens with 'Revision of <id>' and records it in its chainOfRecord.`, ADDITIVE),
      inputSchema: withHttpArgs({
        destination: access?.external
          ? z.string().optional().describe("Destination seat: member@rig, or its name alone as the team shows it (e.g. workshop-lead) within this connection's team; omit to use the connected team's configured receiver")
          : z.string().describe("Destination seat (e.g. dev-impl@my-rig)"),
        body: z.string().describe("The task: what to do and what to return"),
        summary: z.string().optional().describe("One-line summary"),
        tags: z.array(z.string()).optional().describe("Tags, e.g. mission:<name>"),
        priority: z.string().optional().describe("Priority (as rig queue create --priority)"),
        tier: z.string().optional().describe("Tier (as rig queue create --tier)"),
        qitemId: z.string().optional().describe("A request id you choose, unique to this request (for example qitem- and random letters), so an uncertain create can be checked by it; pass the same one to retry, never a new one (default: a new id)"),
        revises: z.string().optional().describe("The qitemId of the work this asks to revise"),
        returnRoute: z.string().optional().describe("Where this work's questions and its seats' prompts come back to you as tasks (as rig queue create --return-route): auto issues an address for this conversation, and is the default in a person's own Claude Code or Codex conversation whose key this server can read, even with a seat configured here, but not in a seat OpenRig launched; self takes this seat's own address. On a front door with a seat and no such key, auto takes this seat's address too, and so does an omitted route unless the work this seat holds carries a route, which it keeps; the result's returnRouteWhy says which."),
        alert: z.boolean().optional().describe("For an ask to a person that's urgent: something only they can do, or an approval whose wait costs now (as rig queue create --alert). It stands out in Slack. Without it the ask still posts to Slack unless the person's Slack subscription is urgent-only, in which case it waits on Steering and the TUI"),
        host: HOST_ARG,
      }, {
        answerConversation: z.object({ id: z.string().trim().min(1), position: z.number().int().nonnegative() }).optional().describe("Append this question to your authenticated local HTTP conversation at position 0, then 1, 2, ... . Reuse its qitemId, conversation id and position on retries. Membership is durable; rig_queue_show with conversationId returns the next unconfirmed answer."),
        lateAnswer: z.boolean().optional().describe("Explicitly ask for the selected lead's recorded answer as a gateway update if a positive wait ends without the answer. Requires an authenticated local grant bound to the registered recipient and an explicit destination."),
      }),
    },
    async ({ destination, body, summary, tags, priority, tier, qitemId, revises, lateAnswer, answerConversation, alert, host, returnRoute }) => {
      const target = hostTarget(host);
      if ("content" in target) return target;
      if (answerConversation && (!options.principalSource || !options.requestSignal || target.remote || !seatOf())) {
        const message = "An answer conversation needs an authenticated local HTTP connection with a seat.";
        return errorResult(message, "answer_conversation_refused", message);
      }
      const recipient = lateAnswer ? personOf(access) : undefined;
      if (lateAnswer && (!recipient || !options.principalSource || target.remote || !destination?.includes("@"))) {
        const message = "A late answer needs your authenticated local connection's registered person and an explicit lead address (member@rig).";
        return errorResult(message, "late_answer_refused", message);
      }
      // The server's one receiver counts for this connection only when its grant reaches it. Then a refused destination
      // says how to reach it, so the assistant retries instead of telling the person the connection lacks access. It
      // never names the receiver.
      const receiver = options.taskDestination && scope?.destination(options.taskDestination) ? options.taskDestination : undefined;
      const omitHint = receiver ? "Omit destination to reach the team's configured receiver." : undefined;
      if (destination === undefined && access?.external) {
        destination = options.taskDestination;
        const unavailable = () => errorResult("The connected team's task receiver is unavailable. Ask the server operator to configure it.",
          "task_destination_unavailable", "The connected team's task receiver is unavailable. Ask the server operator to configure it.");
        if (!destination) return unavailable();
        // Check scope before looking up the configured receiver: configuration never expands a grant or reveals
        // another rig's destination. An explicit destination continues through the existing path below.
        if (!scope?.destination(destination)) return outOfScope("Configured task destination");
        // The receiver is exactly one seat this connection may address, using its in-scope canonical or logical address.
        const at = destination.lastIndexOf("@");
        let seats: string[];
        try {
          seats = await namedSeats(client, destination.slice(at + 1), destination.slice(0, at), (seat) => scope?.destination(seat) === true, access.external.peerSeats !== undefined);
        } catch { return unavailable(); }
        if (seats.length !== 1) return unavailable();
        destination = seats[0]!;
      } else if (destination !== undefined && access?.external && !destination.includes("@")) {
        // A person names a seat as their team shows it ("workshop-lead"), and the assistant passes that on. A name alone
        // looks in the rig of the receiver this connection reaches when it is that receiver's name, else in this
        // connection's one rig; never another rig's. It reaches one seat the connection may address, stored under that
        // seat's actual session, or nothing is written.
        const named = destination;
        const receiverAt = receiver?.lastIndexOf("@") ?? -1;
        const rigName = receiver && receiver.slice(0, receiverAt) === named ? receiver.slice(receiverAt + 1)
          : access.rigs.length === 1 ? access.rigs[0] : undefined;
        if (!rigName) return outOfScope(`Destination ${named}`, omitHint);
        // A name this connection may not address as written (another caller's seat without team/list, or its own) is
        // refused before the team is read, so the answer doesn't say whether such a seat exists.
        if (named !== "" && !scope?.destination(`${named}@${rigName}`)) return outOfScope(`Destination ${named}`, omitHint);
        let reachable: string[] = [];
        // For a name that names no seat: the seats it may address whose member name it is, which the refusal names.
        let near: string[] = [];
        try {
          if (named !== "") {
            const seats = await addressableSeats(client, rigName, (seat) => scope?.destination(seat) === true, access.external.peerSeats !== undefined);
            reachable = seatsNamed(seats, named);
            if (reachable.length === 0) near = seatsWithMemberName(seats, named);
          }
        } catch {
          const message = "This connection's team couldn't be read just now, so nothing was written. Try again.";
          return errorResult(message, "destination_unchecked", message);
        }
        if (reachable.length > 1) {
          const message = `'${named}' names ${reachable.length} seats here. Nothing was written; pass one of these: ${reachable.join(", ")}.`;
          return errorResult(JSON.stringify({ ok: false, code: "destination_ambiguous", message, candidates: reachable }),
            "destination_ambiguous", message, { candidates: reachable });
        }
        // A seat it may not address reads as no seat at all, so a hidden seat's name says nothing about it.
        if (reachable.length === 0) {
          // A correction, never a send: one seat with that member name is named in full, several are named as ambiguous.
          const where = near.length === 1 ? ` Use ${near[0]}: its member name is '${named}'.`
            : near.length > 1 ? ` Several seats here have that member name, so it's ambiguous: ${near.join(", ")}. Pass the one you mean.`
            : offered("rig_team") ? " rig_team lists the seats you can reach and their names." : " Check the name the person gave.";
          const message = `No seat here is named '${named}', so nothing was written.${where}${omitHint ? ` ${omitHint}` : ""}`;
          return errorResult(message, "destination_not_found", message, near.length > 0 ? { candidates: near } : {});
        }
        destination = reachable[0]!;
      }
      const here = await scopedDestination(destination);
      if (here === false) return outOfScope(`Destination ${destination}`, ELSEWHERE);
      destination = here;
      if (scope && !scope.destination(destination)) {
        // A network member also sends to a person the daemon's registry knows by another spelling (roomDestination).
        const toPerson = access?.room && typeof destination === "string" ? await roomDestination(destination) : false;
        if (toPerson === "unchecked") return destinationUnchecked();
        if (!toPerson) return outOfScope(`Destination ${destination}`, access?.external ? omitHint : undefined);
      }
      // A revision carries its original's lineage as a handoff does: the original's chain, then the original.
      let lineage: { chainOfRecord: string[]; body: string } | undefined;
      if (revises) {
        try {
          const original = await hostGet(target, `/api/queue/${encodeURIComponent(revises)}`);
          if (original.status >= 400) return mapResult(original);
          if (scope && !scope.item(original.data)) return outOfScope(`Item ${revises}`);
          const prior = (original.data ?? {}) as { qitemId?: unknown; chainOfRecord?: unknown };
          const originalId = typeof prior.qitemId === "string" ? prior.qitemId : revises;
          const chain = Array.isArray(prior.chainOfRecord) ? prior.chainOfRecord.filter((link): link is string => typeof link === "string") : [];
          lineage = { chainOfRecord: [...chain, originalId], body: `Revision of ${originalId}.\n\n${body}` };
        } catch (err) {
          return caught(err);
        }
      }
      const id = qitemId ?? `qitem-${new Date().toISOString().replace(/\D/g, "").slice(0, 14)}-${randomBytes(8).toString("hex")}`;
      // The grant service's fair-use limit holds back new work only. A retry of a create that already landed isn't new
      // work: the daemon answers it from the stored row, so it goes through as before.
      const delay = access?.newWorkRetryAfterMs;
      const throttle = delay === undefined ? access?.external?.throttle
        : delay > 0 ? { retryAfterSeconds: Math.min(600, Math.max(1, Math.ceil(delay / 1000))) } : undefined;
      if (throttle) {
        let landed: boolean | undefined = false;
        if (qitemId) {
          try {
            const existing = await hostGet(target, `/api/queue/${encodeURIComponent(qitemId)}`);
            landed = existing.status < 400 ? true : existing.status === 404 ? false : undefined;
          } catch { landed = undefined; }
        }
        if (landed !== true) return fairUseRetryLater(id, throttle.retryAfterSeconds, landed === undefined, delay !== undefined);
      }
      // With no seat, the task goes to its destination as from the unknown sender, with the note at the top of its body.
      const note = unknownSenderNote("task");
      // Slice 15: the key of the conversation (Claude Code or Codex) that started this stdio server, on this host's daemon.
      // A person's own conversation with one asks for an issued return route by default, so the team's questions about this
      // work come back to it, where the openrig plugin's hooks find them under that key. That holds with or without a seat
      // configured for its tools: with one, the seat stays the row's sender; with none, the issued address is the row's
      // declared sender (claimed:v1), and the note says where the questions go instead of "no return address". A seat
      // OpenRig launched (inManagedSeat, or a sender the client already resolved that isn't the configured seat) has its
      // own delivery, and the hooks never read an issued address there, so it gets no such default. An explicit returnRoute always decides. With no key (another app, an HTTP connection, another
      // host's daemon, or Codex without its session id in this server's env) nothing could read that address, so the create
      // keeps its sender and the usual path for its questions.
      const wantsKey = !access && !target.remote && (returnRoute === undefined
        ? !inManagedSeat() && (await client.senderIdentity()).session === seatOf()
        : returnRoute.trim() === "auto");
      const key = wantsKey ? options.conversationKey?.() ?? null : null;
      const asked = returnRoute ?? (key ? "auto" : undefined);
      // A front door (--front-door, as Claude Desktop's chat runs it) with a seat and no conversation key: nothing would read
      // an address issued for it, since no hooks run there and this server acts as its seat. So auto takes the seat's own
      // address, where this front door lists the team's questions each turn, and an omitted route asks the daemon for it
      // as the last choice, after a route the work the seat holds carries. A seat that isn't an agent's queue address
      // (member@rig) keeps auto, and an omitted route stays as it was.
      // Only a stdio front door (it has a conversation-key reader, even one that finds none; an HTTP server has none) on
      // this host's own daemon: a sender whose origin is unknown may be talking to another host's daemon, where the seat's
      // name could be someone else's.
      const seat = seatOf();
      const sender = await client.senderIdentity();
      const frontDoorSeat = !key && options.frontDoor === true && options.conversationKey !== undefined && !access && !target.remote
        && !inManagedSeat() && !!seat && !/\s/.test(seat) && seat.split("@").length === 2 && parseSessionName(seat).kind === "canonical"
        && !isHumanSeatSessionRef(seat) && sender.session === seat && !sender.originUnknown;
      // A seat the daemon reads as a registered person's (a person's alias, which the name alone doesn't show) keeps auto, as
      // the daemon wouldn't take it as self; so does one it couldn't classify just now.
      const route = asked?.trim() === "auto" && frontDoorSeat && await roomDestination(seat!, { noPerspective: "unchecked" }) === false ? "self" : asked;
      const taskNote = note && route === "auto"
        ? note.replace(/ There's no return address: it follows this by its task id\.\]$/, " Its team's questions come back to this conversation's issued return route.]") : note;
      const sentTags = callerTags(tags, !!access?.external);
      try {
        const res = await hostPost(target, "/api/queue/create", {
          qitemId: id, destinationSession: destination, body: taskNote ? `${taskNote}\n\n${lineage?.body ?? body}` : lineage?.body ?? body,
          ...(note && route !== "auto" ? { sourceSession: unknownSender } : {}), summary, priority, tier,
          ...(route !== undefined ? { returnRoute: route } : frontDoorSeat ? { returnRouteFallback: "self" } : {}),
          tags: key && route === "auto" ? [...(sentTags ?? []), conversationKeyTag(key)] : sentTags,
          ...(alert ? { humanAlert: true } : {}),
          ...(lineage ? { chainOfRecord: lineage.chainOfRecord } : {}),
          ...(recipient ? { lateAnswerRecipient: `${recipient}@external` } : {}),
          ...(answerConversation ? { answerConversation } : {}),
        });
        if (recipient && res.status >= 200 && res.status < 300) {
          const binding = structured(structured(res.data).lateAnswer);
          if (binding.recipient !== `${recipient}@external` || typeof binding.deliveryId !== "string" || !binding.deliveryId) {
            const message = `The daemon did not confirm late-answer registration. The question may already exist under qitemId ${id}. Keep this id to follow up on the same question.`;
            return errorResult(message, "late_answer_unconfirmed", message, { qitemId: id, status: res.status });
          }
        }
        if (answerConversation && res.status >= 200 && res.status < 300) {
          const membership = structured(structured(res.data).answerConversation);
          if (membership.id !== answerConversation.id || membership.position !== answerConversation.position) {
            const message = `The daemon did not confirm conversation membership for ${id}. Keep this question id and check it before retrying.`;
            return errorResult(message, "answer_conversation_unconfirmed", message, { qitemId: id });
          }
        }
        // The address OpenRig issued this stdio server's create on its own daemon: the team's questions about this work come
        // there, and this conversation answers them as that address (ownConversationAddress), with or without a key.
        const created = (res.status < 400 ? res.data ?? {} : {}) as { returnRoute?: unknown; returnRouteBasis?: unknown };
        if (options.conversationKey && !access && !target.remote && !inManagedSeat() && typeof created.returnRoute === "string"
          && (created.returnRouteBasis === "issued" || created.returnRouteBasis === "issued-actor")) issuedToThisServer.add(created.returnRoute);
        // An external caller reusing the id of an item it can't see learns only that the id is taken, never that item's
        // parties.
        const conflict = (res.data ?? {}) as { error?: unknown; existingSource?: unknown; existingDestination?: unknown };
        if (scope?.shows && res.status === 409 && conflict.error === "qitem_id_reuse"
          && !scope.item({ sourceSession: conflict.existingSource, destinationSession: conflict.existingDestination })) {
          return mapResult({ status: 409, data: { error: "qitem_id_reuse", message: `qitemId ${id} is already taken. Retry with a new one.` } }, undefined, { structured: true });
        }
        // The daemon sent this create to the network (its destination is at a location no host here has, from a seat on a
        // network): it answers with the network request, not a row addressed to the destination. Its localQitemId is this
        // machine's own request item for the hub item, so the result says so, and where to read its disposition: a same-id
        // retry can find it already closed, so it isn't called parked. A request the hub refused is an error, as
        // rig_network_request's is; the others (sent, unknown) are results.
        const answered = res.status < 400 && res.data && typeof res.data === "object" && !Array.isArray(res.data) ? res.data as Record<string, unknown> : undefined;
        if (answered?.network && typeof answered.network === "object") {
          const local = typeof answered.localQitemId === "string" ? answered.localQitemId : id;
          const address = (answered.network as { address?: unknown }).address;
          const to = typeof address === "string" ? address : destination;
          const followUp = `This went to the network as a request, so no row here is addressed to ${to}. localQitemId (${local}) is this machine's own request item, `
            + (answered.state === "refused" ? "which records the hub's refusal; nothing was created for that agent."
              : `for ${typeof answered.hubQitemId === "string" ? `the hub's item ${answered.hubQitemId}` : "its item on the hub"}: read its actual disposition, result and closing note with rig_queue_show and qitemId ${local}.`);
          return mapResult({ ...res, data: { ...answered, followUp } }, (value) => value.state === "refused",
            { structured: true, structuralCode: "network_request_refused" });
        }
        // A create's return, a retry's stored row included, goes through the same external projection as show and list.
        const view = externalView(scope);
        // An unknown sender with no return route has no return address, so it says how to follow the task.
        const sent = note && route === undefined && res.status < 400 && res.data && typeof res.data === "object" ? { ...res, data: { ...res.data,
          unknownSender: { label: unknownSender, followUp: `No return address: read this task with rig_queue_show and qitemId ${id}${target.remote && target.name ? ` and host ${target.name}` : ""}.` } } } : res;
        // A seat whose roster entry says it takes no requests still gets the item, and the answer says so, on a retry too.
        const result = await withRequestsAdvisory(view && sent.status < 400 ? { ...sent, data: projectForExternal(sent.data, view) } : sent,
          destination, target.remote);
        // The daemon reports its atomic create decision; an older daemon's absent header proves neither outcome.
        if (res.headers?.get("X-OpenRig-Queue-Created") === "0" && result.status < 400
          && result.data && typeof result.data === "object" && !Array.isArray(result.data)) {
          const row = result.data as Record<string, unknown>;
          result.data = { ...row, advisories: [...(Array.isArray(row.advisories) ? row.advisories : []), {
            code: "qitem_already_exists",
            message: `qitemId ${id} named an existing row (state: ${typeof row.state === "string" ? row.state : "unknown"}); this call created nothing and scheduled no new wake.`,
          }] };
        }
        // On a front door with a seat and no conversation key, the result says where the team's questions about this work go, and why.
        if (frontDoorSeat && result.status < 400 && result.data && typeof result.data === "object" && !Array.isArray(result.data)) {
          const row = result.data as Record<string, unknown>;
          const why = row.returnRoute === seat && row.returnRouteBasis === "caller"
            ? `The team's questions about this work come to this front door's seat, ${seat}, where rig_queue_list with owned lists them${wantsKey ? ": this app has no conversation OpenRig can reach on its own" : ""}.`
            : row.returnRouteBasis === "inherited" && typeof row.returnRoute === "string"
              ? `This work keeps ${row.returnRoute}, the return route of the work ${seat} holds, so the team's questions about it go there.`
              : undefined;
          if (why) result.data = { ...row, returnRouteWhy: why };
        }
        return mapResult(result, undefined, { structured: true });
      } catch (err) {
        const failure = caught(err);
        const text = `${(err as Error).message} The outcome is unknown: check rig_queue_show with qitemId ${id}${target.remote && target.name ? ` and host ${target.name}` : ""} before retrying, and retry only with that same qitemId.`;
        return { ...failure, content: [{ type: "text", text }], structuredContent: { ...failure.structuredContent, qitemId: id, outcome: "unknown", ...(target.remote && target.name ? { host: target.name } : {}) } };
      }
    },
  );

  // 20. rig_queue_show — one item with its transitions: a delegated task's answer is its own record
  if (offered("rig_queue_show")) server.registerTool(
    "rig_queue_show",
    {
      ...worded("rig_queue_show", `Read one queue item and its transitions. For a task you handed off, this is where its answer is: the state, the closure reason and target, the notes the assignee recorded, and evidenceRef when it names an artifact (read it with rig_artifact_read). When the item was handed off, successor names the next item (on another host: its id and host); follow it with rig_queue_show. null means none was found. A revision names the work it revises in chainOfRecord. The item's sourceSession is who created it, and each transition's actorSession and identityPrincipal (with its grant) name who made that change, not necessarily you; for an external connection, viewer is you (this connection), and createdBy and each transition's actor say whether that one is you (you: null when no principal was recorded to tell).${overHttp ? " Conversation mode records confirmations and stop/follow-up intent, and requires a writable grant." : ""}`, READ_ONLY),
      inputSchema: withHttpArgs({
        qitemId: z.string().optional().describe(overHttp ? "Read one queue item; use either qitemId or conversationId" : "The queue item to read"),
        waitSeconds: z.number().int().min(0).optional().describe(`Wait at most this many seconds while this item is pending or in-progress, up to the serving daemon's ${QUEUE_WAIT_MAX_SECONDS_KEY} (default ${DEFAULT_QUEUE_WAIT_MAX_SECONDS}). Omitted or 0 reads immediately. Other states return immediately; no successor is followed. At the bound, waited names a timeout, not completion.`),
        host: HOST_ARG,
      }, {
        conversationId: z.string().trim().min(1).optional().describe("Read the next unconfirmed answer from your ordered answerConversation questions, using the same authenticated local HTTP connection. An answer returns immediately, without waiting for later questions. Retry returns the same answerId unless the question is reopened and answered again; any previously offered id remains confirmable. Other states are not final answers. A positive wait timeout, cancellation and disconnect stop this conversation and arrange all eligible opted-in unconfirmed follow-ups, including answers waiting behind the first question. Graceful daemon shutdown returns interrupted without stopping it; retry the same id after restart. Immediate reads, attention and empty do not stop it. Use a new conversation id for a new call."),
        stop: z.boolean().optional().describe("With conversationId: end this call now and record eligible unheard follow-ups. May include final confirmedAnswerIds and confirmedAttentionIds. A stopped conversation stays stopped; use a new id for a new call."),
        confirmedAnswerIds: z.array(z.string()).optional().describe("With conversationId only: answerIds this client confirms it received/presented. Confirm on the next call, after deduplicating by answerId. Reading alone never consumes or confirms an answer."),
        confirmedAttentionIds: z.array(z.string()).optional().describe("With conversationId only: attentionIds for final non-answers the client acknowledges. This advances past that closed question without treating it as an answer or following a successor. Blocked questions have no attentionId."),
      }),
    },
    async ({ qitemId, host, waitSeconds, conversationId, confirmedAnswerIds, confirmedAttentionIds, stop }, ctx) => {
      if (conversationId !== undefined) {
        if (qitemId !== undefined || host !== undefined || !options.requestSignal || !options.principalSource || !seatOf() || access?.readOnly) {
          const message = "Use conversationId alone on an authenticated local writable HTTP connection with a seat.";
          return errorResult(message, "answer_conversation_refused", message);
        }
        const target = hostTarget(undefined);
        if ("content" in target) return target;
        const httpSignal = options.requestSignal;
        const signal = AbortSignal.any([ctx.mcpReq.signal, httpSignal]);
        const root = `/api/queue/answer-conversations/${encodeURIComponent(conversationId)}`;
        const person = personOf(access);
        let includeConfirmations = true;
        let stopped: Promise<DaemonResponse<unknown> | undefined> | undefined;
        const recordStop = () => stopped ??= (async () => {
          for (const delay of WAIT_STOP_RETRY_DELAYS_MS) {
            if (delay) await sleep(delay);
            const result = await hostPost(target, `${root}/stop`, {
              confirmedAnswerIds: includeConfirmations ? confirmedAnswerIds ?? [] : [],
              confirmedAttentionIds: includeConfirmations ? confirmedAttentionIds ?? [] : [],
              ...(person ? { recipient: `${person}@external` } : {}) },
              { timeoutMs: WAIT_STOP_ATTEMPT_TIMEOUT_MS }).catch(() => undefined);
            if (result && result.status < 500) {
              // An automatic ending can lose the read response after its receipts committed and were erased.
              // Stop the still-owned conversation without claiming those receipts; its saved confirmations govern recovery.
              if (!stop && includeConfirmations && result.status === 400
                && structured(result.data).error === "answer_conversation_refused"
                && (confirmedAnswerIds?.length || confirmedAttentionIds?.length)) {
                includeConfirmations = false;
                continue;
              }
              return result;
            }
          }
          return undefined;
        })();
        const withStop = async (result: TextResult): Promise<TextResult> => {
          const stop = await recordStop();
          const followUps = stop && stop.status < 400 ? structured(stop.data).followUps : undefined;
          return { ...result, structuredContent: { ...result.structuredContent,
            ...(Array.isArray(followUps) ? { followUps } : { followUp: "unconfirmed" }) } };
        };
        const onStop = () => { void recordStop().then(result => {
          const followUps = result ? structured(result.data).followUps : undefined;
          if (!result || result.status >= 400 || !Array.isArray(followUps)
            || followUps.some((row: unknown) => structured(row).followUp === "unconfirmed")) {
            console.error("MCP answer conversation ended without confirmed follow-up records");
          }
        }); };
        if (httpSignal.aborted) onStop(); else httpSignal.addEventListener("abort", onStop, { once: true });
        try {
          if (stop) {
            const recorded = await recordStop();
            if (!recorded || recorded.status >= 400) {
              const message = "The daemon did not confirm that this conversation stopped. Follow-ups are unconfirmed.";
              return withStop(errorResult(message, "answer_conversation_stop_unconfirmed", message, { conversationId }));
            }
            return withStop(mapResult({ status: 200, data: { conversationId, outcome: "stopped" } }, undefined, { structured: true }));
          }
          const response = await hostPost(target, `${root}/read`, { waitSeconds: waitSeconds ?? 0, confirmedAnswerIds: confirmedAnswerIds ?? [], confirmedAttentionIds: confirmedAttentionIds ?? [] }, {
            timeoutMs: Math.min(waitSeconds ?? 0, MAX_QUEUE_WAIT_SECONDS) * 1000 + QUEUE_WAIT_REQUEST_MARGIN_MS, signal,
          });
          if (response.status >= 400) return response.status >= 500 || structured(response.data).error === "invalid_wait_seconds"
            ? withStop(mapResult(response)) : mapResult(response);
          includeConfirmations = false;
          const data = structured(response.data);
          if (data.conversationId !== conversationId || !["answer", "waiting", "attention", "empty", "stopped", "timeout", "interrupted"].includes(String(data.outcome))) {
            return withStop(errorResult("The daemon did not confirm this answer conversation.", "answer_conversation_unconfirmed", "The daemon did not confirm this answer conversation."));
          }
          if (data.item && scope && !scope.item(data.item)) return withStop(outOfScope("Conversation question"));
          const view = externalView(scope);
          const shown = scope ? withoutDaemonLinkedRows(data.item) : data.item;
          const projected = data.item ? { ...data, item: view ? projectForExternal(shown, view) : shown } : data;
          const result = mapResult({ ...response, data: projected }, undefined, { structured: true });
          return data.outcome === "timeout" || data.outcome === "stopped" ? withStop(result) : result;
        } catch (error) { return withStop(caught(error)); }
      }
      if (!qitemId || confirmedAnswerIds !== undefined || confirmedAttentionIds !== undefined || stop !== undefined) {
        return errorResult("Use qitemId, or conversationId with optional confirmedAnswerIds and confirmedAttentionIds.", "invalid_queue_show", "Use qitemId, or conversationId with optional confirmedAnswerIds and confirmedAttentionIds.");
      }
      let recordStop: (() => Promise<DaemonResponse<unknown> | undefined>) | undefined;
      // Both the first read and the wait can return alias candidates before any item scope check.
      const mapReadError = (result: DaemonResponse<unknown>): TextResult =>
        scope && result.status === 409 && structured(result.data).error === "network_hub_item_ambiguous"
          ? mapResult({ status: 409, data: { error: "network_hub_item_ambiguous", hubQitemId: qitemId,
            message: "This hub id names more than one local item. Read a local item id you already have." } })
          : mapResult(result);
      const withFollowUpOnError = async (failure: TextResult): Promise<TextResult> => {
        if (!recordStop) return failure;
        const stop = await recordStop();
        const followUp = stop && stop.status < 400 ? "recorded" : "unconfirmed";
        return {
          ...failure,
          content: followUp === "unconfirmed"
            ? [...failure.content, { type: "text", text: "The follow-up could not be confirmed." }]
            : failure.content,
          structuredContent: { ...failure.structuredContent, followUp },
        };
      };
      try {
        const target = hostTarget(host);
        if ("content" in target) return target;
        // Keep the schema synchronous. Only the selected daemon can confirm a ceiling above the built-in default.
        let checkCeilingOnQueueRoute = false;
        if (waitSeconds !== undefined && waitSeconds > DEFAULT_QUEUE_WAIT_MAX_SECONDS) {
          const settings = await hostGet(target, `/api/config/${QUEUE_WAIT_MAX_SECONDS_KEY}`,
            options.requestSignal ? { signal: options.requestSignal } : undefined);
          const configured = settings.status === 200 ? structured(settings.data).value : undefined;
          if (!isQueueWaitCeiling(configured)) {
            checkCeilingOnQueueRoute = true;
          } else if (waitSeconds > configured) {
            const message = `waitSeconds must be an integer from 0 to ${configured}`;
            return errorResult(message, "invalid_wait_seconds", message);
          }
        }
        let item = await hostGet(target, `/api/queue/${encodeURIComponent(qitemId)}`);
        if (item.status >= 400) return mapReadError(item);
        if (scope && !scope.item(item.data)) return outOfScope(`Item ${qitemId}`);
        const localId = typeof structured(item.data).qitemId === "string" ? structured(item.data).qitemId as string : qitemId;
        const id = encodeURIComponent(localId);
        let waited: unknown;
        let followUp: "recorded" | "unconfirmed" | undefined;
        const httpSignal = options.requestSignal;
        const signal = httpSignal ? AbortSignal.any([ctx.mcpReq.signal, httpSignal]) : ctx.mcpReq.signal;
        const question = structured(item.data);
        const person = personOf(access);
        if (waitSeconds && httpSignal && !target.remote && options.principalSource && !access?.readOnly && person
          && structured(question.lateAnswer).recipient === `${person}@external` && question.sourceSession === seatOf()) {
          let stopped: Promise<DaemonResponse<unknown> | undefined> | undefined;
          const writeStop = async () => {
            for (const delay of WAIT_STOP_RETRY_DELAYS_MS) {
              if (delay) await sleep(delay);
              const result = await hostPost(target, `/api/queue/${id}/wait-stopped`, { recipient: `${person}@external` },
                { timeoutMs: WAIT_STOP_ATTEMPT_TIMEOUT_MS }).catch(() => undefined);
              if (result && result.status < 500) return result;
            }
            return undefined;
          };
          recordStop = () => stopped ??= writeStop();
          // The stop write must survive the canceled read and the loss of a response containing a ready answer.
          const stopWait = recordStop;
          const onStop = () => { void stopWait().then(result => {
            if (!result || result.status >= 400) console.error("MCP queue wait ended without a confirmed follow-up record");
          }); };
          // The SDK also aborts its own request signal during normal handler teardown.
          if (httpSignal.aborted) onStop();
          else httpSignal.addEventListener("abort", onStop, { once: true });
        }
        if (waitSeconds && (checkCeilingOnQueueRoute || ["pending", "in-progress"].includes(String(structured(item.data).state)))) {
          // Scope is checked before parking and again after: the item may have changed parties while waiting.
          // Only this call gets a longer deadline; the client's ordinary five-second default stays intact.
          item = await hostGet(target, `/api/queue/${id}?waitSeconds=${waitSeconds}`, {
            timeoutMs: Math.min(waitSeconds, MAX_QUEUE_WAIT_SECONDS) * 1000 + QUEUE_WAIT_REQUEST_MARGIN_MS,
            signal,
          });
          if (item.status >= 400) return withFollowUpOnError(mapReadError(item));
          if (scope && !scope.item(item.data)) return outOfScope(`Item ${qitemId}`);
          const { waited: marker, ...row } = structured(item.data);
          waited = marker;
          item = { ...item, data: { ...row, ...(localId !== qitemId ? { hubQitemId: qitemId } : {}) } };
        }
        if (recordStop && structured(structured(item.data).lateAnswer).hasAnswer !== true) {
          const stop = await recordStop();
          followUp = stop && stop.status < 400 ? "recorded" : "unconfirmed";
          if (stop && stop.status < 400) item = { ...item, data: { ...structured(item.data), lateAnswer: structured(stop.data).lateAnswer } };
          if (waited) {
            waited = { ...structured(waited), followUp };
            followUp = undefined;
          }
        }
        const transitions = await hostGet(target, `/api/queue/${id}/transitions`);
        if (transitions.status >= 400) return withFollowUpOnError(mapResult(transitions));
        const row = (item.data ?? {}) as { state?: unknown; closureReason?: unknown; closureTarget?: unknown };
        const handedOn = row.state === "handed-off" || row.closureReason === "handed_off_to";
        const view = externalView(scope);
        let successor = handedOn ? await successorOf((path) => hostGet(target, path), localId, row.closureTarget, view ? scope!.item : undefined) : undefined;
        if (scope && !view && successor && "destinationSession" in successor && !scope.successor(successor.destinationSession)) successor = { unknown: true, code: "out_of_scope" };
        const shownItem = scope ? withoutDaemonLinkedRows(item.data) : item.data;
        const data = view
          ? labelActors({ item: projectForExternal(shownItem, view), transitions: Array.isArray(transitions.data) ? transitions.data.map((t) => projectForExternal(t, view)) : transitions.data },
            { seat: seatOf() ?? null, principal: access?.principal ?? null, grant: access?.external?.grant?.id ?? null })
          : { item: shownItem, transitions: transitions.data };
        return mapResult({ status: 200, data: { ...data, ...(handedOn ? { successor } : {}), ...(waited ? { waited } : {}), ...(followUp ? { followUp } : {}) } }, undefined, { structured: true });
      } catch (err) {
        return withFollowUpOnError(caught(err));
      }
    },
  );

  // rig_queue_wait — new work addressed to this seat, waited for: the loop an agent runs to pick up its own work. It reads
  // this daemon's queue for this server's seat only; a grant reaches no other seat's inbox through it.
  const waitCeiling = Math.max(1, Math.floor(options.queueWaitCeilingSeconds ?? QUEUE_WAIT_DEFAULT_SECONDS));
  const waitDefault = Math.min(QUEUE_WAIT_DEFAULT_SECONDS, waitCeiling);
  if (offered("rig_queue_wait")) server.registerTool(
    "rig_queue_wait",
    {
      ...worded("rig_queue_wait", "Wait for new work addressed to this seat, then return it. It returns each new request's qitemId, sender and summary, or says nothing new arrived. The first call, with no since, returns work already waiting; pass the cursor each answer returns as since on the next call, so a request is returned again only if it has changed since and is pending. Waiting claims nothing: claim what you take with rig_queue_claim, read it with rig_queue_show, then wait again. An answer to a request this seat sent comes back the same way: set your own item blocked with blockedOn that request's qitemId, and when the request closes your item returns here as new work. While a wait is open, and for 2 minutes after one answers, this seat shows as listening to whoever sends it work. "
        + `It waits ${waitDefault} seconds by default${waitCeiling > waitDefault ? `, and up to ${waitCeiling}` : ""}, and sends progress while it waits when the client asks for progress.`, READ_ONLY),
      inputSchema: z.object({
        since: z.number().int().min(0).optional().describe("The cursor an earlier rig_queue_wait returned. Omit it on the first call to get work already waiting."),
        waitSeconds: z.number().int().min(0).max(waitCeiling).optional().describe(`Wait at most this many seconds (default ${waitDefault}, at most ${waitCeiling}). 0 answers at once.`),
      }),
    },
    async ({ since, waitSeconds }, ctx) => {
      try {
        let seat = seatOf();
        if (!seat) {
          const message = "Waiting for work needs this server's seat (rig_whoami says how to give it one).";
          return errorResult(JSON.stringify({ ok: false, code: "seat_required", error: message }), "seat_required", message);
        }
        const target = hostTarget(undefined);
        if ("content" in target) return target;
        const signal = options.requestSignal ? AbortSignal.any([ctx.mcpReq.signal, options.requestSignal]) : ctx.mcpReq.signal;
        const progressToken = ctx.mcpReq._meta?.progressToken;
        const started = Date.now();
        const deadline = started + (waitSeconds ?? waitDefault) * 1000;
        let cursor: number | null = since ?? null;
        let progress = 0;
        for (;;) {
          const chunk = Math.min(options.queueWaitProgressSeconds ?? QUEUE_WAIT_PROGRESS_SECONDS, Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
          const params = new URLSearchParams({ seat, waitSeconds: String(chunk), ...(cursor !== null ? { since: String(cursor) } : {}) });
          const res = await hostGet(target, `/api/queue/wait?${params.toString()}`, { timeoutMs: chunk * 1000 + WAIT_FOR_IDLE_REQUEST_OVERHEAD_MS, signal });
          if (res.status >= 400) return mapResult(res);
          seat = currentActingSeat() ?? seat;
          const answer = structured(res.data) as { items?: unknown; cursor?: unknown };
          if (typeof answer.cursor !== "number" || !Array.isArray(answer.items)) {
            const message = "The daemon's answer to the wait had no cursor or items; it may be older than this CLI.";
            return errorResult(JSON.stringify(res.data), "wait_unsupported", message);
          }
          cursor = answer.cursor;
          const all = answer.items as Array<Record<string, unknown>>;
          // Each item as the daemon has it, with the address it names: a scoped caller is given only work it can also read and
          // claim, which its scope checks against that exact address.
          const items = scope ? all.filter((item) => scope.item({ ...item, destinationSession: item.destinationSession ?? seat })) : all;
          const waitedSeconds = Math.round((Date.now() - started) / 1000);
          if (items.length > 0 || chunk === 0 || Date.now() >= deadline) {
            const data = { seat, items, cursor, outcome: items.length > 0 ? "work" : "timeout", waitedSeconds };
            const said = items.length > 0
              ? `New work for ${seat}: ${items.map((item) => `${String(item.qitemId)} from ${String(item.sourceSession)}${typeof item.summary === "string" ? ` (${item.summary})` : ""}`).join("; ")}. Claim what you take with rig_queue_claim, then call rig_queue_wait with since ${cursor} for more.`
              : `Nothing new for ${seat} in ${waitedSeconds} seconds. Call rig_queue_wait with since ${cursor} to keep listening.`;
            return { content: [{ type: "text", text: JSON.stringify(data) }, { type: "text", text: said }], structuredContent: data };
          }
          if (progressToken !== undefined) {
            progress += 1;
            await ctx.mcpReq.notify({ method: "notifications/progress",
              params: { progressToken, progress, message: `Listening for new work for ${seat}: ${waitedSeconds} seconds so far` } });
          }
        }
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 21. rig_queue_list — list queue items
  if (offered("rig_queue_list")) server.registerTool(
    "rig_queue_list",
    {
      ...worded("rig_queue_list", "List queue items. owned: assigned to this seat. mine: this seat is the source or the destination. Without a scope, this seat's rig. Without state, open items only (all adds closed ones); a state filter returns exactly those states, closed ones included. since finds work updated after a time; handedOffFrom finds where a handed-off item went. tags are exact, case-sensitive AND filters; mission and slice add their corresponding exact tags.", READ_ONLY),
      inputSchema: z.object({
        owned: z.boolean().optional().describe("Only items assigned to this seat: its whole inbox (overrides destination)"),
        mine: z.boolean().optional().describe("Items this seat sent or owns"),
        destination: z.string().optional().describe("Filter by destination seat"),
        source: z.string().optional().describe("Filter by source seat"),
        state: z.string().optional().describe("Only these states, comma-separated; closed states included when named"),
        tags: z.array(z.string()).optional().describe("Exact, case-sensitive tags; every supplied tag must match. Commas are literal."),
        mission: z.string().optional().describe("Add the exact mission:<id> tag filter"),
        slice: z.string().optional().describe("Add the exact slice:<id> tag filter"),
        all: z.boolean().optional().describe("Without state: include closed items"),
        since: z.string().optional().describe("Only items updated at or after this ISO-8601 time, e.g. done work since Monday: state done, since 2026-10-19"),
        handedOffFrom: z.string().optional().describe("The items handed off from this qitemId, in any state and any rig"),
        limit: z.number().int().positive().optional().describe("Result limit (default 100)"),
        host: HOST_ARG,
      }),
    },
    async ({ owned, mine: mineAsked, destination, source, state, tags: requestedTags, mission, slice, all, since, handedOffFrom, limit, host }) => {
      try {
        const target = hostTarget(host);
        if ("content" in target) return target;
        if ([...(requestedTags ?? []), ...(mission === undefined ? [] : [mission]), ...(slice === undefined ? [] : [slice])]
          .some((value) => value.trim().length === 0)) {
          const message = "tag filters cannot be blank";
          return errorResult(JSON.stringify({ error: "tag_invalid", message }), "tag_invalid", message);
        }
        const tags = [...new Set([
          ...(requestedTags ?? []),
          ...(mission === undefined ? [] : [`mission:${mission}`]),
          ...(slice === undefined ? [] : [`slice:${slice}`]),
        ])];
        const params = new URLSearchParams();
        const sessionName = seatOf();
        // An external caller lists its own items only, so the daemon's limit counts those and not the team's.
        const mine = mineAsked || (scope?.ownListsOnly === true && !owned);
        if ((owned || mine) && !sessionName) {
          const message = "owned and mine need this server's seat (rig_whoami says how to give it one), or filter by destination or source";
          return errorResult(JSON.stringify({ ok: false, error: message }), "seat_required", message);
        }
        if (scope) {
          if (destination && !owned && !scope.session(destination)) return outOfScope(`Destination ${destination}`);
          if (source && !scope.session(source)) return outOfScope(`Source ${source}`);
          const defaultRig = sessionName?.split("@")[1];
          // A network member's default list is its own rig's items, narrowed to the room's (party, below).
          if (!owned && !mine && !destination && !source && !handedOffFrom && !scope.rig(defaultRig) && !access?.room) return outOfScope(`Rig ${defaultRig ?? "(none)"}`);
        }
        if (owned) params.set("destinationSession", sessionName!);
        else if (mine) params.set("as", sessionName!);
        else if (!destination && !source && !handedOffFrom && sessionName?.includes("@")) params.set("rig", sessionName.split("@")[1]!);
        if (!all && !handedOffFrom) params.set("activeOnly", "1");
        params.set("compact", "1");
        // owned means assigned to this seat; another destination can't widen it to someone else's items.
        if (destination && !owned) params.set("destinationSession", destination);
        if (source) params.set("sourceSession", source);
        if (state) params.set("state", state);
        for (const tag of tags) params.append("tag", tag);
        if (since) params.set("updatedSince", since);
        if (handedOffFrom) params.set("handedOffFrom", handedOffFrom);
        // A network member's list is its room's: the daemon applies the room's seats (by every current name) before its
        // limit, so items outside the room never take its places. owned, mine and the other filters keep their meaning.
        for (const seat of access?.room?.seats ?? []) params.append("party", seat);
        params.set("limit", String(limit ?? 100));
        const res = await hostGet(target, `/api/queue/list?${params.toString()}`);
        // Keep pagination metadata beside the items without adding text to the JSON payload read by existing clients.
        // A daemon that doesn't send a page marker leaves the result as it was.
        const page = res.status < 400 ? queueListPage(res.headers) : null;
        const paged = (result: TextResult): TextResult => !page || result.isError ? result : {
          ...result,
          structuredContent: { ...result.structuredContent, limit: page.limit, truncated: page.truncated },
        };
        const ignored = res.status < 400 ? ignoredFilter(res.data, { since, handedOffFrom, tags }) : null;
        if (ignored) {
          const message = `The daemon didn't apply ${ignored}, so this list isn't filtered by it; it needs a newer daemon.`;
          return errorResult(JSON.stringify({ ok: false, error: message }), "filter_unsupported", message);
        }
        // An authenticated caller sees only the rows in its scope, whatever the filters matched.
        if (scope && res.status < 400 && Array.isArray(res.data)) {
          const view = externalView(scope);
          const rows = res.data.filter((row) => scope.item(row)).map(withoutDaemonLinkedRows);
          const result = paged(mapResult({ ...res, data: view ? rows.map((row) => projectForExternal(row, view)) : rows }, undefined, { structured: true }));
          // A member's room seats this request couldn't read aren't among the list's parties, so their items may be missing
          // from it: said beside the rows, never read as no work. A list of its own seat's items has them all.
          const seatsUnread = access?.room?.unreadSeats ?? 0;
          if (seatsUnread > 0 && !owned && !mine && !result.isError) {
            const message = `${seatsUnread} of the room's seats couldn't be read just now, so their items may be missing from this list. List again shortly.`;
            return { ...result, content: [...result.content, { type: "text", text: message }],
              structuredContent: { ...result.structuredContent, incomplete: { unreadSeats: seatsUnread, message } } };
          }
          // An external caller's empty inbox says so in a line its assistant can repeat, naming the team as the person
          // knows it. The rows keep their shape; the line rides beside them, only when nothing narrowed the list. The
          // default list holds open items only, so its empty answer says no open requests, never none at all.
          const inbox = access?.external && (owned || mine) && !destination && !source && !state && tags.length === 0 && !since && !handedOffFrom;
          // A cut page can't say that nothing is addressed to the caller.
          if (!inbox || rows.length > 0 || page?.truncated) return result;
          const team = teamPhrase(rosterTeamName(rostersFolder(), sessionName!.split("@")[1] ?? "").name);
          const message = `No ${all ? "" : "open "}requests are addressed to you on ${team}.`;
          return { ...result, content: [...result.content, { type: "text", text: message }], structuredContent: { ...result.structuredContent, message } };
        }
        return paged(mapResult(res, undefined, { structured: true }));
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 22. rig_queue_claim — take an item assigned to this seat
  if (offered("rig_queue_claim")) server.registerTool(
    "rig_queue_claim",
    {
      ...worded("rig_queue_claim", "Claim a queue item assigned to this seat before working on it.", DESTRUCTIVE),
      inputSchema: z.object({ qitemId: z.string().describe("The queue item to claim") }),
    },
    async ({ qitemId }) => {
      try {
        const denied = await itemOutOfScope(qitemId);
        if (denied) return denied;
        const res = await (await clientFor(qitemId)).post(`/api/queue/${encodeURIComponent(qitemId)}/claim`, {});
        // An external caller's claimed item goes through the same projection as show and list.
        const view = externalView(scope);
        return mapResult(view && res.status < 400 ? { ...res, data: projectForExternal(res.data, view) } : res, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 23. rig_queue_update — record progress, block, or close with the answer
  if (offered("rig_queue_update")) server.registerTool(
    "rig_queue_update",
    {
      ...worded("rig_queue_update", "Update a queue item: add a note, block it, close it, or reopen a closed one. To answer a task, close it with state done, a closure reason and the answer in resolution, which the item keeps and its sender reads on this same item; note records why this transition happened.", DESTRUCTIVE),
      inputSchema: z.object({
        qitemId: z.string().describe("The queue item to update"),
        state: z.string().optional().describe("New state (e.g. in-progress, blocked, done)"),
        closureReason: z.string().optional().describe("Why it closed: no-follow-on for finished work, or handed_off_to, denied, canceled, escalation or superseded (as rig queue update --closure-reason)"),
        closureTarget: z.string().optional().describe("Closure target, when the reason needs one"),
        note: z.string().optional().describe("Transition note: progress, or why this transition happened (required to reopen)"),
        resolution: z.string().optional().describe("The outcome the item keeps, stored only by the update that closes an open item (as rig queue update --resolution)"),
        reopen: z.boolean().optional().describe("Reopen a closed item: give an active state (pending, in-progress or blocked) and a note (as rig queue update --reopen)"),
        summary: z.string().optional().describe("Replace the one-line summary"),
        evidenceRef: z.string().optional().describe("Pointer to the durable artifact, stored on the item with a state change (a park, a done close; a blank one isn't stored). For a code result, a JSON file of kind openrig.code-result/v1 with repo, base and revision (full commit ids) and paths lets a reader diff it exactly"),
        blockedOn: z.string().optional().describe("What it waits on, when blocking: another qitemId (returns to pending when that one closes), a named external:<gate>, host:<host>/<qitemId> for a live item on another registered host (the daemon that holds this item, which with host is that host's, reads it through its own host registry, and returns this one to pending when it closes or moves the wait to the successor its handoff made: a live one, or one that was handed off again, whose own successor the next check moves on to; host still names where this item is), or the address of the person this item came from (asks them using the item's summary). A scoped external caller must name a readable qitem or an external gate without an address."),
        wakeAfterSeconds: z.number().int().positive().optional().describe("Record a timer for this many seconds when blocking. The parkTimerRecorded result reports the timer record. An attached app checks the item itself. Timer delivery still depends on a reachable seat terminal."),
        host: HOST_ARG,
      }),
    },
    async ({ qitemId, state, closureReason, closureTarget, note, resolution, reopen, summary, evidenceRef, blockedOn, wakeAfterSeconds, host }) => {
      try {
        const target = hostTarget(host);
        if ("content" in target) return target;
        const denied = await itemOutOfScope(qitemId, "owner");
        if (denied) return denied;
        // An explicitly named external gate needs no lookup. Keep address-shaped values out: the daemon may classify
        // one as a person even when it starts with external:. A park that names nothing could restore a team blocker.
        const namedExternalGate = state === "blocked" && blockedOn?.startsWith("external:")
          && blockedOn.slice("external:".length).trim().length > 0 && !blockedOn.includes("@");
        if (access?.external && (blockedOn || state === "blocked") && !namedExternalGate) {
          const blocker = blockedOn?.startsWith("qitem-") ? await client.get(`/api/queue/${encodeURIComponent(blockedOn)}`) : null;
          if (!blocker || blocker.status >= 400 || !scope?.item(blocker.data)) return outOfScope(`Blocker ${blockedOn ?? "(none named)"}`);
        }
        const res = await hostPost(host ? target : { ...target, client: await clientFor(qitemId) }, `/api/queue/${encodeURIComponent(qitemId)}/update`, {
          state, closureReason, closureTarget, summary, evidenceRef, blockedOn, wakeAfterSeconds, transitionNote: note, resolution, reopen,
        });
        // A note on another host's item gets that daemon's advice; its commands run from here, so they carry the host.
        const routed = target.remote && res.status < 400 ? { ...res, data: noteAdvisoriesForHost(res.data, target.name) } : res;
        // An external caller's updated item goes through the same projection as show and list.
        const view = externalView(scope);
        if (!view || routed.status >= 400) return mapResult(routed, undefined, { structured: true });
        const data = projectForExternal(routed.data, view);
        const receipt = structured(data);
        if (namedExternalGate && Array.isArray(receipt.advisories)) {
          // The daemon's no-timer advisory names CLI commands. The MCP receipt already reports parkTimerRecorded.
          receipt.advisories = receipt.advisories.filter((advisory: unknown) => structured(advisory).code !== "park_without_wake");
        }
        return mapResult({ ...routed, data }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  const submitStartupProof = options.submitStartupProof;
  if (submitStartupProof && offered("rig_startup_proof_submit")) server.registerTool(
    "rig_startup_proof_submit",
    {
      description: "Submit the challenge ID and answer from this seat's startup text after reading it. Applies only to the seat named directly by your grant. Records orientation proof through the daemon's startup checks.",
      inputSchema: z.object({ challengeId: z.string(), answer: z.string() }).strict(),
      annotations: ADDITIVE,
    },
    async (proof) => {
      try {
        return mapResult(await submitStartupProof(proof), data => data.oriented !== "verified", { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // Artifact publication uses this actual authenticated work caller, never a body actor or activity token.
  if (offered("rig_environment_export")) server.registerTool(
    "rig_environment_export",
    {
      description: "Transfer a bound worker's actual JSON artifact to the host, verify its bytes/schema/context and append a durable receipt to its existing work. Does not close work, stop compute or restore native history. Requires an authenticated HTTP work connection.",
      inputSchema: z.object({
        bindingId: z.string(), operationId: z.string(), taskId: z.string(), generation: z.string(), path: z.string(),
        sha256: z.string(), bytes: z.number().int().positive().max(1048576),
        schema: z.object({ format: z.literal("json-object/v1"), fields: z.record(z.string(), z.enum(["string", "number", "boolean"])), required: z.array(z.string()) }),
        context: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
      }),
      annotations: ADDITIVE,
    },
    async ({ bindingId, ...input }) => {
      if (!access) return { content: [{ type: "text" as const, text: "This export requires a validated HTTP work grant; a declared stdio/local identity is not authentication." }], isError: true };
      try {
        const denied = await itemOutOfScope(input.taskId, "owner"); if (denied) return denied;
        return mapResult(await client.post(`/api/environments/${encodeURIComponent(bindingId)}/export`, input), undefined, { structured: true });
      } catch (error) { return caught(error); }
    },
  );

  // 24. rig_telemetry_events — one bounded page of event metadata, the page `rig telemetry events` reads
  if (offered("rig_telemetry_events")) server.registerTool(
    "rig_telemetry_events",
    {
      description: "Read one bounded page of event metadata: seq, rig, node, type and time, never payloads. Without a cursor it starts at the newest event and returns no rows; start retained reads the retained past instead. Continue with page.nextCursor and the same filters. coverage.gaps names any history it could not read, including a daemon restart, after which the old cursor can't continue.",
      inputSchema: z.object({
        cursor: z.string().optional().describe("page.nextCursor from the previous page; not with start"),
        start: z.enum(["latest", "retained"]).optional().describe("Without a cursor: latest (default) or retained"),
        rigId: z.string().optional().describe("Rig name or identifier; events with no rig are left out"),
        nodeId: z.string().optional().describe("Node identifier"),
        limit: z.number().int().min(1).max(128).optional().describe("Source rows to scan (default and maximum 128); a filter can return fewer"),
      }),
      annotations: READ_ONLY,
    },
    async ({ cursor, start, rigId, nodeId, limit }) => {
      try {
        const params = new URLSearchParams();
        const ignored = [cursor === "" ? "cursor" : undefined, nodeId === "" ? "nodeId" : undefined, rigId === "" ? "rigId" : undefined]
          .filter((name): name is string => name !== undefined);
        if (rigId) {
          const rig = await rigIdFor(client, rigId);
          if ("content" in rig) return rig;
          // The daemon filters by exact id and matches nothing for an unknown one, which would read as a quiet rig.
          if (!rig.known) {
            return rigNotFound(rigId);
          }
          params.set("rigId", rig.id);
        }
        if (cursor) params.set("cursor", cursor);
        if (start) params.set("start", start);
        if (nodeId) params.set("nodeId", nodeId);
        if (limit !== undefined) params.set("limit", String(limit));
        const response = await client.get<Record<string, unknown>>(`/api/telemetry/v1/events?${params.toString()}`);
        if (response.status < 400 && ignored.length) {
          return mapResult({ ...response, data: { ...response.data, note: `Ignored empty optional argument(s): ${ignored.join(", ")}.` } });
        }
        return mapResult(response);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 26. rig_whoami — which seat this server acts as
  if (offered("rig_whoami")) server.registerTool(
    "rig_whoami",
    {
      ...worded("rig_whoami", "Show which OpenRig seat this server acts as: its rig, pod, peers and edges, and caller: authenticated (a validated HTTP credential, with its principal) or declared (OPENRIG_SESSION_NAME where the server was configured, which nothing verifies).", READ_ONLY),
      inputSchema: z.object({}),
    },
    async () => {
      try {
        const seat = seatOf();
        if (!seat) {
          const why = options.unfilledSeat ? unfilledSeatText(options.unfilledSeat) : "OPENRIG_SESSION_NAME isn't set where it was configured";
          const message = `This server has no seat: ${why}, so it acts as no seat and never as another seat. Reads work. `
            + `Messages (rig_send), new tasks (rig_queue_create) and chat go through as the unknown sender ${unknownSender}, each `
            + "with a note saying so. A task created with returnRoute auto gets an address of this conversation's own: the team's "
            + "questions about it come there, and this server claims and answers them as that address. Without one there's no "
            + "return address, so follow a task by its qitemId with rig_queue_show. Claiming, updating, handing off or deciding "
            + "any other item, answering a question asked of a seat, and listing your own items (owned or mine) need this app's "
            + "seat; reply to those questions as a message or a new task naming the question's qitemId. To act as this app's address on the team, such as cursor@my-team, the server needs "
            + "OPENRIG_SESSION_NAME: in Claude Code, set the plugin's OpenRig seat; in Codex, pass it with --env on codex mcp add. "
            + "VS Code, Copilot CLI and Cursor can't give a plugin's server a value: add your own rig mcp serve --front-door "
            + "server with OPENRIG_SESSION_NAME in its env and turn the plugin's openrig server off (in VS Code, give yours "
            + "another name, such as openrig-seat). Starting the app from a shell with it set lasts only for that launch.";
          const none = { ok: true, seat: null, caller, unknownSender, ...(options.unfilledSeat ? { unfilledSeat: options.unfilledSeat } : {}), message };
          return { content: [{ type: "text" as const, text: JSON.stringify(none) }], structuredContent: none };
        }
        const params = new URLSearchParams({ sessionName: seat, compact: "1" });
        const targetRepo = readOpenRigEnv("OPENRIG_TARGET_REPO", "RIGGED_TARGET_REPO")?.trim();
        if (targetRepo) params.set("targetRepo", targetRepo);
        const res = await client.get(`/api/whoami?${params.toString()}`);
        // whoami knows a seat by its session. A hosted member (a tool outside any terminal) has none: the seat is its
        // grant's, so the authenticated caller is answered with that seat. Read only.
        if (res.status === 404 && access && !access.external && options.seat === seat) {
          const at = seat.indexOf("@");
          const member = { ok: true, seat, rig: at >= 0 ? seat.slice(at + 1) : null, session: null, caller,
            message: "This seat has no session here: it's the seat this connection's grant names, such as a hosted member's. rig_team shows its rig and hosted members, and rig_queue_list with owned set lists its work." };
          return { content: [{ type: "text" as const, text: JSON.stringify(member) }], structuredContent: member };
        }
        // A front door (--front-door) usually has no session either: its seat is the address the person picked for their
        // app, declared in OPENRIG_SESSION_NAME. Answer with it when its rig exists here, still marked declared.
        if (res.status === 404 && !access && options.frontDoor === true) {
          const at = seat.indexOf("@");
          const rigName = at > 0 ? seat.slice(at + 1) : "";
          if (rigName && (await resolveRigHandle(client, rigName, { strict: true })).kind === "resolved") {
            const frontDoor = { ok: true, seat, rig: rigName, session: null, caller,
              message: "This seat has no session here: it's the front-door address this server was configured with (OPENRIG_SESSION_NAME), declared, not verified. rig_team shows its rig and lead, and rig_queue_list with owned set lists the team's questions to it." };
            return { content: [{ type: "text" as const, text: JSON.stringify(frontDoor) }], structuredContent: frontDoor };
          }
        }
        if (res.status >= 400) return mapResult(res);
        const identity = access?.room ? roomWhoami(res.data, access.room) : res.data as Record<string, unknown>;
        return mapResult({ ...res, data: { ...identity, caller } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 27. rig_team — a rig's seats and its lead
  if (offered("rig_team")) server.registerTool(
    "rig_team",
    {
      ...worded("rig_team", "Show a rig's team. The answer has its lead, the rig's one delegates_to root (nothing delegates to it: the seat to delegate to), and each seat's pod, role, runtime, delegation (reportsTo, delegatesTo) and activity; activity the daemon doesn't know reads unknown, never idle. For an external grant, omit rigId to use its sole rig or see its granted names to choose from. hostedMembers live outside a terminal (roster entries marked hosted): authored capabilities and limits, no pane, activity unknown. rig.displayName and a member's label are the names the person knows. An entry with takesRequests: false is one whose owner says it takes no requests (takesRequestsNote says why): work sent to it is written but isn't expected to be picked up. participant.app and participant.kind are the client it uses (such as chatgpt or claude-code) and its kind, as the service that gave it access recorded them; absent is unknown, and a seat's own kind is its node kind. A network participant's seat (an entry with participant, participantProblem or takesRequests) reads sessionStatus remote and activity unknown: its agent runs elsewhere, its contact is presence.checkIn, and its pickup is a claim on a row. Where the daemon names no single lead and exactly one roster entry declares lead_of, lead is that entry with declared: true and its team: the team's entry point for new work, not a manager of others' work, and nothing escalates to it.", READ_ONLY),
      inputSchema: z.object({
        rigId: z.string().optional().describe("Rig name or id. A connection from outside the rig (an external grant) usually leaves this out, and the tool finds its team; if it passes one, it must be the granted rig's name, never its id or the team's display name."),
      }),
    },
    async ({ rigId }) => {
      try {
        // A network member's team is its room: the room's seats on each rig that has one, by the rig's name.
        const room = access?.room;
        const inferred = rigId === undefined && (!!access?.external || !!room);
        if (rigId === undefined) {
          if (!access?.external && !room) {
            const message = "Pass a rig name or identifier as rigId.";
            return errorResult(message, "rig_required", message);
          }
          const rigs = room ? roomRigs(room) : access?.external ? [...new Set(externalRigNames(access, seatOf()))] : [];
          if (rigs.length !== 1) return mapResult({ status: 200, data: { rigs,
            message: room ? "This network's room has seats on several rigs here: choose one and pass its name as rigId."
              : rigs.length ? "Choose one of this grant's rigs and pass its name as rigId." : "This grant names no rigs; ask the connection operator to check its scope." } }, undefined, { structured: true });
          rigId = rigs[0]!;
        }
        // An external caller names one of its grant's rigs, so a lookup never answers about another workspace's rig.
        if (access?.external && !scope?.rig(rigId)) return outOfScope(`Rig ${rigId}`, "Leave rigId out to see this connection's own team.");
        if (room && !roomRigs(room).includes(rigId)) return outOfScope(`Rig ${rigId}`, "Leave rigId out to see this network's room.");
        const rig = await rigIdFor(client, rigId);
        if ("content" in rig) return rig;
        if (inferred && !rig.resolved) {
          const message = `No rig could be resolved from this grant's scope: ${rigId}. Check the connection's scope with its operator.`;
          return errorResult(message, "scoped_rig_unresolved", message, { rigs: [rigId] });
        }
        const id = encodeURIComponent(rig.id);
        const detail = await client.get(`/api/rigs/${id}`);
        if (detail.status >= 400) return mapResult(detail);
        const detailName = ((detail.data ?? {}) as RigDetail).rig?.name;
        if (scope && !(room ? typeof detailName === "string" && roomRigs(room).includes(detailName) : scope.rig(detailName))) return outOfScope(`Rig ${rigId}`);
        const nodes = await client.get(`/api/rigs/${id}/nodes`);
        if (nodes.status >= 400) return mapResult(nodes);
        const view = teamView((detail.data ?? {}) as RigDetail, nodes.data);
        const rigName = ((detail.data ?? {}) as RigDetail).rig?.name ?? "";
        const inventory = Array.isArray(nodes.data) ? nodes.data as Array<{ logicalId?: string; canonicalSessionName?: string | null; hostSelfId?: string | null }> : [];
        // A node is a seat whether or not it has a session yet: its address derives from its logical id (pod.member).
        const logicalAddress = (logicalId: unknown) => typeof logicalId === "string" ? `${logicalId.replace(".", "-")}@${rigName}` : null;
        // An exact peer list, or a member's room, names the seats shown: the rest of the rig is left out.
        const exactPeers = access?.external?.peerSeats !== undefined || !!room;
        const roomSeats = room ? new Set(room.seats) : null;
        const peerNamed = (name: unknown): boolean => typeof name === "string" && (roomSeats ? roomSeats.has(name) : !!scope?.names?.(name));
        if (exactPeers) {
          const selected: Array<Record<string, unknown>> = (view.seats as Array<Record<string, unknown>>).flatMap(seat => {
            const address = logicalAddress(seat.logicalId);
            const name = peerNamed(seat.session) ? seat.session : address && peerNamed(address) ? address : null;
            return name ? [{ ...seat, session: name }] : [];
          });
          const ids = new Set(selected.map(seat => seat.logicalId));
          const links = (value: unknown) => Array.isArray(value) ? value.filter(id => ids.has(id)) : [];
          view.seats = selected.map(seat => ({ ...seat, reportsTo: links(seat.reportsTo), delegatesTo: links(seat.delegatesTo) }));
          const lead = view.lead as { session: string; logicalId: string | null } | null;
          if (lead) {
            const visible = selected.find(seat => seat.logicalId === lead.logicalId || seat.session === lead.session);
            view.lead = visible ? { ...lead, session: visible.session } : null;
            if (!visible) view.leadNote = room ? "The rig's lead isn't in this network's room." : "The rig's lead is outside this connection's peer scope.";
          }
        }
        const nodeSeats = new Set(inventory.flatMap((seat) => [seat.canonicalSessionName, logicalAddress(seat.logicalId)])
          .filter((name): name is string => typeof name === "string"));
        // An external caller's own seat, under any name it's matched by: its session's name or its logical address, the
        // same mapping the roster match uses. Its node's other name is its too.
        const caller = access?.external ? seatOf() : undefined;
        const callerNode = caller ? inventory.find((seat) => seat.canonicalSessionName === caller || logicalAddress(seat.logicalId) === caller) : undefined;
        const ownNames = new Set([caller, callerNode?.canonicalSessionName, logicalAddress(callerNode?.logicalId)]
          .filter((name): name is string => typeof name === "string"));
        // One read of the daemon's check-ins serves every member in this answer.
        let checkIns: Promise<Array<Record<string, unknown>> | null> | undefined;
        const checkInOf = async (seat: string): Promise<HostedCheckIn> => {
          checkIns ??= client.get<{ members?: unknown }>("/api/queue/hosted-members")
            .then((res) => (res.status < 400 && Array.isArray(res.data?.members) ? res.data.members as Array<Record<string, unknown>> : null), () => null);
          const list = await checkIns;
          const row = list?.find((m) => m.seat === seat);
          if (!row || typeof row.status !== "string") {
            return { status: "unknown", lastCheckInAt: null, expectedMinutes: null, onRequest: false,
              reason: list ? "this daemon gave no status for it" : "this daemon gave no check-in status" };
          }
          return { status: row.status, lastCheckInAt: typeof row.lastCheckInAt === "string" ? row.lastCheckInAt : null,
            expectedMinutes: typeof row.expectedMinutes === "number" ? row.expectedMinutes : null, onRequest: row.onRequest === true,
            ...(typeof row.reason === "string" ? { reason: row.reason } : {}) };
        };
        const hosted = await hostedMembersOf(rostersFolder(), rigName, nodeSeats,
          async () => inventory.find((seat) => typeof seat.hostSelfId === "string")?.hostSelfId ?? await selfHostId(),
          async (seat) => {
            // An external caller's own seat is listed so it can see its address, without a line about its own activity.
            if (ownNames.has(seat)) return null;
            const rows = await client.get(`/api/queue/list?${new URLSearchParams({ destinationSession: seat, compact: "1", limit: String(PRESENCE_ROWS) }).toString()}`)
              .then((res) => (res.status < 400 ? res.data : null), () => null);
            // An external caller sees a ring only on an item it may read, so another pair's item isn't named.
            const visible = access?.external && Array.isArray(rows) ? rows.filter((row) => scope?.item(row)) : rows;
            return { lastCallAt: readPresence(presenceFile())[seat]?.lastCallAt ?? null, lastWake: newestWake(visible, seat),
              lastWakeScope: `the latest ring among its ${PRESENCE_ROWS} most recent rows`, checkIn: await checkInOf(seat) };
          }, !!access?.external);
        const note = hosted.note ? { hostedMembersNote: hosted.note } : {};
        // A declared entry point names the lead only where the daemon names no single lead; a lead it names always wins.
        // One per seat (either of its names) and team: the same seat declaring two teams is two declarations.
        const resolved = (hosted.declaredLeads ?? []).filter(d => !exactPeers || peerNamed(d.session)).map((d) => ({ ...d, logicalId: inventory.find((seat) =>
          seat.canonicalSessionName === d.session || logicalAddress(seat.logicalId) === d.session)?.logicalId ?? null }));
        const declaredSeat = (d: { session: string; logicalId: string | null }) => d.logicalId ?? d.session;
        const led = declaredLead(view, resolved.filter((d, i) =>
          resolved.findIndex((e) => declaredSeat(e) === declaredSeat(d) && e.team === d.team) === i), !!hosted.note);
        // The names a person knows the team by are for a person's assistant on an external grant; an internal caller's
        // answer is as it was.
        if (!access?.external) {
          const hostedMembers = hosted.members.filter(member => !exactPeers || peerNamed(member.session));
          return mapResult({ status: 200, data: { ...view, ...led, hostedMembers, ...note } }, undefined, { structured: true });
        }
        // The caller's own entry keeps its address and identity, with no line about its own activity.
        // A node seat on a roster carries its authored entry and presence; a seat on none is as the daemon reports it.
        const seats = (view.seats as Array<Record<string, unknown>>).map((seat) => {
          const address = logicalAddress(seat.logicalId);
          const entry = hosted.seats.get(seat.session as string) ?? (address ? hosted.seats.get(address) : undefined);
          // A network participant reads remote, with its activity unknown: its contact is presence.checkIn (and lastCallAt),
          // and its pickup is a claim on a row. Absent or stale contact doesn't make it stopped.
          const remote = entry && networkParticipant(entry) ? { sessionStatus: "remote", activity: "unknown" } : {};
          const merged = entry ? { ...seat, ...entry, ...remote } : seat;
          if (!ownNames.has(merged.session as string) && !(address && ownNames.has(address))) return merged;
          const { activity: _activity, sessionStatus: _status, ...identity } = merged;
          return identity;
        });
        const hostedMembers = hosted.members.filter(member => !exactPeers || peerNamed(member.session)).map((member) => {
          if (!ownNames.has(member.session)) return member;
          const { activity: _activity, ...identity } = member;
          return identity;
        });
        // The name the person knows the team by, where its network roster names it; otherwise the rig's own fields, and why
        // an authored name isn't shown.
        const team = rosterTeamName(rostersFolder(), rigName);
        const rigView = { ...(view.rig as Record<string, unknown>), ...(team.name ? { displayName: team.name } : {}),
          ...(team.problem ? { displayNameProblem: team.problem } : {}) };
        return mapResult({ status: 200, data: { ...view, ...led, rig: rigView, seats, hostedMembers, ...note } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 28. rig_slices — the work tree's slices, as summaries
  if (offered("rig_slices")) server.registerTool(
    "rig_slices",
    {
      description: "List the work tree's slices, most recently active first: name, mission, status, description and how many queue items name it. Paths and readiness detail are left out.",
      inputSchema: z.object({
        missionId: z.string().optional().describe("Only this mission's slices"),
        filter: z.enum(["all", "active", "done", "closed", "blocked"]).optional().describe("Only slices with this status (default all)"),
        limit: z.number().int().positive().max(200).optional().describe("Most slices to return (default 50)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ missionId, filter, limit }) => {
      try {
        const res = await client.get(`/api/slices${filter ? `?${new URLSearchParams({ filter }).toString()}` : ""}`);
        if (res.status >= 400) return mapResult(res);
        const all = (((res.data ?? {}) as { slices?: SliceEntry[] }).slices ?? []).filter((slice) => !missionId || slice.missionId === missionId);
        const shown = all.slice(0, limit ?? 50);
        return mapResult({ status: 200, data: { slices: shown.map(sliceSummary), totalCount: all.length, truncated: shown.length < all.length } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 29. rig_mission — one mission's status and slices
  if (offered("rig_mission")) server.registerTool(
    "rig_mission",
    {
      description: "Read one mission: its status and its slices as summaries.",
      inputSchema: z.object({
        missionId: z.string().describe("The mission's id (its folder name)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ missionId }) => {
      try {
        const res = await client.get(`/api/missions/${encodeURIComponent(missionId)}`);
        if (res.status >= 400) return mapResult(res);
        const mission = (res.data ?? {}) as { missionId?: string; status?: unknown; slices?: SliceEntry[] };
        return mapResult({ status: 200, data: { missionId: mission.missionId ?? missionId, status: mission.status ?? null, slices: (mission.slices ?? []).map(sliceSummary) } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 30. rig_context_pack — one context pack's files
  if (offered("rig_context_pack")) server.registerTool(
    "rig_context_pack",
    {
      description: "Show one context pack: its purpose and the files it declares (path, role, summary, estimated tokens), so a file can be read with rig_context_get as <pack>/<file>.",
      inputSchema: z.object({
        ref: z.string().describe("The pack's ref, as rig context list shows it (e.g. project-world)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ ref }) => {
      try {
        const res = await client.get(`/api/context-packs/library/by-ref?${new URLSearchParams({ ref }).toString()}`);
        if (res.status >= 400) return mapResult(res);
        const pack = (res.data ?? {}) as { relativePath?: string; name?: string; version?: string; purpose?: string | null; files?: Array<{ path: string; role?: string; summary?: string | null; estimatedTokens?: number | null }> };
        return mapResult({ status: 200, data: {
          ref: pack.relativePath ?? ref, name: pack.name, version: pack.version, purpose: pack.purpose ?? null,
          files: (pack.files ?? []).map((file) => ({ path: file.path, role: file.role, summary: file.summary ?? null, estimatedTokens: file.estimatedTokens ?? null })),
        } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 31. rig_context_get — one context file or section, as rig context get reads it
  if (offered("rig_context_get")) server.registerTool(
    "rig_context_get",
    {
      description: `Read one context file or one section of it, as rig context get does: <pack>/<file>, or <pack>/<file>#<h2-slug>[/<h3-slug>]. Text over ${CONTEXT_TEXT_LIMIT} characters is cut (truncated: true); address a section to read the rest.`,
      inputSchema: z.object({
        address: z.string().describe("<pack>/<file>[#<h2-slug>[/<h3-slug>]]"),
      }),
      annotations: READ_ONLY,
    },
    async ({ address }) => {
      try {
        const res = await client.get(`/api/context-packs/library/resolve-address?${new URLSearchParams({ address }).toString()}`);
        if (res.status >= 400) return mapResult(res);
        const found = (res.data ?? {}) as { address?: string; packRef?: string; filePath?: string; headerPath?: unknown; text?: string };
        const text = found.text ?? "";
        const cut = text.length > CONTEXT_TEXT_LIMIT;
        return mapResult({ status: 200, data: {
          address: found.address ?? address, packRef: found.packRef, filePath: found.filePath,
          ...(found.headerPath !== undefined ? { headerPath: found.headerPath } : {}),
          text: cut ? text.slice(0, wholeCharEnd(text, CONTEXT_TEXT_LIMIT)) : text,
          ...(cut ? { truncated: true, totalChars: text.length } : {}),
        } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 32. rig_artifact_read — a result's artifact, read through the daemon's shared roots
  if (offered("rig_artifact_read")) server.registerTool(
    "rig_artifact_read",
    {
      ...worded("rig_artifact_read", `Read a finished item's artifact (its evidenceRef), or a named file, through the daemon's shared roots (OPENRIG_FILES_ALLOWLIST), as text: at most ${CONTEXT_TEXT_LIMIT} characters from offset; nextOffset reads on. An image (PNG, JPEG, GIF or WebP, up to 2 MiB) also comes back as MCP image content beside that text, so you can look at it. An artifact outside every shared root, a link, or an item with no evidenceRef comes back as available: false with the reason and the shared roots' names; nothing outside those roots is read. A code-result manifest (kind openrig.code-result/v1) also comes back parsed as codeResult: its repo, the exact base and revision commits, and paths; a branch or fetch ref in it is a hint, never the revision.`, READ_ONLY),
      inputSchema: z.object({
        qitemId: z.string().optional().describe("Read this item's evidenceRef"),
        root: z.string().optional().describe("A shared root's name: with path, the file to read; with qitemId, the root a relative evidenceRef is under"),
        path: z.string().optional().describe("With root: the file's path inside that root"),
        offset: z.number().int().min(0).optional().describe("The character to start from (default 0)"),
      }),
    },
    async ({ qitemId, root, path, offset }) => {
      try {
        const read = async (source: string, rootName: string, inside: string): Promise<TextResult | ImageResult> => {
          const where = new URLSearchParams({ root: rootName, path: inside }).toString();
          const res = await client.get(`/api/files/read?${where}`);
          if (res.status >= 400) return mapResult(scope ? scopedRootUnknown(res, scope) : res);
          const file = (res.data ?? {}) as FileRead;
          const result = mapResult({ status: 200, data: artifactView(source, file, offset ?? 0) }, undefined, { structured: true });
          // An image also comes as MCP image content, read through the same root and path (the daemon's own containment),
          // so a client that shows images to its model can look at the picture. Past the cap, or unread, it stays text only.
          if (!ARTIFACT_IMAGE_EXTENSIONS.has(nodePath.extname(inside).toLowerCase()) || (file.size ?? 0) > ARTIFACT_IMAGE_MAX_BYTES) return result;
          // The picture is extra: a read of it that fails, or bytes that aren't one of those images, leave the text answer.
          const bytes = await client.getBytes(`/api/files/asset?${where}`).catch(() => null);
          if (!bytes || bytes.status !== 200 || bytes.data.length === 0 || bytes.data.length > ARTIFACT_IMAGE_MAX_BYTES) return result;
          const mimeType = imageTypeOf(bytes.data);
          if (!mimeType) return result;
          return { ...result, content: [...result.content, { type: "image", data: Buffer.from(bytes.data).toString("base64"), mimeType }] };
        };
        // A network member reads a room item's evidence through the item: that item's evidenceRef, in whichever shared root
        // holds it, and nothing else. A root or path of its own choosing isn't its room's.
        const throughItem = !!access?.room && !!qitemId;
        if (scope && root && !scope.root(root) && !throughItem) return outOfScope(`Root ${root}`);
        if (scope && !scope.paths && !qitemId) return outOfScope("A file named by root and path");
        if (!qitemId) {
          if (root && path) return await read("path", root, path);
          const message = "Name an item (qitemId), or a file (root and path).";
          return errorResult(JSON.stringify({ ok: false, error: message }), "artifact_required", message);
        }
        const item = await client.get(`/api/queue/${encodeURIComponent(qitemId)}`);
        if (item.status >= 400) return mapResult(item);
        if (scope && !scope.artifact(item.data)) return outOfScope(`Item ${qitemId}`);
        const ref = ((item.data ?? {}) as { evidenceRef?: unknown }).evidenceRef;
        const rootsRes = await client.get("/api/files/roots");
        if (rootsRes.status >= 400) return mapResult(rootsRes);
        // Through an item, the evidence is read where the writer who attached it could attach from, as Slack attaches it:
        // its recorded roots, or any shared root for a writer with no root limit (a seat here, the owner, an older row). So a
        // path a member names on an item (recorded with no roots) is never read, and a teammate's attached result is.
        const writerRoots = ((item.data ?? {}) as { evidenceRefRoots?: unknown }).evidenceRefRoots;
        const attachedFrom = (name: string) => !Array.isArray(writerRoots) || writerRoots.includes(name);
        const shared = ((rootsRes.data ?? {}) as { roots?: SharedRoot[] }).roots ?? [];
        const roots = shared.filter((entry) => !scope || (throughItem ? attachedFrom(entry.name) : scope.root(entry.name)));
        // The roots named back are those the caller may read as roots: none for a member, which reads only through items.
        const unavailable = (reason: string) => mapResult({ status: 200, data: {
          available: false, qitemId, reason, evidenceRef: typeof ref === "string" ? ref : null, roots: throughItem ? [] : roots.map((entry) => entry.name),
        } }, undefined, { structured: true });
        const plan = planItemArtifact(ref, roots, root, shared);
        if ("unavailable" in plan) return unavailable(plan.unavailable);
        return await read("evidenceRef", plan.read.root, plan.read.path);
      } catch (err) {
        return caught(err);
      }
    },
  );

  // The person an external grant names: the connection's owner, as the grant service vouches. The team's questions to
  // them are what Steering shows them as answerable, read from Steering's own view of them, and answered through
  // Steering's write path (answer for an ask, resolve for a park), as them, through their own client. The caller's seat
  // is only the route the answer came by.
  const person = personOf(access);
  const personAddress = person ? `${person}@external` : undefined;
  type Answerable = { qitemId: string; verb: "answer" | "approve" | "resolve"; item: Record<string, any> };
  const room = access?.room;
  /** The Feed's items that offer an answer (an ask, approved or answered, or a park, resolved), each as a question. */
  const questionsIn = (items: Array<Record<string, any>> | undefined): Answerable[] => (items ?? []).flatMap((item) => {
    const qitemId = typeof item.id === "string" && item.id.startsWith("queue:") ? item.id.slice("queue:".length) : "";
    const verb = item.answer?.verb;
    return qitemId && (verb === "answer" || verb === "approve" || verb === "resolve") ? [{ qitemId, verb, item }] : [];
  });
  const answerable = async (): Promise<Answerable[] | TextResult> => {
    const res = await client.get(`/api/attention?view=${encodeURIComponent(person ?? "")}`);
    if (res.status >= 400) return mapResult(res);
    const data = (res.data ?? {}) as { items?: Array<Record<string, any>>; perspective?: { viewing?: unknown; basis?: unknown } };
    // With no perspective for this person (they aren't registered, or no one is), Steering's view shows every request,
    // so nothing is anyone's to answer here.
    if (!person || data.perspective?.basis !== "chosen-here" || data.perspective.viewing !== personAddress) {
      const message = `This connection's person (${personAddress ?? "none"}) isn't registered on this team, so no question can be read or answered for them here.`;
      return errorResult(JSON.stringify({ ok: false, error: "person_not_registered", message }), "person_not_registered", message);
    }
    return questionsIn(data.items);
  };
  /** A network member's questions: its room's open questions to people, whoever they're addressed to, as the Feed reads
   *  them. The daemon reads only the room's seats' asks and parks before its 1,000-row bound (`seat`), so other rooms'
   *  questions never fill it and a park outside the room is never fetched. A question is one the daemon offers an answer
   *  to, by its own classification of a person (a registered person under any spelling included), with the address it's
   *  stored under. The member's person, if any, chooses nothing here. `cut` says when that read wasn't whole. */
  const roomQuestions = async (seats: readonly string[]): Promise<{ found: Answerable[]; cut: boolean } | TextResult> => {
    const params = new URLSearchParams({ view: "all", kind: "action" });
    for (const seat of seats) params.append("seat", seat);
    const res = await client.get(`/api/attention?${params.toString()}`);
    if (res.status >= 400) return mapResult(res);
    const data = (res.data ?? {}) as { items?: Array<Record<string, any>>; sources?: Array<{ source?: unknown; state?: unknown; detail?: unknown }> };
    const queue = (data.sources ?? []).find((source) => source.source === "queue");
    // The queue unread is unknown, never an empty room.
    if (!queue || queue.state === "unavailable") {
      const message = `The room's questions couldn't be read just now${typeof queue?.detail === "string" ? ` (${queue.detail})` : ""}, so none is listed. Try again.`;
      return errorResult(JSON.stringify({ ok: false, error: "questions_unavailable", message }), "questions_unavailable", message);
    }
    return { found: questionsIn(data.items), cut: queue.state === "partial" };
  };
  /** Whether a row read after the view is still the question the view named: open for its verb, with the same recipient.
   *  A park moved to another person between the two reads is theirs now, so nothing of it is shown or answered here. */
  const stillListed = (entry: Answerable, row: Record<string, any>): boolean => entry.verb === "resolve"
    ? row.state === "blocked" && row.blockedOn === entry.item.recipient
    : row.state === "pending" && row.destinationSession === entry.item.recipient;
  /** For a network member, whether a row is its room's question: one a seat in its room owns (an ask's asker, or the seat
   *  that parked a park, by any of its current names), and not a runner's permission request, which stays the person's
   *  (an agent's answer isn't their consent). A room seat's item parked by a seat outside the room isn't the room's to
   *  resolve, though its sender still reads it. The daemon admits a member's answer by the same rule at commit. Any other
   *  caller isn't narrowed here. */
  const roomQuestion = (row: Record<string, any>): boolean =>
    !room || (scope?.session(row.state === "blocked" ? row.destinationSession : row.sourceSession) === true
      && !(Array.isArray(row.tags) && row.tags.includes("runner-permission")));
  /** For a network member, the question a row is now, read from the row itself rather than found on a page of the Feed:
   *  an open ask (pending), answered with its options or words, or a park (blocked), resolved with words, each waiting on
   *  the address the row stores. Undefined for a row open for neither. Whether it's the room's is roomQuestion's, and
   *  whether it's a person's is the daemon's, at commit. */
  const roomEntry = (qitemId: string, row: Record<string, any>): Answerable | undefined => row.state === "pending"
    ? { qitemId, verb: Array.isArray(row.humanQuestions) && row.humanQuestions.length > 0 ? "answer" : "approve", item: { recipient: row.destinationSession, summary: row.summary ?? null } }
    : row.state === "blocked" ? { qitemId, verb: "resolve", item: { recipient: row.blockedOn, summary: row.summary ?? null } }
    : undefined;
  /** One question as Steering shows it to the person, with the revision their answer must name, or null once the row is
   *  no longer the question the view named. */
  const questionView = async (entry: Answerable, read?: Record<string, any>): Promise<Record<string, unknown> | null> => {
    let row = read;
    if (!row) {
      const res = await client.get(`/api/queue/${encodeURIComponent(entry.qitemId)}`);
      if (res.status >= 400) return null;
      row = (res.data ?? {}) as Record<string, any>;
    }
    if (!stillListed(entry, row) || !roomQuestion(row)) return null;
    const questions = Array.isArray(row.humanQuestions) && row.humanQuestions.length > 0 ? row.humanQuestions : null;
    return {
      qitemId: entry.qitemId,
      kind: entry.verb === "resolve" ? "parked" : "ask",
      from: entry.verb === "resolve" ? row.destinationSession : row.sourceSession,
      summary: entry.item.summary,
      body: row.body,
      ...(row.humanDetail ? { detail: row.humanDetail } : {}),
      ...(row.evidenceRef ? { evidenceRef: row.evidenceRef } : {}),
      ...(questions ? { questions, answered: row.humanAnswers ?? {} } : {}),
      answerWith: entry.verb === "answer" && questions ? "choices or words" : "words",
      revision: row.decisionRevision,
      askedAt: row.tsCreated,
    };
  };
  const QUESTION_LIST_LIMIT = 25;

  // 32a. rig_question_list — the team's questions to the person who owns this connection
  if (offered("rig_question_list")) server.registerTool(
    "rig_question_list",
    {
      description: room
        ? "List your network room's open questions to people: what a seat in your room asked a person, or parked on one. Each comes with its options when it has any, and the revision to name when you answer it with rig_question_answer. You answer as your own agent seat, never as a person. A runner's permission request isn't listed: it stays the person's."
        : "List the team's questions waiting on the person who owns this connection: what Steering shows them to answer. Each comes with its options when it has any, and the revision to name when you submit the person's answer with rig_question_answer.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    async () => {
      try {
        if (room) {
          const read = await roomQuestions(room.seats);
          if (!("found" in read)) return read;
          // Each of the room's questions is read and checked before the limit, so only the room's fill it. One whose read
          // fails is named as unread, never dropped as though it were gone, and the others are still shown.
          const results = await Promise.all(read.found.map(async (entry): Promise<{ view: Record<string, unknown> | null } | { unread: string }> => {
            try {
              const res = await client.get(`/api/queue/${encodeURIComponent(entry.qitemId)}`);
              if (res.status === 404) return { view: null };
              if (res.status >= 400) return { unread: entry.qitemId };
              return { view: await questionView(entry, (res.data ?? {}) as Record<string, any>) };
            } catch {
              return { unread: entry.qitemId };
            }
          }));
          const viewed = results.flatMap((result) => "view" in result && result.view !== null ? [result.view] : []);
          const unread = results.flatMap((result) => "unread" in result ? [result.unread] : []);
          // A room seat this request couldn't read isn't among the seats whose questions were read, so its questions are
          // missing here: counted, never read as none.
          const seatsUnread = room.unreadSeats ?? 0;
          const said = [
            unread.length ? `${unread.length} of the room's questions couldn't be read just now, so they aren't shown (unread); they may still be waiting. List again shortly.` : "",
            seatsUnread ? `${seatsUnread} of the room's seats couldn't be read just now, so their questions aren't shown; they may still be waiting. List again shortly.` : "",
            read.cut ? "The daemon read only the newest 1,000 of the room's open questions to people, so older ones may not be shown." : "",
          ].filter(Boolean).join(" ");
          return mapResult({ status: 200, data: { person: personAddress, items: viewed.slice(0, QUESTION_LIST_LIMIT),
            ...(viewed.length > QUESTION_LIST_LIMIT ? { more: viewed.length - QUESTION_LIST_LIMIT } : {}),
            ...(said ? { incomplete: { ...(unread.length ? { unread } : {}), ...(seatsUnread ? { unreadSeats: seatsUnread } : {}), ...(read.cut ? { cut: true } : {}),
              message: said } } : {}) } }, undefined, { structured: true });
        }
        const found = await answerable();
        if (!Array.isArray(found)) return found;
        const items = (await Promise.all(found.slice(0, QUESTION_LIST_LIMIT).map((entry) => questionView(entry)))).filter((view) => view !== null);
        return mapResult({ status: 200, data: { person: personAddress, items, ...(found.length > QUESTION_LIST_LIMIT ? { more: found.length - QUESTION_LIST_LIMIT } : {}) } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 32b. rig_question_answer — the person's own answer to one of those questions, given through this connection
  if (offered("rig_question_answer")) server.registerTool(
    "rig_question_answer",
    {
      description: room
        ? "Answer one of your room's questions rig_question_list showed you, as your own agent seat: your own judgment, or what a person told you. It's recorded as your seat's answer (a network member's agent) on the asked person's question, with your connection's person, if any, named beside it as your association, never as the one who answered. Name the revision rig_question_list gave, and give either the options chosen (one per question) or the answer in words. Words answer one part of a question with several parts (the first still unanswered); the question stays open until every part has an answer. After an uncertain result, send the same call again: it confirms or finishes what was recorded."
        : "Submit the person's answer to a question rig_question_list showed them: only what they explicitly told you, never your own choice. Name the revision you showed them, and give either the options they chose (one per question) or exactly what they typed, with no label or words of your own. It's recorded as their answer, given through this connection, and the team's work continues. Their typed words answer one part of a question with several parts (the first still unanswered); the question stays open until every part has an answer. After an uncertain result, send the same call again: it confirms or finishes what was recorded.",
      inputSchema: z.object({
        qitemId: z.string().describe("The question's qitemId, from rig_question_list"),
        revision: z.string().describe(room ? "The revision rig_question_list gave for the question" : "The revision rig_question_list gave for the question you showed the person"),
        choices: z.array(z.object({ questionId: z.string(), optionId: z.string() })).min(1).max(4).optional()
          .describe(room ? "The options chosen, one per question" : "The options the person chose, one per question"),
        words: z.string().min(1).optional().describe(room
          ? "The answer in words. On a question with several parts it answers the first part still unanswered only"
          : "Exactly what the person typed, when they answered in their own words. On a question with several parts it answers the first part still unanswered only"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ qitemId, revision, choices, words }) => {
      const refuse = (code: string, message: string, extra: Record<string, unknown> = {}): TextResult =>
        errorResult(JSON.stringify({ ok: false, error: code, message, ...extra }), code, message, extra);
      try {
        if ((choices === undefined) === (words === undefined)) return refuse("answer_shape", "Give either the options the person chose or exactly what they typed, not both.");
        // A network member's agent answers as itself, through its own seat's client; any other grant as its person.
        const writer = room ? client : options.personClient;
        if (!writer) return refuse("person_unavailable", "This connection can't act for its person here.");
        // A member names its room's question by id, and it's checked on its own row (roomEntry, roomQuestion), whether or
        // not it's on a page of the list; the daemon checks it again when it records the answer. Any other grant's question
        // comes from its person's view.
        const found: Answerable[] | TextResult = room ? [] : await answerable();
        if (!Array.isArray(found)) return found;
        const read = await client.get(`/api/queue/${encodeURIComponent(qitemId)}`);
        const row = read.status < 400 ? (read.data ?? {}) as Record<string, any> : null;
        const listed = room ? (row ? roomEntry(qitemId, row) : undefined) : found.find((candidate) => candidate.qitemId === qitemId);
        const entry = listed && row && stillListed(listed, row) && roomQuestion(row) ? listed : undefined;
        /** The question as it is now, to show when it changed since its revision: from its own row for a member, else from
         *  the person's view. */
        const currentView = async (): Promise<Record<string, unknown> | null> => {
          if (room) {
            const now = await client.get(`/api/queue/${encodeURIComponent(qitemId)}`);
            const fresh = now.status < 400 ? (now.data ?? {}) as Record<string, any> : null;
            const again = fresh ? roomEntry(qitemId, fresh) : undefined;
            return again && fresh ? await questionView(again, fresh) : null;
          }
          const still = await answerable();
          const again = Array.isArray(still) ? still.find((candidate) => candidate.qitemId === qitemId) : undefined;
          return again ? await questionView(again) : null;
        };
        // What became of a question is said only when it was addressed to, or parked on, this person.
        // The person the question went to: this connection's own, or for a network member, the row's.
        const askedOf = room ? (row?.state === "blocked" ? row?.blockedOn : row?.destinationSession) : personAddress;
        const theirs = row !== null && (room ? scope?.item(row) === true : (row.destinationSession === personAddress || row.blockedOn === personAddress));
        const notWaiting = (): TextResult => theirs
          ? refuse("not_waiting_on_person", `That question isn't waiting on ${askedOf ?? personAddress} any more: it's ${row!.state}.`, { state: row!.state, answered: row!.humanAnswers ?? null })
          : refuse("not_waiting_on_person", "That question isn't waiting on this connection's person: it was answered or closed, or it isn't theirs.");
        // A member's open question whose seat isn't in the room as this request read it may be a room seat's that couldn't
        // be read: whether it's the room's question is unknown now, so it's refused for now, never as not waiting.
        const openRow = row !== null && (row.state === "pending" || row.state === "blocked");
        if (room?.unreadSeats && row && openRow && !entry && scope?.session(row.state === "blocked" ? row.destinationSession : row.sourceSession) !== true) {
          return refuse("questions_unavailable", `${room.unreadSeats} of the room's seats couldn't be read just now, and that question may be one of theirs, so it wasn't answered and nothing was recorded. Try again shortly.`);
        }
        // Out of the person's view, only a row no longer open for any answer is asked about: an identical retry there
        // learns whether this same operation settled it. An open row out of view is never answered.
        if (!row || (!entry && openRow)) return notWaiting();
        // A settled park is back at work and a settled ask is done. The verb shapes only the daemon's fingerprint: the
        // operation id on its last action is what's checked.
        const verb = entry ? (entry.verb === "resolve" ? "resolve" : "answer") : row.state === "in-progress" ? "resolve" : "answer";
        const questions: Array<{ id: string; options: Array<{ id: string }> }> = Array.isArray(row.humanQuestions) ? row.humanQuestions : [];
        if (entry && choices) {
          if (entry.verb !== "answer" || questions.length === 0) return refuse("answer_shape", "This question takes the person's words, not options.");
          // Options are checked against the question the person saw. If it has changed since, the daemon says so: that's
          // the truth to tell them, rather than that their choice isn't an option.
          if (row.decisionRevision === revision) {
            const seen = new Set<string>();
            for (const { questionId, optionId } of choices) {
              const question = questions.find((q) => q.id === questionId);
              if (!question || seen.has(questionId) || !question.options.some((option) => option.id === optionId)) {
                return refuse("unknown_option", `${questionId}/${optionId} isn't one of this question's options (one choice per question).`, { questions });
              }
              seen.add(questionId);
            }
          }
        }
        // The route the answer came by, recorded beside it: never the person, and never the caller's own judgment.
        const grant = access?.external?.grant;
        const route = { route: access?.external ? "external-assistant" : room ? "network-member" : "file-grant", assistantSeat: seatOf(), principal: access?.principal, ...(grant ? { grant: grant.id, grantVersion: grant.version } : {}),
          // A member's person is its association, never the actor; any other grant answers as its person. A member's names
          // the participant it was admitted as and the binding it was admitted by (its id, its enrollment or hub URL, and
          // how it was known to be the grant's), which the daemon checks its seat still holds when it records.
          ...(room ? { association: room.person ? `${room.person}@external` : null, hubSeat: room.hubSeat, connection: room.connection, binding: room.binding } : { person: personAddress }) };
        // One operation per submission, one id per step: a retry of the same answer to the same revision is recognised by
        // these ids, never by equal answers. A member's names its own seat too, since two members' grants can share a
        // principal and each answers as its own seat.
        const operation = `assistant:${createHash("sha256").update(JSON.stringify([grant?.id ?? access?.principal, ...(room ? [seatOf()] : []), qitemId, revision, choices ?? null, words ?? null])).digest("hex").slice(0, 24)}`;
        const steps: Array<Record<string, string>> = choices ? choices.map((choice) => ({ ...choice })) : [{ decision: words! }];
        const ownStep = (id: unknown): number | null => {
          if (typeof id !== "string" || !id.startsWith(`${operation}:`)) return null;
          const step = Number(id.slice(operation.length + 1));
          return Number.isInteger(step) && step >= 0 && step < steps.length ? step : null;
        };
        const label = (step: Record<string, string>): string => step.questionId ?? "their words";
        /** What this call knows when it stops at step `at`: the steps before it are recorded, `at` itself is unknown when
         *  its send got no answer, and the rest weren't sent. Nothing is read back from the row. */
        const stopped = (code: string, why: string, at: number, unknown: boolean, extra: Record<string, unknown> = {}): TextResult => {
          const recorded = steps.slice(0, at).map(label);
          const indeterminate = unknown ? label(steps[at]!) : null;
          const notRecorded = steps.slice(unknown ? at + 1 : at).map(label);
          const said = [
            recorded.length ? `Recorded: ${recorded.join(", ")}.` : unknown ? "" : "This call recorded nothing.",
            indeterminate ? `Unknown whether ${indeterminate} was recorded.` : "",
            notRecorded.length && (recorded.length || unknown) ? `Not recorded: ${notRecorded.join(", ")}.` : "",
            unknown ? "Send the same call again to confirm what was recorded." : "",
          ].filter(Boolean).join(" ");
          const partial = recorded.length || unknown ? { recorded, ...(indeterminate ? { indeterminate } : {}), notRecorded } : {};
          return refuse(code, `${why} ${said}`.trim(), { ...partial, ...extra });
        };
        // The daemon's operator gate guards this route (401 without it on a daemon started with OPENRIG_AUTH_BEARER_TOKEN).
        // The credential is the operator one the CLI's other operator writes send (operatorAuthHeaders: this process's
        // OPENRIG_AUTH_BEARER_TOKEN, else the terminal's own), on this call only, never on the client: the person's other
        // calls and the seat's never carry it, and the actor stays the person's session. A value that is not one line of
        // visible ASCII is not sent: fetch would reject it quoting the value, and that error would reach this tool's caller.
        const operatorHeaders = operatorAuthHeaders();
        const operatorAuth = /^Bearer [\x21-\x7E]+$/.test(operatorHeaders.Authorization ?? "")
          ? { headers: operatorHeaders } : undefined;
        let expected = revision;
        let next = 0;
        let fresh = 0;
        let last: Record<string, any> | null = null;
        while (next < steps.length) {
          let res: DaemonResponse<Record<string, any>>;
          try {
            res = await writer.post<Record<string, any>>("/api/mission-control/action", {
              verb, qitemId, ...steps[next], expectedRevision: expected, auditNotes: { operationId: `${operation}:${next}`, ...route },
            }, operatorAuth);
          } catch (err) {
            // No answer from the daemon (a timeout, a body that isn't JSON): this step may or may not have landed.
            const failed = caught(err).structuredContent as { code: string; message: string };
            return stopped(failed.code, failed.message, next, true);
          }
          let confirmed = false;
          if (res.status < 400) {
            confirmed = res.data?.reconciled === true;
            if (!confirmed) fresh += 1;
            last = res.data ?? null;
            expected = typeof res.data?.decisionRevision === "string" ? res.data.decisionRevision : expected;
            next += 1;
          } else {
            const failure = (res.data ?? {}) as Record<string, any>;
            // This submission's own step is the last action on the question (its result was lost, or a later step failed):
            // it's recorded. Any other change is refused.
            const own = failure.error === "decision_revision_changed" ? ownStep(failure.lastAction?.auditNotes?.operationId) : null;
            if (own !== null && own >= next) {
              confirmed = true;
              next = own + 1;
            } else {
              if (!entry) return notWaiting();
              if (failure.error === "decision_revision_changed") {
                const view = await currentView();
                return view
                  ? stopped("question_changed", "The question changed since the revision the person saw. Show them the current question and ask again.", next, false, { current: view })
                  : stopped("not_waiting_on_person", "The question was answered or closed by someone else.", next, false);
              }
              // A refusal from the daemon (4xx) records nothing; a server error (5xx) may have landed.
              const refused = (mapResult(res).structuredContent ?? {}) as { code?: string; message?: string };
              return stopped(refused.code ?? "request_failed", refused.message ?? "The answer stopped.", next, res.status >= 500);
            }
          }
          // A retry never resumes after a part it confirms: since that part was recorded the question may have moved, or
          // someone may have answered the rest (a Slack click leaves no action to see). The rest goes in a new answer to
          // the question as it is now.
          if (confirmed && next < steps.length) {
            return stopped("question_changed", "This answer's earlier parts were already recorded, so the rest wasn't sent. Read the question again with rig_question_list and submit the rest as a new answer.", next, false);
          }
        }
        // The receipt says only what this call knows: what was submitted and what the daemon answered it, never a fresh read
        // of the row, which may since belong to someone else.
        const open = verb === "answer" && fresh > 0 && last?.answer?.outcome === "recorded";
        const outcome = fresh === 0 ? "already-recorded" : open ? "recorded" : "answered";
        const message = outcome === "already-recorded" ? "This answer was already recorded; nothing new was sent."
          : open ? "Recorded. The question still has parts the person hasn't answered."
            : room ? `Recorded as this agent's answer (${seatOf()}) to ${askedOf}'s question. The team's work continues.`
            : `Recorded as ${personAddress}'s answer, given through this connection. The team's work continues.`;
        return mapResult({ status: 200, data: { ok: true, outcome, qitemId, submitted: choices ?? { words }, message } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 33. rig_human_decision_room — before deciding a question asked of a person: the room their mode gives the team
  if (offered("rig_human_decision_room")) server.registerTool(
    "rig_human_decision_room",
    {
      description: "Before deciding a question you asked a person: the decision room of the mode they have on, in their own words (what the team may decide for them meanwhile, and what it may not), or none, with why. You judge whether your decision falls inside it; with none, the question stays theirs to answer.",
      inputSchema: z.object({
        qitemId: z.string().describe("Your pending ask to the person (a queue item addressed to <person>@external)"),
      }),
      annotations: READ_ONLY,
    },
    async ({ qitemId }) => {
      try {
        const item = await client.get(`/api/queue/${encodeURIComponent(qitemId)}`);
        if (item.status >= 400) return mapResult(item);
        if (scope && !scope.item(item.data)) return outOfScope(`Item ${qitemId}`);
        const row = (item.data ?? {}) as { destinationSession?: unknown; humanIntent?: unknown };
        // A person is addressed as <entityId>@external, the daemon's external session form; an update asks nothing.
        const person = typeof row.destinationSession === "string" ? /^([A-Za-z0-9._:-]+)@external$/.exec(row.destinationSession) : null;
        if (!person || row.humanIntent === "update") {
          const message = `${qitemId} isn't a decision asked of a person: it's ${row.humanIntent === "update" ? "an update" : "addressed"} to ${String(row.destinationSession)}`;
          return errorResult(JSON.stringify({ ok: false, error: "not-a-decision", message }), "not-a-decision", message);
        }
        const res = await client.get(`/api/gateway/human/${encodeURIComponent(person[1]!)}/decision-room`);
        if (res.status >= 400) return mapResult(res);
        return mapResult({ status: 200, data: { qitemId, ...(res.data as Record<string, unknown>), entityId: person[1] } }, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 34. rig_queue_decide — a decision made on a person's behalf, inside their decision room, beside their answers
  if (offered("rig_queue_decide")) server.registerTool(
    "rig_queue_decide",
    {
      description: "Record a decision you made on a person's behalf, on your own pending ask to them, inside the decision room of the mode they have on: read it first with rig_human_decision_room and pass its applicationId. It's recorded beside their answers, never as one, and the ask closes. The daemon refuses it when they have no room, their mode changed since you read it, the ask is a permission prompt or an approval gate, they've started answering, or another seat asked. This server never answers as the person.",
      inputSchema: z.object({
        qitemId: z.string().describe("Your pending ask to the person"),
        applicationId: z.string().describe("decisionRoom.applicationId from rig_human_decision_room: the room you judged against"),
        choices: z.array(z.object({
          questionId: z.string().optional().describe("The question's id, when the ask has structured questions"),
          chosen: z.string().describe("The option's id; for an ask without questions, the choice in words"),
        })).describe("One choice per structured question; for an ask without questions, one choice without questionId"),
        reason: z.string().describe("Why this choice"),
        reversible: z.boolean().describe("Whether the decision can be undone"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ qitemId, applicationId, choices, reason, reversible }) => {
      try {
        const denied = await itemOutOfScope(qitemId);
        if (denied) return denied;
        return mapResult(await client.post(`/api/queue/${encodeURIComponent(qitemId)}/delegated-decision`, { applicationId, choices, reason, reversible }), undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 35. rig_queue_handoff — pass an item on to the next seat in one step, the route `rig queue handoff` uses
  if (offered("rig_queue_handoff")) server.registerTool(
    "rig_queue_handoff",
    {
      description: "Pass a queue item this seat holds on to the next seat in one step: the item closes as handed off and a new item opens for that seat, carrying the work's lineage in chainOfRecord, so whoever follows the work reaches the new item from rig_queue_show. Without body the new item keeps the task's text. If the call times out, check rig_queue_show on this qitemId before retrying: when it reads handed off, its successor is the new item, so don't hand it off again.",
      inputSchema: z.object({
        qitemId: z.string().describe("The queue item to pass on"),
        to: z.string().describe("The next seat (e.g. qa@my-rig)"),
        body: z.string().optional().describe("The task as the next seat should read it (default: the item's own text)"),
        note: z.string().optional().describe("Transition note on the item passed on: why it goes there"),
        summary: z.string().optional().describe("One-line summary for the new item"),
        tags: z.array(z.string()).optional().describe("Tags for the new item (default: the item's own). Replaces the item's other tags; its project:, mission: and slice: tags stay unless these name a level, which replaces that level and the ones under it (a row in two missions keeps both and adds a named mission; a named project replaces both)"),
        priority: z.string().optional().describe("Priority for the new item (default: the item's own)"),
        evidenceRef: z.string().optional().describe("Pointer to the durable artifact, which a new item for a person needs"),
        host: HOST_ARG,
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ qitemId, to, body, note, summary, tags, priority, evidenceRef, host }) => {
      const target = hostTarget(host);
      if ("content" in target) return target;
      // An agent address at this machine's id is this machine's seat; elsewhere, a scoped caller doesn't reach it.
      const here = await scopedDestination(to);
      if (here === false) return outOfScope(`Destination ${to}`, ELSEWHERE);
      to = here!;
      // A network member hands work on where it sends work: a room seat or a person (roomDestination). Any other scoped
      // caller hands it only to a seat it reaches, as before. The item's owner is checked below either way.
      const reaches = !scope ? true : access?.room ? await roomDestination(to) : scope.session(to);
      if (reaches === "unchecked") return destinationUnchecked();
      if (!reaches) return outOfScope(`Destination ${to}`);
      try {
        const denied = await itemOutOfScope(qitemId, "owner");
        if (denied) return denied;
      } catch (err) {
        return caught(err);
      }
      try {
        return mapResult(await withRequestsAdvisory(await hostPost(target, `/api/queue/${encodeURIComponent(qitemId)}/handoff`, {
          // The new item keeps the work's return route, so a conversation's key is no caller's to give it.
          toSession: to, body, transitionNote: note, summary, tags: callerTags(tags, !!access?.external), priority, evidenceRef,
        }), to, target.remote), undefined, { structured: true });
      } catch (err) {
        const failure = caught(err);
        const text = `${(err as Error).message} The outcome is unknown: check rig_queue_show with qitemId ${qitemId}${target.remote && target.name ? ` and host ${target.name}` : ""} before retrying. If it reads handed off, its successor is the new item, so don't hand it off again.`;
        return { ...failure, content: [{ type: "text", text }], structuredContent: { ...failure.structuredContent, qitemId, outcome: "unknown", ...(target.remote && target.name ? { host: target.name } : {}) } };
      }
    },
  );

  // 36. rig_queue_unclaim — put back an item this seat claimed and won't finish
  if (offered("rig_queue_unclaim")) server.registerTool(
    "rig_queue_unclaim",
    {
      description: "Put back a queue item this seat claimed and won't finish: it returns to pending for its destination seat, ready to be claimed again, and the transition records why. Only a claimed (in-progress) item can be put back. To pass the work to another seat instead, use rig_queue_handoff.",
      inputSchema: z.object({
        qitemId: z.string().describe("The claimed queue item to put back"),
        reason: z.string().optional().describe("Why it's put back, recorded as 'unclaimed: <reason>' (default: manual)"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ qitemId, reason }) => {
      try {
        const denied = await itemOutOfScope(qitemId, "owner");
        if (denied) return denied;
        return mapResult(await client.post(`/api/queue/${encodeURIComponent(qitemId)}/unclaim`, { reason }), undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 36a. rig_queue_tag — add tags to an item, and correct where it's filed, as rig queue tag does
  if (offered("rig_queue_tag")) server.registerTool(
    "rig_queue_tag",
    {
      description: "Add tags to a queue item in any state, and correct where it's filed, as rig queue tag does. remove takes away project:, mission: or slice: tags in the same write as add, on this same item (no other tag can be removed), so a misfiled item moves without a second create. Its state, claim and return route stay, and a closed item stays closed. If a tag you remove is already gone, its filing changed since you read it: nothing is written, and the error carries its tags now. With remove, pass expectFilingTransitionId from your rig_queue_show to catch any filing change since that read, one back to the same tags included; without it, only a removed tag that's already gone is caught, and an addition alone isn't checked. A retry of a correction already in place changes nothing (changed: false).",
      inputSchema: z.object({
        qitemId: z.string().describe("The queue item to tag or correct"),
        add: z.array(z.string()).optional().describe("Exact tags to add, such as mission:<id>"),
        remove: z.array(z.string()).optional().describe("project:, mission: or slice: tags to take away in the same write"),
        expectFilingTransitionId: z.number().int().positive().nullable().optional().describe("With remove: the filingTransitionId from the rig_queue_show you decided on (null when it had no correction). Then any change to the item's filing since, even one back to the same tags, means nothing is written and you're told what it has now; without it, only a removed tag that's already gone is caught. An addition alone isn't checked"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ qitemId, add, remove, expectFilingTransitionId }) => {
      try {
        // Changing an item's tags changes the item, so its owner must be in scope, as rig_queue_update and rig_queue_handoff need.
        const denied = await itemOutOfScope(qitemId, "owner");
        if (denied) return denied;
        // The caller's tags pass as create's and handoff's do (callerTags): never a conversation-key tag, which only OpenRig adds. A dropped
        // tag is never a refusal: with nothing left to write, the answer says so and nothing is sent.
        const kept = callerTags(add, !!access?.external) ?? [];
        if (!kept.length && !remove?.length && add?.length) {
          const data = { qitemId, added: [], dropped: add, message: "Nothing was written: these tags are OpenRig's own record (a conversation's key, or a provenance tag) and aren't added by a caller." };
          return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
        }
        const res = await client.post(`/api/queue/${encodeURIComponent(qitemId)}/tags`, { add: kept, ...(remove?.length ? { remove } : {}),
          ...(expectFilingTransitionId !== undefined ? { expectFilingTransitionId } : {}) });
        // A daemon from before remove adds the tags and answers without `removed`: the removal didn't happen, and the answer says so.
        if (remove?.length && res.status < 400 && !Array.isArray((res.data as { removed?: unknown } | null)?.removed)) {
          const data = { ...(res.data as Record<string, unknown>), notRemoved: remove,
            message: `Nothing was removed: this daemon doesn't take remove (it's older than this server), so ${remove.join(", ")} stayed as they were.` };
          return { content: [{ type: "text" as const, text: JSON.stringify(data) }], structuredContent: data };
        }
        return mapResult(res, undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  // 37. rig_seat_decide_permission — answer a seat's permission ask, the route `rig seat decide-permission` uses
  if (offered("rig_seat_decide_permission")) server.registerTool(
    "rig_seat_decide_permission",
    {
      description: "Answer a seat's permission ask (qitem-runner-permission-…) with one of the options it offers, as rig seat decide-permission does. Choose by request kind, not the id prefix: a native permission-hook ask has a permission-native-hook:<harness> tag. For a runner request without a native hook, use your reason plus their full personSaid, without relay (it rejects relay as relay_unsupported). For a native prompt, show your person the exact action first. When they choose an option for this prompt, set relay: true and pass all their exact words in personSaid, including a deny with an explanation (for example, 'Deny it; have it reviewed first'). It is recorded as relayed by you, unconfirmed, since OpenRig didn't get it from them. An explanation doesn't make their choice your judgment; reason alone doesn't record a relay. When you must judge whether the action meets a condition, use reason and personSaid without relay. That includes a standing instruction they gave earlier (\"don't ask me about the tests\") that clearly covers this exact action: decide it under those words without asking again, quoting them in personSaid, and tell them what you decided. With no seat, the decision names this conversation's own address when the ask is addressed to it. An ask already answered, ended in the seat's terminal, or stale comes back as it is: tell the person no new answer was sent and why. A reply with native.notReached leaves the answer recorded and consumable by a resumed hook; it is not a cancellation. Tell the person which answer remains recorded and that delivery is unconfirmed. Don't solicit a conflicting replacement as if that answer were canceled, or claim a different answer took effect before the earlier one is known to have ended.",
      inputSchema: z.object({
        askId: z.string().describe("The ask's id (qitem-runner-permission-…)"),
        option: z.string().describe("One of the ask's options, by its id: allow or deny for a seat's own Claude Code prompt"),
        relay: z.boolean().optional().describe("A native permission-hook prompt only: the person chose this option themselves and you pass it on exactly; recorded as relayed by you, not your decision, and unconfirmed"),
        personSaid: z.string().optional().describe("The person's own words, exactly as they gave them, recorded as your report of what they said"),
        reason: z.string().optional().describe("Your decision for a runner request or under a condition or standing rule; for a native prompt, not a substitute for relay when the person chose the option themselves"),
      }),
      annotations: DESTRUCTIVE,
    },
    async ({ askId, option, relay, personSaid, reason }) => {
      try {
        const denied = await itemOutOfScope(askId);
        if (denied) return denied;
        // A conversation with no seat answers its own ask as the address it was issued, not as someone outside a seat.
        const decider = await clientFor(askId);
        return mapResult(await decider.post(`/api/activity/permission-requests/${encodeURIComponent(askId)}/decide`, {
          optionId: option, reason: reason ?? "", ...(personSaid !== undefined ? { personSaid } : {}), ...(relay ? { relay: true } : {}),
        }), undefined, { structured: true });
      } catch (err) {
        return caught(err);
      }
    },
  );

  return server;
}

function waitForIdleRequestOptions(waitForIdleMs: number | undefined): { timeoutMs: number } | undefined {
  if (waitForIdleMs === undefined) return undefined;
  return { timeoutMs: waitForIdleMs + WAIT_FOR_IDLE_REQUEST_OVERHEAD_MS };
}
