// @ts-check
// Core queue rows → the item shape Home, Needs you and Work draw.
// Core is the only authority for every field here except `layer` and an interim `reference`; nothing is guessed: a missing value
// stays missing (null) and the page says so in words.

import { proposalOf } from "./decision-record.mjs";
import { heldWords } from "../../../web/kit/agent-state.mjs";   // a held reply's card title
import { shownAddress } from "../../../web/places/agents/address.mjs";

export const STATE_WORDS = Object.freeze({
  pending: "Waiting to start", "in-progress": "In progress", blocked: "Blocked", done: "Done", "handed-off": "Delegated",
  canceled: "Canceled", failed: "Failed", denied: "Denied",
});
export const OPEN = new Set(["pending", "in-progress", "blocked"]);
const ID = /^[A-Za-z0-9][\w.:-]{2,160}$/;
/** An item's key across machines: home's item is its bare id; another machine's is '<machine>/<id>'. Neither a qitem id
 *  ([\w.:-]) nor a machine id ([A-Za-z0-9._-]) can contain '/', so a remote key never equals a bare id, and two remote keys are equal only
 *  when both parts are. Home's stored records (keyed by bare id before machines were added) stay readable as they are. The page uses the same rule. */
export const itemKey = (id, machine = null) => (machine && machine !== "local" ? `${machine}/${id}` : id);
const STREAM = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const REF = /^([A-Z]{2,4})-(\d{4,})$/;
/** What the person reads on an ask apart from its answers: its title, words, kind, questions, detail and addressee, as a short fingerprint
 *  (cyrb53; plain JS, since the page imports this file). Core's revision moves with every answer, so a step's Done is taken at Core's
 *  current revision only while this is the one the person saw (CodeRabbit A1 on #5538); otherwise the tick keeps Core's revision check. */
export function askShape(row) {
  // The evidence pointer too: the card shows it, and Core's revision covers it (CodeRabbit on #5538). And the agents' relays on the ask:
  // Core's revision covers them but the answers the page draws don't hold them, so a relay beside a step newly done would otherwise go
  // unseen (CodeRabbit on #5538). Only the relays: a person's own direct answers and corrections are in the answers, compared by seen.
  const relays = Array.isArray(row?.relayedAnswers?.relays) && row.relayedAnswers.relays.length ? row.relayedAnswers.relays : null;
  const s = JSON.stringify([row?.summary ?? null, row?.body ?? null, row?.humanIntent ?? null, row?.humanQuestions ?? null, row?.humanDetail ?? null, row?.destinationSession ?? null, row?.evidenceRef ?? null,
    ...(relays ? [relays] : [])]);
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) { const ch = s.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return "a1:" + (h2 >>> 0).toString(16).padStart(8, "0") + (h1 >>> 0).toString(16).padStart(8, "0");
}

/** Cut text by code points (never inside a surrogate pair). */
export const cut = (s, n) => { const a = Array.from(String(s ?? "")); return a.length > n ? a.slice(0, n - 1).join("") + "…" : a.join(""); };
/** A title cut to n code points at a word: the last space past 60% of n, trailing punctuation dropped, then "…" (a single long word is
 *  cut where it must). A whole title is returned as is. Every place a title shows (Done, In flight, Latest, Home's Today, the item page)
 *  reads this one, so none ends mid-word. */
