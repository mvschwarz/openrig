// The connector's view of a remote hub: the queue tools an external grant offers its participant (list its own items,
// claim, show, update, create, and the team it may address), reached over MCP's Streamable HTTP with that participant's
// bearer. Nothing here decides what to do with an item; it only says what the hub answered, and sorts a failure into
// what the caller must do about it.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import type { HumanQuestion } from "@openrig/work-rules/human-questions";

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
  /** How many files a read of it brings, as a list row says (the hub's `files`): a row with any is read whole for them. */
  fileCount?: number;
}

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
  constructor(readonly kind: HubErrorKind, message: string, readonly code?: string, readonly detail?: string) {
    super(message);
  }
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
  end(): Promise<void>;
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

/** `signal` closes the connection when it aborts, which ends any call still waiting on the hub. */
export type HubConnect = (hubUrl: string, token: string, signal?: AbortSignal) => Promise<HubSession>;

/** A failure, sorted. The hub's own MCP endpoint answers 401 for an unknown or revoked credential and 503 when its grant
 *  authority can't answer (`packages/cli/src/mcp-http.ts`). */
export function hubFailure(error: unknown): HubError {
  if (error instanceof HubError) return error;
  if (error instanceof StreamableHTTPError && error.code === 401) {
    return new HubError("revoked", "The hub refused this participant's credential: it's unknown there or was revoked.");
  }
  if (error instanceof StreamableHTTPError && typeof error.code === "number" && error.code >= 300 && error.code < 400) {
    return new HubError("unavailable", `The hub redirected the connection somewhere else, and the participant's token isn't sent there (${error.message.slice(0, 300)}). Connect the binding to the hub's own URL.`);
  }
  const message = error instanceof Error ? error.message : String(error);
  // The hub was reached and answered with an MCP error (a hub that refuses this connector's version at initialize, say):
  // its words are the explanation, so they aren't put as a hub that couldn't be reached. It's still tried again later,
  // as before. A closed connection or a timed-out request, which the SDK reports the same way, wasn't answered.
  if (error instanceof McpError && error.code !== ErrorCode.ConnectionClosed && error.code !== ErrorCode.RequestTimeout) {
    return new HubError("unavailable", `The hub answered with an error: ${message.slice(0, 500)}`);
  }
  const grantUnavailable = error instanceof StreamableHTTPError && error.code === 503 && GRANT_UNAVAILABLE_BODY.test(error.message);
  return new HubError("unavailable", `The hub couldn't be reached: ${message.slice(0, 300)}`, grantUnavailable ? "grant_authority_unavailable" : undefined);
}

/** The hub's codes for a request it couldn't make to its own daemon (unreachable, timed out, or failed in flight): try
 *  again later, as for a connection that failed here. */
const HUB_TRANSIENT_CODES = new Set(["daemon_unreachable", "daemon_timeout", "request_failed"]);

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
export const connectMcpHub: HubConnect = async (hubUrl, token, signal) => {
  const transport = new StreamableHTTPClientTransport(new URL(hubUrl), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
    redirectPolicy: "same-origin",
  });
  // Reuse one advertised catalog in this session; MCP's list-changed notification invalidates it.
  let catalog: Array<Promise<{ tools: Tool[]; nextCursor?: string }>> | null = null;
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
    throw hubFailure(error);
  }
  const call = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    try {
      return parseHubToolResult(await client.callTool({ name, arguments: args }) as { isError?: boolean; content?: unknown; structuredContent?: unknown });
    } catch (error) {
      throw hubFailure(error);
    }
  };
  return {
    listOwned: async (state, limit) => {
      const rows = await call("rig_queue_list", { owned: true, state, limit });
      if (!Array.isArray(rows)) throw new HubError("refused", "The hub's list wasn't a list.");
      return rows.map(item);
    },
    claim: async (qitemId) => { await call("rig_queue_claim", { qitemId }); },
    show: async (qitemId) => {
      const shown = await call("rig_queue_show", { qitemId }) as Record<string, unknown>;
      const files = hubAttachments(shown?.attachments);
      return { ...item(shown?.item ?? shown), successor: successorId(shown?.successor), ...(files.length ? { attachments: files } : {}) };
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
    offers: async (tool, inputProperty) => {
      const pages = catalog ??= [];
      try {
        let cursor: string | undefined;
        for (let index = 0; ; index++) {
          pages[index] ??= client.listTools(cursor === undefined ? undefined : { cursor });
          const page = await pages[index]!;
          // A list-changed notification during the read withdraws this catalog, including positive matches.
          if (catalog !== pages) return false;
          const listed = page.tools.find(entry => entry.name === tool);
          if (listed) return inputProperty === undefined || Object.hasOwn(listed.inputSchema.properties ?? {}, inputProperty);
          if (!page.nextCursor) return false;
          cursor = page.nextCursor;
        }
      } catch (error) {
        if (catalog === pages) catalog = null;
        throw hubFailure(error);
      }
    },
    end: async () => { signal?.removeEventListener("abort", close); await client.close().catch(() => {}); },
  };
};