export const cutWords = (s, n) => {
  const a = Array.from(String(s ?? "")); if (a.length <= n) return a.join("");
  const head = a.slice(0, n - 1).join(""), sp = head.lastIndexOf(" ");
  return (sp > (n - 1) * 0.6 ? head.slice(0, sp) : head).replace(/[\s,;:.\-–—(]+$/, "") + "…";
};
const firstLine = (s) => String(s ?? "").split("\n").map((l) => l.replace(/^#+\s*/, "").trim()).find(Boolean) ?? "";

/** The tag values for a prefix, in tag order: tagValues(["slice:a","x"], "slice") → ["a"]. */
export function tagValues(tags, prefix) {
  const p = `${prefix}:`;
  return (Array.isArray(tags) ? tags : []).filter((t) => typeof t === "string" && t.startsWith(p)).map((t) => t.slice(p.length)).filter(Boolean);
}

/** The identity Core resolves from a virtual person address or canonical member@rig address. */
export function addressIdentity(a) {
  if (typeof a !== "string" || !a) return null;
  if (/^[A-Za-z0-9._:-]+@external$/.test(a)) return a.slice(0, a.lastIndexOf("@"));
  const at = a.indexOf("@");
  return at > 0 && at < a.length - 1 ? a.slice(0, at) : null;
}
/**
 * Who an address is, for this viewer. person: { entityId } of the person this Studio is for, or null (not chosen yet); agents: a Set of
 * member@rig sessions the daemon lists (null = couldn't be read). Returns { kind: "you"|"person"|"agent"|"unknown", address }.
 * @param {unknown} address
 * @param {{ person?: { entityId?: string, unattributed?: boolean } | null, agents?: Set<string> | null, personAddresses?: string[], people?: { id: string, name?: string }[] }} [who]
 * @returns {import("../../../web/types").Who}
 */
export function classify(address, { person = null, agents = null, personAddresses = [], people = [] } = {}) {
  const a = typeof address === "string" ? address : "";
  if (!a) return { kind: "unknown", address: "" };
  const mine = person?.entityId ? [person.unattributed ? "human@host" : `${person.entityId}@external`, ...personAddresses] : [];
  // Match Core before the agents set: the person's own seat may also be a rig node.
  if (mine.includes(a) || (person?.entityId && addressIdentity(a) === person.entityId)) return { kind: "you", address: a };
  // The host's people list falls back to the id itself as a name (humans(): name = entityId); that's no name, so it reads
  // "Someone", never the bare customer id.
  if (a.endsWith("@external")) { const p = people.find((x) => `${x.id}@external` === a); return { kind: "person", address: a, name: p?.name && p.name !== p.id ? p.name : null }; }
  if (agents && agents.has(a)) return { kind: "agent", address: a, name: a.split("@")[0], rig: a.split("@")[1] ?? "" };
  if (ISSUED.test(a)) return { kind: "conversation", address: a, runtime: null };
  return { kind: "unknown", address: a };
}
// The address Core issues a person's own coding-agent conversation (Core issued-conversation-address.ts: conversation-<12 hex>@kernel,
// with a host after it when carried from another machine). It's an id, never a name: the page says "your conversation".
const ISSUED = /^conversation-[0-9a-f]{12}@kernel(?:@[^@\s]+)?$/;
// Core records which conversation made a row as a `conversation-key:` tag (its hook bridge's conversationKey: claude:… or codex:…), so
// a row from that conversation can say whose it is: "your conversation with Claude Code". One key only; anything else names no runtime.
const RUNTIMES = Object.freeze({ claude: "Claude Code", codex: "Codex" });
export function conversationRuntime(tags) {
  const keys = [...new Set((Array.isArray(tags) ? tags : []).filter((t) => typeof t === "string" && t.startsWith("conversation-key:")))];
  if (keys.length !== 1) return null;
  const kind = keys[0].slice("conversation-key:".length).split(":")[0];
  return Object.hasOwn(RUNTIMES, kind) ? RUNTIMES[/** @type {"claude"|"codex"} */ (kind)] : null;
}
/** The row's source, with the conversation's runtime when the row names it. */
const sourceOf = (row, tags, who) => {
  const w = classify(row.sourceSession, who);
  return w.kind === "conversation" ? { ...w, runtime: conversationRuntime(tags) } : w;
};

// Core's permission ask names its seat and tool (runner-permissions.ts: `Permission: <seat> asks to <Tool>: <first line>`), and an agent
// relaying one may quote that line in its card ("(Permission item: Permission: dev-review@starter asks to Bash: …)"). Both read as
// The words: "<agent> asks to run: <command>", the command in code style in a body; never the raw line.
const PERMISSION = /^Permission: ([^\s@]+)@\S+ asks to ([A-Za-z][\w-]*): (.+)$/;
// A tool's own verb where it has a plain one (Edit → "edit", WebFetch → "fetch"), so several pending edits read apart by their file;
// any other tool is "use <Tool>".
const TOOL_VERB = Object.freeze({ Bash: "run", Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit", Write: "write", Read: "read", WebFetch: "fetch" });
const permissionLead = (seat, tool) => `${seat} asks to ${Object.hasOwn(TOOL_VERB, tool) ? TOOL_VERB[/** @type {keyof typeof TOOL_VERB} */ (tool)] : `use ${tool}`}:`;
/** The exact action Core writes into a native ask's body ("- **The exact action:**", then the text between code fences): the whole command,
 *  where the summary carries only its first 200 characters. @param {unknown} body */
export function exactActionOf(body) {
  const m = /^- \*\*The exact action:\*\*\s*\n\s*\n(`{3,})[^\n]*\n([\s\S]*?)\n\1\s*$/m.exec(String(body ?? ""));
  return m ? m[2] : null;
}
/** A cut summary command ("…" at its end) made whole from the body's exact action, when that action starts with what the summary shows: so
 *  the person sees the command they're approving, not its first 200 characters. Otherwise as it was. @param {{ lead: string, command: string } | null} p @param {unknown} body */
export function wholeCommand(p, body) {
  if (!p || !p.command.endsWith("…")) return p;
  const exact = exactActionOf(body), head = p.command.slice(0, -1).trimEnd();
  return exact && exact.length > head.length && exact.startsWith(head) ? { ...p, command: exact } : p;
}
/** A permission ask's summary as plain words: { lead, command }, or null when it isn't one. */
export function permissionParts(summary) {
  const m = PERMISSION.exec(String(summary ?? "").trim());
  return m ? { lead: permissionLead(m[1], m[2]), command: m[3].trim() } : null;
}
/** Inline code that its own text can't close. */
const inlineCode = (s) => {
  const fence = "`".repeat(Math.max(0, ...[...s.matchAll(/`+/g)].map((x) => x[0].length)) + 1);
  return /^`|`$/.test(s) ? `${fence} ${s} ${fence}` : `${fence}${s}${fence}`;
};
/** A body's quoted permission lines (whole lines, outside code blocks) in those words. */
export const permissionLines = (s) => (typeof s !== "string" ? s : s.split(/(```[\s\S]*?```)/).map((part, i) => i % 2 ? part
  : part.replace(/^([ \t]*)(?:\((?:[A-Za-z]+ )?item: (Permission: .+)\)|(Permission: .+?))[ \t]*$/gm, (all, pre, wrapped, bare) => {
    const p = permissionParts(wrapped ?? bare);
    return p ? `${pre}${p.lead} ${inlineCode(p.command)}` : all;
  })).join(""));

/**
 * One Core row → an item. row: a /api/queue/list or /api/queue/:id row. who: classify()'s inputs. refs: (id, tags) → reference or
 * null. layers: (id) → "current"|"later"|"withdrawn". Returns null for a row without a readable id (counted by the caller).
 */
// Which transport carried an answer is never inferred from timing (Core's 'slack-ask-settled' only says the Slack
// card was updated after a queue change). Positive evidence only: Core's Slack gateway posted this item's ask to that person, AND the
// recorded answer's own reply row (answers[].qitemId) replies to this item, comes from that person, and carries the gateway's Slack answer
// tags (human-answer, inbound, slack-body:<hash>).
/** The one person Core's own Slack gateway posted this item's ask to (daemon@kernel 'slack-posted … human=<address>'), else null. */
export function slackAsked(hist) {
  if (!Array.isArray(hist)) return null;
  let human = null;
  for (const t of hist) {
    const m = t?.actorSession === "daemon@kernel" && typeof t.transitionNote === "string" && /^slack-posted\b.*?\bhuman=([^\s]+@external)(?=\s|$)/.exec(t.transitionNote);
    if (m) { if (human && human !== m[1]) return null; human = m[1]; }
  }
  return human;
}
/** Whether Core's own Slack gateway posted this item's ask at all (daemon@kernel 'slack-posted … human=<address>'), to anyone. */
export function slackPosted(hist) {
  return Array.isArray(hist) && hist.some((t) => t?.actorSession === "daemon@kernel" && typeof t.transitionNote === "string"
    && /^slack-posted\b.*?\bhuman=[^\s]+@external(?=\s|$)/.test(t.transitionNote));
}
/** The recorded answer's reply row is the Slack gateway's answer from `by` to item `itemId`. */
export function isSlackReply(row, itemId, by) {
  const tags = Array.isArray(row?.tags) ? row.tags.filter((t) => typeof t === "string") : [];
  return !!row && !!by && row.sourceSession === by && (row.replyTo === itemId || tags.includes(`reply-to:${itemId}`))
    && tags.includes("human-answer") && tags.includes("inbound") && tags.some((t) => /^slack-body:[0-9a-f]{8,64}$/.test(t));
}
/** The history step that applied that reply: the answering person's 'direct human reply received', the first at or after the answer. */
export function slackReplyStep(hist, by, at) {
  const a = Date.parse(at);
  if (!Array.isArray(hist) || !Number.isFinite(a)) return null;
  return hist.find((t) => t?.actorSession === by && typeof t.transitionNote === "string" && /^direct human reply received\b/.test(t.transitionNote)
    && Number.isFinite(Date.parse(t.ts ?? t.at)) && Date.parse(t.ts ?? t.at) >= a) ?? null;
}
/** Whether item `it`'s recorded answer is a Slack gateway answer; reads its reply row once. Only an unprovenanced person's answer qualifies. */
// Studio names whoever ACTUALLY answered in Slack, per Core, whatever person the card was posted to.
// The shared-workspace rule: a colleague's click on the owner's card is accepted and is theirs (Core's card read 'by <colleague> … not
// answered by <owner>'). Requiring the answerer to be the person the ask was posted to read that click as 'someone'. The evidence stays
// positive: the gateway posted this ask (to someone), and the answer's own reply row is its Slack answer from that very person.
export async function recordedViaSlack(daemon, it, hist) {
  const r = it?.ask?.recorded;
  if (!r || r.provenance || !r.reply || !["you", "person"].includes(r.by?.kind) || !slackPosted(hist)) return false;
  let one; try { one = await daemon(`/api/queue/${encodeURIComponent(r.reply)}`); } catch { return false; }
  return one?.status === 200 && one.body?.qitemId === r.reply && isSlackReply(one.body, it.id, r.by.address);
}

// Core stores some titles as "<address> answered: <question>" (a person's answer). A raw address, and
// above all a customer id, never reaches a person: at display the address reads as the viewer ("You answered: …"), the person's recorded
// name, "Someone" when no name is recorded, or the agent's name. Core's stored title is unchanged; an address we can't place stays as is.
export function answeredTitle(title, who = {}) {
  const m = /^([A-Za-z0-9][\w.+-]*@[\w.-]+) answered: ([\s\S]*)$/.exec(String(title ?? ""));
  if (!m) return title;
  const w = classify(m[1], who);
  const name = w.kind === "you" ? "You" : w.kind === "person" ? w.name || "Someone" : w.kind === "agent" ? w.name : null;
  return name ? `${name} answered: ${m[2]}` : title;
}

// Core's network hub stores a network request's summary as "From <hub seat> via network hub:
// <task>". The title is the task; who it's from is the seat's listed name from the network read (who.netName), else unknown, and a later
// read that learns the name names it. The hub address never reaches the page.
// With the requester's connection Core's row records (network-requester-connection:<connection>), the name and id are that agent's,
// wherever its address is now, never those of whoever holds the title's address since; a row from before Core tagged one is named by
// its address, as before.
const NET_TITLE = /^From (\S+@\S+) via network hub(?:: ([\s\S]*))?$/;
export function networkTitle(title, who = {}, connection = null) {
  const m = NET_TITLE.exec(String(title ?? ""));
  if (!m) return null;
  const c = typeof connection === "string" && connection ? connection : null;
  let name = null; try { name = typeof who.netName === "function" ? who.netName(m[1], c) : null; } catch { name = null; }
  // A placeholder for a seat with no name isn't a name.
  const listed = typeof name === "string" && name.trim() && !/@|\bcus-/.test(name) && !/^unnamed agent$/i.test(name.trim()) ? name.trim() : null;
  // No network read to name it (a rebuilt Hosted box has none): the address's pod-seat, the agent's name as the hub itself gives it
  // ("claude-ai@chats@claude" -> "claude-ai"). Never an account id (cus-…), a person's seat id or a placeholder.
  const from = listed ?? addressName(m[1]);
  // The sender's id in the network module (who.netId), so the page can name the machine it runs on when it shares a name with one of this
  // Studio's own agents ("From workshop-lead via the network · Assigned to workshop-lead", two different agents).
  let fromId = null; try { fromId = typeof who.netId === "function" ? who.netId(m[1], c) : null; } catch { fromId = null; }
  // With no task text Core writes "From <hub seat> via network hub" (no colon): it reads as a network request, never the address.
  // A person's address in the task text reads as this viewer's words too.
  const fromAddress = addressOf(m[1], c, who);
  return { title: namePeople(redactHub(m[2]?.trim() || ""), who) || "A network request", from,
    ...(typeof fromId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(fromId) ? { fromId } : {}), ...(fromAddress ? { fromAddress } : {}) };
}
// A network agent's address beside its name (a page shows it muted, or in the name's tooltip): with the row's connection, where that
// agent is now (who.netAddress, the host's lookup), or none when the network doesn't list it now (the address the row recorded may be
// another agent's since); a row with no connection, the address it recorded. Never the flat <slug>@n-<id>.
function addressOf(recorded, connection, who) {
  if (!connection) return shownAddress(recorded);
  let now = null; try { now = typeof who.netAddress === "function" ? who.netAddress(recorded, connection) : null; } catch { now = null; }
  return shownAddress(now);
}
// An agent's network address (<pod-seat>@<rig>@<location>, or with the network's id as a fourth part to leave it) reaches no page whole,
// in any title or body, on any row: a successor handed on without a new body copies Core's header too. Core's connector header line
// ("From <address> through the network hub <url>, as <address> (hub item ...)") is dropped from a body (the page says who it's from); any
// other address reads as its pod-seat, the agent's name as the hub gives it, or "a network agent" when that part isn't a name.
// A computer seat's network address is its Core cross-host name, so that reads the same way. Only a whole token of three or four
// @-separated parts whose pod-seat is lowercase, as the network's are: an e-mail (bob@example.com) and a local seat (dev-impl@lab) have one
// @ and read as they are. Core's issued conversation address (conversation-<hex>@kernel@<host>) and a person's address (…@external…) keep
// their own readers.
const HUB_ADDR = /(?<![\w.+@/-])([a-z0-9][a-z0-9-]*)@([\w-]+)@[A-Za-z0-9](?:[\w.-]*[A-Za-z0-9])?(?:@[A-Za-z0-9][\w-]*)?(?![\w@-]|\.[A-Za-z0-9])/g;
const HUB_HEADER = /^From \S+ through the network hub [^\n]*(?:\n|$)/gm;
// The hub's name for an agent: a lowercase pod-seat, never an account id (cus-…), a person's seat id (person-<16>, the hub's sender seat
// for a person) or a placeholder (unnamed, unnamed-agent).
const hubName = (seat) => (/^[a-z0-9][a-z0-9-]{0,40}$/.test(seat) && !/^cus-/.test(seat) && !/^unnamed(-agent)?$/.test(seat)
  && !/^person-[a-z0-9]{16}(?:-[a-z0-9]{1,6})?$/.test(seat) ? seat : null);
/** The name a whole network address gives its agent (its pod-seat, as the hub names it), or null when it isn't an address or that part
 *  isn't a name. @param {unknown} a */
export const addressName = (a) => { const m = /^([^@\s]+)@[^@\s]+@[^@\s]+(?:@[^@\s]+)?$/.exec(String(a ?? "")); return m ? hubName(m[1]) : null; };
// The old flat hub seat (<slug>@n-<network id>, often with an account id): gone as an address, but rows recorded before the address
// change still carry it, so it's redacted as before ("a network agent"), never read as an address or a name. Not when a domain follows
// ("bob@n-tech.example" is an e-mail).
const OLD_HUB_ADDR = /[A-Za-z0-9][\w.-]*@n-[a-z0-9][a-z0-9-]*\b(?![\w-]*\.[A-Za-z0-9])/gi;
export const redactHub = (s) => String(s ?? "").replace(HUB_ADDR, (a, seat, rig) => (rig === "external" || ISSUED.test(a) ? a : hubName(seat) ?? "a network agent"))
  .replace(OLD_HUB_ADDR, "a network agent");
/** A row Core's network connector made: a network request (Core network-connector.ts: networkLocalItemId, LOCAL_SOURCE daemon@kernel). */
export const connectorRow = (row) => typeof row?.qitemId === "string" && /^qitem-net-[0-9a-f]{20}$/.test(row.qitemId) && row.sourceSession === "daemon@kernel";
export const scrubHubBody = (s) => (typeof s === "string" ? redactHub(s.replace(HUB_HEADER, "")) : s);
// Core's network connector ends a network item's body with instructions for the agent, after a '---' line ("The
// requester gets back only…", "Answer by closing this item with your result: rig queue update <id> … --resolution …"). They're the agent's,
// not the owner's, so a connector row's body ends before them. Only the last '---' block, and only when it holds that command.
export function dropConnectorFooter(body, id) {
  if (typeof body !== "string") return body;
  const at = body.lastIndexOf("\n---\n");
  if (at < 0) return body;
  const tail = body.slice(at + 5);
  return tail.includes(`rig queue update ${id} `) && tail.includes("--resolution") ? body.slice(0, at).trimEnd() : body;
}
// A request THIS Studio sent through Core's network binding (modules/network/core.mjs): Core's local row
// (network-requests.ts) is addressed to daemon@kernel, tagged network-direction:outbound, its summary "To <peer> via network hub: <task>", its
// body a header line naming the hub URL and seat, the request, then a footer with a CLI command. The page shows the task, the agent's
// listed name (who.netName) and the request alone: never the hub URL, an address, the command or "daemon".
// Core 0.7.58 prefixes a closed one with its outcome ("Answered: ", "Failed: ", "Canceled: ", "Refused: "): the same request, never the address.
const NET_TO = /^(?:(?:Answered|Failed|Canceled|Refused): )?To (\S+@\S+) via network hub(?:: ([\s\S]*))?$/;
const OUT_HEAD = /^To \S+ through the network hub [^\n]*\(hub item [^)\n]*\)\.\n\n?/;
const OUT_FOOT = /\n*---\nWhen the hub item closes, OpenRig closes this item with its answer and says who gave it\. Read it with rig queue show \S+\.\s*$/;
/** OpenRig's own sender address (Core's OPENRIG_SENDER, pane-envelope.ts): the rows and asks OpenRig itself files. */
export const OPENRIG_SENDER = "daemon@kernel";
export const outboundRow = (row) => row?.destinationSession === "daemon@kernel" && Array.isArray(row?.tags) && row.tags.includes("network-direction:outbound");
/** The connection Core's row records for its network agent: the requester's on an incoming item, the pinned recipient's on a request
 *  this Studio sent; null on a row from before Core tagged it. */
export const requesterConnection = (tags) => tagValues(tags, "network-requester-connection")[0] ?? null;
export const peerConnection = (tags) => tagValues(tags, "network-peer-connection")[0] ?? null;
// With the recipient's connection Core pinned (network-peer-connection:<connection>): that agent's name and id, as networkTitle.
export function networkToTitle(title, who = {}, connection = null) {
  const m = NET_TO.exec(String(title ?? ""));
  if (!m) return null;
  const c = typeof connection === "string" && connection ? connection : null;
  let name = null; try { name = typeof who.netName === "function" ? who.netName(m[1], c) : null; } catch { name = null; }
  const listed = typeof name === "string" && name.trim() && !/@|\bcus-/.test(name) && !/^unnamed agent$/i.test(name.trim()) ? name.trim() : null;
  // The agent's id in the network module (who.netId), so the page can name the machine it runs on when its name is shared.
  let toId = null; try { toId = typeof who.netId === "function" ? who.netId(m[1], c) : null; } catch { toId = null; }
  const toAddress = addressOf(m[1], c, who);
  return { title: namePeople(redactHub(m[2]?.trim() || ""), who) || "A network request", to: listed ?? addressName(m[1]),
    ...(typeof toId === "string" && /^[A-Za-z0-9_-]{1,80}$/.test(toId) ? { toId } : {}), ...(toAddress ? { toAddress } : {}) };
}
export const scrubOutboundBody = (s) => (typeof s === "string" ? redactHub(s.replace(OUT_HEAD, "").replace(OUT_FOOT, "")).trim() : s);
/** A row's summary as any page may show it: a connector row's task (or "A network request"), else the summary with hub addresses redacted. */
export function displaySummary(row, who = {}) {
  const stored = typeof row?.summary === "string" ? row.summary.trim() : "";
  const net = connectorRow(row) ? networkTitle(stored, who, requesterConnection(row?.tags)) : outboundRow(row) ? networkToTitle(stored, who, peerConnection(row?.tags)) : null;
  return net ? net.title : namePeople(redactHub(answeredTitle(stored, who)), who);
}
// A person's address (their customer id, <id>@external) reached titles in shapes answeredTitle
// doesn't know ("<address> via Slack: answered 3 questions") and on the agent Work list. Every one left in a title reads as this viewer's
// words for that person: "You", their recorded name, or "Someone".
// Not when a domain follows (bob@external.example, bob@external-mail.example are e-mail addresses, not person seats).
const PERSON_ADDR = /[A-Za-z0-9][\w.+-]*@external\b(?![\w-]*\.[A-Za-z0-9])/g;
export function namePeople(s, who = {}) {
  return String(s ?? "").replace(PERSON_ADDR, (a, at) => {
    const w = classify(a, who), first = at === 0;
    if (w.kind === "you") return first ? "You" : "you";
    const name = w.kind === "person" && w.name ? w.name : null;
    return name ?? (first ? "Someone" : "someone");
  });
}
/** A row OpenRig made for its own housekeeping, never work for a person: Core's stuck-sweep findings (queue-stuck-sweep.ts tags each one
 *  'stuck-sweep-finding' and addresses it to the stuck row's destination, so a person's own unclaimed row produced one in their Needs you).
 *  No list shows it, and it isn't counted as unreadable either. */
export const SYSTEM_TAGS = Object.freeze(["stuck-sweep-finding"]);
// Not the tag alone. Core writes three markers together (queue-stuck-sweep.ts create): the finding tag, its dedup tag
// stuck-sweep:<kind>:<qitem id>, and the summary "Stuck sweep: <kind> on <qitem id> (<n> min)". Its source is the stuck row's own creator,
// so a kernel-source check isn't possible. All three must agree.
const SWEEP_DEDUP = /^stuck-sweep:[a-z-]{3,40}:(qitem-[A-Za-z0-9-]{8,80})$/;
// Core 0.7.21 retitled its findings (queue-stuck-sweep.ts findingTitle/custodyHeadline; Core's own sweepTitled() accepts the first two):
//   "Stuck sweep: <kind> on <id> (<n> min)"                    the older title
//   "Checked on <id>: <reason> (<n> minutes)"                  every finding kind now, incl. a person's answered ask whose asker
//                                                              couldn't be woken (filed from that person to that person)
//   "Custody not checked: no successor of <id> in this store (<n> min)" / "Custody not checked on host <h> for <id> (<n> min)"
// and one standing notice per seat (tag stuck-sweep:unclaimed-backlog:<seat>): "Checked on <whose>: <n> item(s) nobody has picked up".
// Only the old title was recognised, so after the retitle every finding showed in Needs you (Needs you is the owner's
// attention surface). Still all three markers: the finding tag, Core's dedup tag, and a title naming that id.
const SWEEP_BACKLOG = /^stuck-sweep:unclaimed-backlog:([^\s]{1,200})$/;
// An older Core (before 0.7.21) titled that notice "Stuck sweep: unclaimed-backlog on <seat> (<n> rows…)": hidden only when the title names
// the SAME seat as the backlog tag.
const sweepTitled = (summary, id) => summary.startsWith(`Checked on ${id}: `)
  || (summary.startsWith("Stuck sweep: ") && summary.includes(` on ${id} `))
  || summary.startsWith(`Custody not checked: no successor of ${id} in `)
  || (summary.startsWith("Custody not checked on host ") && summary.includes(` for ${id} (`));
// Core's wake ladder raises one aggregate row per stuck destination (queue-wake-ladder.ts escalation create):
// tag wake-escalation, its dedup tag wake-escalation:<destination>, and the summary "Wake escalation: <who or count> — <reason>". It's
// the ladder's wake to the orchestrator, not work for a person. All three again.
// An escalation for a seat stopped at an interactive prompt is the same row, keyed by Core's
// prompt-destination tag instead (queue-wake-ladder.ts: ensureEscalationRow(…, `prompt-destination:${dest}`, [PROMPT_ALERT_TAG, …]);
// every one to an orchestrator seat). It's never a person's row: humanAlertCarrier skips people.
const WAKE_TAG = "wake-escalation", WAKE_DEDUP = /^(?:wake-escalation|prompt-destination):\S{1,200}$/;
// From Core's change (queue-wake-ladder.ts at 2929f2bbc), the escalation for a seat stopped at a verified permission prompt is titled
// "Waiting on the person: <reason>": same row, same tags. It's still the ladder's note to the orchestrator, and the person already has
// the prompt in Needs you. That title counts only with the prompt markers (Core's prompt-destination key and its prompt-alert tag).
const PROMPT_ALERT_TAG = "wake-prompt-refusal";
const wakeTitled = (summary, tags) => summary.startsWith("Wake escalation: ")
  || (summary.startsWith("Waiting on the person: ") && tags.includes(PROMPT_ALERT_TAG) && tags.some((t) => t.startsWith("prompt-destination:") && WAKE_DEDUP.test(t)));
// Core's notice that a seat it reminded still hasn't claimed its rows (parked-owner-escalation.ts
// escalateUnclaimedReminder) goes to the person when that machine has no creator, owner or default receiver to tell, so another
// machine's notice reached home's Needs you as "<seat> was reminded of qitem-…; it is still unclaimed", with rig commands in its body.
// It holds and refuses nothing. Core writes its tag, an id from the episode (qitem-parked-unclaimed-<20 hex>), the reminded seat as its
// source, and a title that starts with that seat. All of them again.
const PARKED_TAG = "parked-owner-escalation", PARKED_ID = /^qitem-parked-unclaimed-[0-9a-f]{20}$/;
const parkedNotice = (row, tags) => tags.includes(PARKED_TAG) && PARKED_ID.test(String(row.qitemId ?? "")) && typeof row.sourceSession === "string" && !!row.sourceSession
  && typeof row.summary === "string" && row.summary.startsWith(`${row.sourceSession} was reminded of `) && / still unclaimed$/.test(row.summary);
// A newer Core opens its own notice when a scheduled reminder misses its seat: tagged watchdog-missed-duty, watchdog-job:<id> and
// watchdog-occurrence:<hash>, addressed to the person, titled "A scheduled reminder for <seat> didn't reach it (due <at>)". For the
// Press's own duties Home already says it in one line (press-duties.mjs missedOf), so that notice isn't also a Needs you card: the same
// miss would read twice. Only while Home's line is saying that miss: press-duties.mjs missed() fills this set with the Press duties whose
// missed line shows now, so a miss always reads exactly once. Other duties' notices, and any before Home's first read, show. Studio only
// hides it: the notice stays open in Core's queue (the network's Needs you and Core's own counts still see it).
export const PRESS_DUTY_JOBS = new Set();
const MISSED_TAG = "watchdog-missed-duty";
// One notice carries every miss of its duty while it's open (Core adds each later occurrence's watchdog-occurrence tag to it; the
// walk showed two). It folds however many it carries, while Home's line says that duty's current miss: the duty, its writer and the fix are
// the same for each, and the gate is Home's line, not the count. When a delivery ends Home's line, the notice is a card again with all its
// misses, so none is ever zero times (a one-tag rule would say every repeated miss twice).
const pressMissed = (/** @type {any} */ row, /** @type {string[]} */ tags) => tags.includes(MISSED_TAG)
  && tags.some((t) => t.startsWith("watchdog-occurrence:"))
  && typeof row?.summary === "string" && row.summary.startsWith("A scheduled reminder for ")
  && tags.some((t) => t.startsWith("watchdog-job:") && PRESS_DUTY_JOBS.has(t.slice("watchdog-job:".length)));
export const systemRow = (row) => {
  const tags = Array.isArray(row?.tags) ? row.tags.filter((t) => typeof t === "string") : [];
  if (tags.includes(MISSED_TAG)) return pressMissed(row, tags);
  if (tags.includes(PARKED_TAG)) return parkedNotice(row, tags);
  if (tags.includes(WAKE_TAG)) return tags.some((t) => WAKE_DEDUP.test(t)) && typeof row.summary === "string" && wakeTitled(row.summary, tags);
  if (!tags.some((t) => SYSTEM_TAGS.includes(t))) return false;
  const summary = typeof row.summary === "string" ? row.summary : "";
  const d = tags.map((t) => SWEEP_DEDUP.exec(t)).find(Boolean);
  if (d) return sweepTitled(summary, d[1]);
  const backlog = tags.map((t) => SWEEP_BACKLOG.exec(t)).find(Boolean);
  if (!backlog) return false;
  return (summary.startsWith("Checked on ") && / nobody has picked up$/.test(summary))
    || summary.startsWith(`Stuck sweep: unclaimed-backlog on ${backlog[1]} (`)
    // A notice to a seat's delegation parent is keyed '<seat>=><parent>' (queue-stuck-sweep.ts parentBacklogTag), and the old
    // title named both: "Stuck sweep: unclaimed-backlog on <seat>, for its delegation parent <parent> (<n> row…)".
    || (backlog[1].includes("=>") && summary.startsWith(`Stuck sweep: unclaimed-backlog on ${backlog[1].split("=>")[0]}, for its delegation parent ${backlog[1].split("=>").slice(1).join("=>")} (`));
};
/** A relay Core recorded itself from a network hub's answer (relayed-answers.ts: `network: { hubQitemId, answeredByName }`, only on Core's
 *  own network relays; the relayed-answer route never passes one, so no relayer can set it). @param {any} a */
const networkRelay = (a) => a?.kind === "relayed-answer" && !!a.network && typeof a.network === "object" && typeof a.network.hubQitemId === "string" && !!a.network.hubQitemId;
/** A relay this Studio's mirror wrote from a network copy's answer (needs-notify mirrorPass, channel "network-request"): given on the network,
 *  by the one person the network lists (the mirror files there only then). @param {any} a */
const mirrorRelay = (a) => a?.kind === "relayed-answer" && a.channel === "network-request";
/** The name the network showed for who answered, as words: no control characters, at most 120; "" when none. @param {unknown} n */
const netName = (n) => (typeof n === "string" ? n.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) : "");
/**
 * A held reply (an agent holding its answer for its owner's approval) files one row per held answer to that owner, tagged held-reply and
 * held-for:<the request it answers> (held-for:chat:<the asker's address> for a chat message), with a question 'send' (approve / decline) and
 * the exact answer as its body. It's one only when the tag AND the 'send' question are both there. -> { for: row id | null, asker } or null.
 * @param {string[]} tags @param {any} q
 */
export function heldReplyOf(tags, q) {
  if (!tags.includes("held-reply") || !Array.isArray(q) || !q.some((x) => x?.id === "send")) return null;
  const f = (tags.find((t) => t.startsWith("held-for:")) ?? "").slice(9);
  const asker = f.startsWith("chat:") && /^[^\s@]{1,120}@[^\s@]{1,120}$/.test(f.slice(5)) ? f.slice(5) : null;
  return { for: !asker && ID.test(f) ? f : null, asker };
}
/** The person a held reply answers, as the card names them: "you", their name, or their address's first part. @param {string} address @param {any} who */
export function heldPerson(address, who = {}) {
  const p = /** @type {any} */ (classify(address, who));
  return p.kind === "you" ? "you" : (typeof p.name === "string" && p.name) || address.split("@")[0];
}
/**
 * @param {any} row a Core queue row
 * @param {{ who?: Parameters<typeof classify>[1], refs?: (id: string, tags: string[]) => any, layer?: (id: string, row: any) => string }} [opts]
 * @returns {import("../../../web/types").Item | null}
 */
export function toItem(row, { who = {}, refs = () => null, layer = () => "current" } = {}) {
  if (!row || typeof row !== "object" || typeof row.qitemId !== "string" || !ID.test(row.qitemId)) return null;
  if (systemRow(row)) return null;
  const tags = Array.isArray(row.tags) ? row.tags.filter((t) => typeof t === "string") : [];
  const streams = tagValues(tags, "workstream").filter((s) => STREAM.test(s) && s.length <= 40);
  const state = typeof row.state === "string" ? row.state : "";
  const stored = typeof row.summary === "string" && row.summary.trim() ? row.summary.trim() : firstLine(row.body);
  // Only a row Core's network connector made reads as a network request: its local id is qitem-net-<20 hex> and its source is
  // the daemon (Core network-connector.ts: networkLocalItemId, LOCAL_SOURCE daemon@kernel). Any other row that merely starts its summary
  // "From x@y via network hub: …" keeps its own title, so it can't pass as a network agent's request.
  const fromHub = connectorRow(row);
  const net = fromHub ? networkTitle(stored, who, requesterConnection(tags)) : null;
  const toHub = !fromHub && outboundRow(row), out = toHub ? networkToTitle(stored, who, peerConnection(tags)) : null;
  // Core's own permission ask (tagged runner-permission) reads "<agent> asks to run: <command>"; its command is code on the card.
  // The list's title keeps the summary's short form; the asking card shows the whole command (wholeCommand), clamped until Show all.
  const shortForm = tags.includes("runner-permission") ? permissionParts(stored) : null, permission = wholeCommand(shortForm, row.body);
  const title = net ? net.title : out ? out.title : shortForm ? `${shortForm.lead} ${shortForm.command}` : namePeople(redactHub(answeredTitle(stored, who)), who);
  const q = Array.isArray(row.humanQuestions) ? row.humanQuestions : null;
  // A held reply's title is the approval itself, "Approve <agent>'s answer to <person>?"; the answer is the card's body. Its asker from a
  // request row is named once that row is read (needs.mjs); until then, by the agent alone.
  const held = heldReplyOf(tags, q), heldWho = held ? /** @type {any} */ (classify(row.sourceSession, who)) : null;
  const heldAgent = held ? (typeof heldWho?.name === "string" && heldWho.name ? heldWho.name : String(row.sourceSession ?? "").split("@")[0]) : "";
  const questionsOk = q === null || q.every((x) => x && typeof x.id === "string" && typeof x.question === "string" && Array.isArray(x.options) && x.options.length >= 2 && x.options.every((o) => o && typeof o.id === "string" && typeof o.label === "string"));
  // A request sent to a network agent is that agent's to answer, not Core's relay (daemon@kernel): named as the network names it.
  // Its address stays "" (no seat on this machine: nothing local acts on it); networkAddress is the network's address for it, so the page's
  // one naming rule (partyAddress -> namesOf) reads it apart from a same-named seat here ("dev-build · beta" / "dev-build · alpha").
  const assignee = out ? /** @type {const} */ ({ kind: "agent", address: "", name: out.to ?? "a network agent", rig: "", ...(out.toAddress ? { networkAddress: out.toAddress } : {}) })
    : classify(row.destinationSession, who);
  const lastAnswer = Array.isArray(row.answers) ? row.answers.at(-1) : null;
  // One answer given in the network's Needs you comes back as one relay per question (Core's carryAnswerToAsk): the card's answer is all of
  // them, in its questions' order ("Change, Paper"), never only the last question's.
  const netParts = networkRelay(lastAnswer) ? row.answers.filter((a) => networkRelay(a) && a.network.hubQitemId === lastAnswer.network.hubQitemId && typeof a.text === "string") : [];
  const order = (a) => { const i = Array.isArray(row.humanQuestions) ? row.humanQuestions.findIndex((x) => x?.id === a.questionId) : -1; return i < 0 ? Infinity : i; };
  const recordedText = netParts.length > 1 ? [...netParts].sort((x, y) => order(x) - order(y)).map((a) => a.text.trim()).filter(Boolean).join(", ") : lastAnswer?.text;
  const delegated = row.delegatedDecision;
  return {
    id: row.qitemId,
    title: held ? cutWords(heldWords.title(heldAgent, held.asker ? heldPerson(held.asker, who) : "the person who asked"), 160) : title ? cutWords(title, 160) : null,
    ...(held ? { heldReply: { for: held.for, asker: held.asker, agent: heldAgent } } : {}),
    ...(permission ? { permission } : {}),
    ...(net ? { network: { from: net.from, ...(net.fromId ? { fromId: net.fromId } : {}), ...(net.fromAddress ? { fromAddress: net.fromAddress } : {}) } }
      : out ? { network: { from: null, to: out.to, ...(out.toId ? { toId: out.toId } : {}), ...(out.toAddress ? { toAddress: out.toAddress } : {}) } } : {}),
    body: typeof row.body === "string" ? permissionLines(out ? scrubOutboundBody(row.body) : scrubHubBody(fromHub ? dropConnectorFooter(row.body, row.qitemId) : row.body)) : null,
    // The item's evidence (Core's evidenceRef: a file path or a link), shown as a link into Files when it resolves.
    evidence: typeof row.evidenceRef === "string" && row.evidenceRef.trim() ? row.evidenceRef.trim().slice(0, 500) : null,
    // A pending row addressed to a PERSON isn't 'waiting to start', as if nobody had it: it's waiting on them.
    // An UPDATE to a person (Core humanIntent "update"): something to read, never waiting on them. Needs you lists
    // it under FYI, quiet and uncounted, so every place says the same: "For you · FYI", and fyi keeps it out of "waiting on you".
    ...(row.humanIntent === "update" && (assignee.kind === "you" || assignee.kind === "person") ? { fyi: true } : {}),
    state, stateWords: state === "pending" && row.humanIntent === "update" && (assignee.kind === "you" || assignee.kind === "person") ? `For ${assignee.kind === "you" ? "you" : assignee.name ?? "a person"} · FYI`
      : state === "pending" && (assignee.kind === "you" || assignee.kind === "person") ? `Waiting on ${assignee.kind === "you" ? "you" : assignee.name ?? "a person"}` : STATE_WORDS[state] ?? null, open: OPEN.has(state),
    // Core closes a withdrawn ask as state 'done' with closureReason 'canceled': said as canceled, never as done or answered.
    ...(state === "canceled" || (state === "done" && row.closureReason === "canceled") ? { canceled: true } : {}),
    assignee, from: typeof row.sourceSession === "string" && row.sourceSession ? sourceOf(row, tags, who) : null,
    // A cross-person answer belongs to its addressee even when this viewer IS that addressee.
    // Keep the answer's provenance unchanged; naming the addressee never verifies the declared answerer.
    ...(lastAnswer?.by && row.destinationSession && lastAnswer.by !== row.destinationSession
      ? { answeredFor: classify(row.destinationSession, { ...who, person: null }) } : {}),
    // A handed-on item is history, so Who names where it went. Core records the next owner as
    // handedOffTo, or (native hand-off) a SEAT as closureTarget. An item id there names no owner without another read, so nothing is shown.
    handedTo: state === "handed-off" ? (() => { const t = [row.handedOffTo, row.closureTarget].find((x) => typeof x === "string" && x && !x.startsWith("qitem-"));
      return t ? classify(t, who) : null; })() : null,
    // The item it was handed on to, by id, so a list can say where the work continued.
    // Core closes most hand-ons to an item as state 'done' with closureReason 'handed_off_to' ('handed-off' rows mostly name a cross-host qitem-xh-…@host), so either shape is a hand-on.
    nextItem: state === "handed-off" || (state === "done" && row.closureReason === "handed_off_to") ? [row.closureTarget, row.handedOffTo].find((x) => typeof x === "string" && x.startsWith("qitem-") && ID.test(x)) ?? null : null,
    blockedOn: typeof row.blockedOn === "string" && row.blockedOn ? row.blockedOn : null,
    workstream: streams[0] ?? null, alsoIn: streams.slice(1),
    project: tagValues(tags, "project")[0] ?? null, mission: tagValues(tags, "mission")[0] ?? null, slice: tagValues(tags, "slice")[0] ?? null,
    reference: refs(itemKey(row.qitemId, row.hostId), tags),   // another machine's interim number is its own: '<machine>/<id>' in the map
    ask: {
      intent: row.humanIntent === "decision" || row.humanIntent === "update" ? row.humanIntent : null,
      questions: questionsOk ? (q ?? []).map((x) => ({ id: x.id, question: cut(x.question, 500), options: x.options.map((o) => ({ id: o.id, label: cut(o.label, 75), recommended: o.recommended === true })) })) : null,
      answers: row.humanAnswers && typeof row.humanAnswers === "object" ? row.humanAnswers : null,
      detail: typeof row.humanDetail === "string" ? permissionLines(row.humanDetail) : null,
      // What the asking agent proposed for the decision record ('Decision title:' / 'Standing:' lines); the card prefills it.
      ...(row.humanIntent !== "update" ? { proposal: proposalOf(row.humanDetail, row.body) } : {}),
      recorded: lastAnswer && typeof lastAnswer.text === "string" ? {
        text: recordedText, at: typeof lastAnswer.at === "string" ? lastAnswer.at : null,
        by: classify(lastAnswer.by, who), provenance: lastAnswer.recordedIdentity?.provenance ?? null,
        reply: typeof lastAnswer.qitemId === "string" && ID.test(lastAnswer.qitemId) ? lastAnswer.qitemId : null,   // its own reply row
        // An answer given in the network's Needs you, which Core itself recorded on the card (its relay's own `network` field, which no
        // relayer can set): said as given on the network, by whom; when Core credited no one here (the binding's seat), the name the network
        // showed beside it (networkName), never "someone" and never the card's own person. An answer this Studio's mirror brought back the
        // seat way (channel "network-request") reads as given on the network too.
        ...(networkRelay(lastAnswer) ? { via: "network", ...(netName(lastAnswer.network.answeredByName) ? { networkName: netName(lastAnswer.network.answeredByName) } : {}) }
          : mirrorRelay(lastAnswer) ? { via: "network" } : {}),
      } : null,
    },
    delegatedDecision: delegated && typeof delegated.decidedBy === "string" ? {
      applicationId: delegated.applicationId, by: classify(delegated.decidedBy, who),
      at: delegated.decidedAt ?? null, reason: typeof delegated.reason === "string" ? delegated.reason : null,
      choices: Array.isArray(delegated.choices) ? delegated.choices.map((q) => ({ question: q.question, chosen: q.chosen, options: q.options })) : [],
    } : null,
    revision: typeof row.decisionRevision === "string" && row.decisionRevision ? row.decisionRevision : null,
    shape: askShape(row),
    urgency: typeof row.priority === "string" && row.priority !== "routine" ? row.priority : null,
    createdAt: typeof row.tsCreated === "string" ? row.tsCreated : null,
    updatedAt: typeof row.tsUpdated === "string" ? row.tsUpdated : null,
    // Whether this row carried Core's answers at all (a compact list row may not): only then can "not answered" be said (work view.mjs).
    answersRead: Array.isArray(row.answers),
    // A change to a person's Needs you notes they didn't make themselves (Core tags its one update to them person-notes, with the revision):
    // the card offers Undo, by that revision, and a link to What I bring you.
    ...(row.humanIntent === "update" && tags.includes("person-notes") && /^[^@\s]+@external$/.test(String(row.destinationSession ?? "")) && notesRevisionOf(tags)
      ? { notesChange: { person: String(row.destinationSession).slice(0, -"@external".length), revision: notesRevisionOf(tags) } } : {}),
    // A staged tour item carries the tag 'tour' and is labelled so nobody takes it for real work.
    tour: tags.includes("tour"),
    // A context repair OpenRig asks about (Core's context-repair:<id> tag): an action with its own record and undo, so its Accept is
    // no team Decision, and only its options mean anything.
    ...(tags.some((t) => /^context-repair:[0-9a-f]{16}$/.test(t)) ? { contextRepair: tags.find((t) => /^context-repair:[0-9a-f]{16}$/.test(t)).slice(15) } : {}),
    layer: layer(row.qitemId, row),
  };
}

/** The notes revision a person-notes update names (person-notes-revision:<hex>), or null. @param {string[]} tags */
const notesRevisionOf = (tags) => tagValues(tags, "person-notes-revision").find((v) => /^[0-9a-f]{1,64}$/.test(v)) ?? null;

/** The item's reference: its own ref: tag first (Core, always wins), else the interim map entry for (daemonId, id), else null. */
export function referenceOf(id, tags, { daemonId = null, map = null } = {}) {
  const own = tagValues(tags, "ref").filter((v) => REF.test(v));
  if (own.length) return { ref: own[0], source: "tag", ...(own.length > 1 ? { conflict: own.slice(1) } : {}) };
  const hit = daemonId && map?.byItem?.[`${daemonId}/${id}`];
  return hit && typeof hit.ref === "string" && REF.test(hit.ref) ? { ref: hit.ref, source: "map" } : null;
}

/** The one Core item a reference names, as Work's citations and the Press's links find it: its own ref:
 *  tag through Core's list first, else this daemon's interim map. { id } for exactly one, { ambiguous: true } for several, else null.
 *  @param {(p: string) => Promise<any>} daemon @param {any} store @param {string|null} daemonId @param {string} ref */
export async function idForRef(daemon, store, daemonId, ref) {
  if (!REF.test(ref)) return null;
  const r = await daemon(`/api/queue/list?${new URLSearchParams({ tag: `ref:${ref}`, limit: "3", compact: "1" })}`).catch(() => null);
  const hits = r?.status === 200 && Array.isArray(r.body) ? r.body.filter((x) => typeof x?.qitemId === "string") : [];
  if (hits.length === 1) return { id: hits[0].qitemId };
  if (hits.length > 1) return { ambiguous: true };
  const map = store?.read?.("references");
  const byItem = map?.ok ? map.data?.byItem ?? {} : {};
  const keys = Object.keys(byItem).filter((k) => byItem[k]?.ref === ref && (!daemonId || k.startsWith(daemonId + "/")));
  return keys.length === 1 ? { id: keys[0].slice(keys[0].indexOf("/") + 1) } : keys.length > 1 ? { ambiguous: true } : null;
}

/**
 * Allocate (or return) the interim reference for an existing item: idempotent per (daemonId, id); counters only go up; never reused.
 * code: the item's workstream code, or "GEN". Pure: returns { data, result } for store.update().
 */
export function allocate(map, { daemonId, id, code, now = new Date().toISOString() }) {
  if (!daemonId) return { error: "This machine has no daemon id configured, so it can't number items." };
  if (!/^[A-Z]{2,4}$/.test(code)) return { error: "That workstream has no code." };
  const key = `${daemonId}/${id}`;
  const existing = map.byItem?.[key];
  if (existing?.ref) return { data: null, result: existing.ref };
  const { counters, ref } = next(map, code);
  return { data: { ...map, counters, byItem: { ...(map.byItem ?? {}), [key]: { ref, at: now } } }, result: ref };
}

/**
 * Reserve a number for an item an agent is about to create (it puts `ref:<number>` on the item at creation, which is the end state:
 * the tag is then the item's reference and no map entry is needed). Each call is a new number; requestKey makes a retry of the same
 * request return the same number. Pure, for store.update().
 */
export function reserve(map, { code, requestKey, now = new Date().toISOString() }) {
  if (!/^[A-Z]{2,4}$/.test(code)) return { error: "That workstream has no code." };
  if (typeof requestKey !== "string" || !/^[A-Za-z0-9_-]{8,80}$/.test(requestKey)) return { error: "A request key is required (8-80 letters, digits, - or _)." };
  const had = map.reserved?.[requestKey];
  if (had?.ref) return { data: null, result: had.ref };
  const { counters, ref } = next(map, code);
  return { data: { ...map, counters, reserved: { ...(map.reserved ?? {}), [requestKey]: { ref, at: now } } }, result: ref };
}

function next(map, code) {
  const counters = { ...(map.counters ?? {}) };
  // The counter never goes below a number already handed out (a missing or hand-edited counter can't reissue one).
  const used = [...Object.values(map.byItem ?? {}), ...Object.values(map.reserved ?? {})].map((e) => REF.exec(e?.ref ?? "")).filter((m) => m && m[1] === code).map((m) => Number(m[2]));
  const n = Math.max(0, Number(counters[code] ?? 0), ...used) + 1;
  counters[code] = n;
  return { counters, ref: `${code}-${String(n).padStart(4, "0")}` };
}
