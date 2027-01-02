// This daemon enrolled in an account, so the person connects a seat by its own name instead of a hub URL and a token
// file. Enrolling trades a one-time code from the account page for this installation's key. Connecting a seat lists the
// installation's participants with the account, each by its own session name (`local`, `pod-seat@rig`) and, once it has
// one, the connection the hub issued it. The account answers each participant's address on the network
// (`<local>@<this machine's id>`), its connection, a bearer for a newly listed one, the network, and the MCP front the
// binding then reaches. A participant the installation stops listing is revoked there.
//
// The account replaces the whole list on every change, so changes to one installation's list, and a replaced enrollment,
// run one at a time, each reading what it needs inside its turn. One enroll, connect or disconnect spends at most one
// deadline with the account, waiting for its turn included.
import type Database from "better-sqlite3";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, renameSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { displayLine, displayText } from "../text-cut.js";
import { resolveRigRepresentativeNodeId } from "../queue-owner.js";
import { cleanHubText, withoutToken } from "./hub-client.js";
import { NetworkBindingError, readNetworkCredential, readPrivateToken, seatGone, writePrivateToken, type NetworkBinding, type NetworkBindingStore } from "./network-bindings.js";
import { hubDeadline } from "./hub-deadline.js";
import { connectedSeatFacts, SEAT_STATE_REFRESH_MS, type ConnectedSeatObservation, type ConnectedSeatReport } from "./seat-state.js";
import type { ProviderHoldShown } from "../wake-records.js";

/** The account's network an enrollment belongs to: its id (the key), its handle (the network's address) and its label
 *  (the person's renamable name for it). Null until an answer from the account names it. */
export interface EnrolledNetwork { id: string; handle: string | null; label: string | null }

export interface NetworkInstallation {
  id: string;
  site: string;
  /** The account's id for this installation. */
  installationId: string;
  name: string | null;
  allowHttp: boolean;
  createdAt: string;
  network: EnrolledNetwork | null;
  /** Set when the enrollment was unenrolled; the row stays as history. */
  endedAt: string | null;
  /** For an unenrolled enrollment: whether the account confirmed it ended the installation there. */
  accountUnenroll: "confirmed" | "unconfirmed" | null;
  /** The person's choice about sharing this machine's fleet inventory with this network: "on", "off", or null for no
   *  choice, which shares it only on a network they own (fleet-inventory.ts). */
  inventorySharing: "on" | "off" | null;
}

/** An enroll's answer. A replaced enrollment names the bindings it ended, whose names the old installation may still list,
 *  and any cleanup after the switch that didn't finish. */
export interface EnrollResult extends NetworkInstallation {
  replaced?: { endedBindings: Array<{ id: string; localSession: string; participantName: string | null }>; oldAccount?: "confirmed" | "unconfirmed"; problems?: string[] };
}

interface Row {
  id: string; site: string; installation_id: string; name: string | null; allow_http: number; created_at: string;
  network_id: string | null; network_handle: string | null; network_label: string | null; ended_at: string | null; account_unenroll: string | null;
  inventory_sharing: string | null;
}

const project = (row: Row): NetworkInstallation => ({
  id: row.id, site: row.site, installationId: row.installation_id, name: row.name, allowHttp: row.allow_http === 1, createdAt: row.created_at,
  network: row.network_id ? { id: row.network_id, handle: row.network_handle, label: row.network_label } : null,
  endedAt: row.ended_at,
  accountUnenroll: row.account_unenroll === "confirmed" || row.account_unenroll === "unconfirmed" ? row.account_unenroll : null,
  inventorySharing: row.inventory_sharing === "on" || row.inventory_sharing === "off" ? row.inventory_sharing : null,
});

/** An enrollment as a person reads it: the network's label and handle, or that it isn't known yet. */
export function networkName(installation: Pick<NetworkInstallation, "network">): string {
  const network = installation.network;
  if (!network) return "network not yet known";
  const handle = network.handle ? ` (${network.handle})` : "";
  return `${network.label ?? network.id}${handle}`;
}

/** The network an account answer names: its `network` field. Null when it names none; nothing else in an answer is
 *  read as a network. */
export function answeredNetwork(body: unknown): EnrolledNetwork | null {
  const answer = (body ?? {}) as { network?: { id?: unknown; handle?: unknown; label?: unknown } | null };
  const text = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);
  // A label and handle are account text that becomes part of OpenRig's own lines (enroll, status, connect, disconnect and the
  // refusals that name a network): kept as one plain line from the moment they're read, so they can't split or restyle one.
  const plain = (value: unknown) => (typeof value === "string" && displayLine(value) ? displayLine(value) : null);
  const id = text(answer.network?.id);
  return id ? { id, handle: plain(answer.network?.handle), label: plain(answer.network?.label) } : null;
}

/** The name a computer seat joins a network as (`local`): its pod and member, each lowercase letters and digits only, with
 *  the one dash between them, then its rig. At most 128 characters. Compared byte for byte, never folded. */
const NETWORK_LOCAL = /^[a-z0-9]+-[a-z0-9]+@[A-Za-z0-9_-]+$/;
const NETWORK_LOCAL_MAX = 128;
const POD_OR_MEMBER = /^[a-z0-9]+$/;
const NETWORK_RIG = /^[A-Za-z0-9_-]+$/;
/** This machine's location on a network is its own id: a registry id of at most 64 characters (a network constraint,
 *  not a cap on every registry id), and none of the names OpenRig keeps for itself. */
const NETWORK_LOCATION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const RESERVED_LOCATIONS = new Set(["kernel", "host", "local", "external", "localhost"]);

const POD_MEMBER_RULE = "A seat's name on a network is pod-seat@rig with exactly one dash: its pod and its member are each lowercase letters and digits only (a-z, 0-9), and its rig is letters, digits, dashes and underscores, at most 128 characters in all.";
// Renaming in the rig spec and launching again makes a new node, so a new seat: it never brings this one back. A seat with
// a binding here carries it to the new seat (network-connector.ts carryHeldBinding); with the rest of the held words, that
// stays under the 500 characters a binding's stored error keeps for a seat name of about 40 characters with a 20-character
// member. A seat with none connects the new seat.
const renameInSpec = (part: string, bound: boolean) => bound
  ? `A rename of its ${part} in its rig spec makes a new seat; rig network connect <new seat> --binding <binding id> moves this binding and work there.`
  : `A rename of its ${part} in its rig spec, then launching the rig again, makes a new seat to connect with rig network connect <new seat>.`;

/** The seat's current session name: the node's latest session, as the connector reads it. */
function currentSessionOf(db: Database.Database, nodeId: string): string | null {
  const row = db.prepare("SELECT session_name FROM sessions WHERE node_id = ? ORDER BY created_at DESC, id DESC LIMIT 1")
    .get(nodeId) as { session_name: string } | undefined;
  return row?.session_name ?? null;
}

/** The name a seat joins a network as, read from Core's own records of its node: the pod's namespace and the member id
 *  (the node's logical id is `<pod>.<member>`), never split from the session string, where a dashed member can't be told
 *  from a dashed pod. It must be the seat's canonical session name. Otherwise why not, in words that name the seat, the
 *  part that breaks the rule and the rule itself. `bound`: the words are for a seat's binding here, so a rename's remedy
 *  carries that binding; otherwise it connects the renamed seat. */
export function networkLocalOf(db: Database.Database, nodeId: string, bound = false): { ok: true; local: string } | { ok: false; message: string } {
  const row = db.prepare(`SELECT n.logical_id AS logicalId, p.namespace AS pod, r.name AS rig FROM nodes n JOIN rigs r ON r.id = n.rig_id
    LEFT JOIN pods p ON p.id = n.pod_id WHERE n.id = ?`).get(nodeId) as { logicalId: string; pod: string | null; rig: string } | undefined;
  const session = currentSessionOf(db, nodeId);
  const seat = session ?? row?.logicalId ?? nodeId;
  const refuse = (why: string, rename: string | null) => ({ ok: false as const,
    message: `${seat} can't join the network: ${why} ${POD_MEMBER_RULE}${rename ? ` ${renameInSpec(rename, bound)}` : ""}` });
  if (!row) return refuse("its seat isn't on this machine any more.", null);
  const pod = row.pod ?? "";
  if (!pod) return refuse("it isn't in a pod, so it has no pod-seat name.", "pod");
  if (!row.logicalId.startsWith(`${pod}.`)) return refuse(`its records name its pod '${pod}', but its logical id is '${row.logicalId}'.`, null);
  const member = row.logicalId.slice(pod.length + 1);
  if (!POD_OR_MEMBER.test(pod)) return refuse(`its pod '${pod}' ${breaks(pod)}.`, "pod");
  if (!POD_OR_MEMBER.test(member)) return refuse(`its member '${member}' ${breaks(member)}.`, "member");
  if (!NETWORK_RIG.test(row.rig)) {
    return refuse(`its rig '${row.rig}' ${row.rig.includes("@") ? "has an @" : "has a character other than letters, digits, dashes and underscores"}.`, "rig");
  }
  const local = `${pod}-${member}@${row.rig}`;
  if (local.length > NETWORK_LOCAL_MAX) return refuse(`its name is ${local.length} characters.`, "pod, member or rig");
  if (session !== null && session !== local) return refuse(`its session name '${session}' isn't '${local}', the name its records give it.`, null);
  // Every check above is a part of this one rule; it's kept whole so the two can't drift apart.
  if (!NETWORK_LOCAL.test(local)) return refuse(`'${local}' doesn't fit the rule.`, null);
  return { ok: true, local };
}

/** Why `--hub --as <address>` can't bind this seat, or null: the address the hub assigned must be the seat's own name (its
 *  parts 1 and 2, from Core's records, under the network's rule) at this machine's id (part 3), byte for byte, as the
 *  account path checks the address it's answered. */
export function directAddressProblem(db: Database.Database, nodeId: string, hubSeat: unknown, selfHostId: string | null): string | null {
  const named = networkLocalOf(db, nodeId);
  if (!named.ok) return named.message;
  if (!selfHostId) return "This daemon hasn't resolved its host id yet. Try again once it's fully up.";
  const location = networkLocationProblem(selfHostId);
  if (location) return location;
  const expected = `${named.local}@${selfHostId}`;
  const given = typeof hubSeat === "string" ? hubSeat.trim() : "";
  if (given === expected) return null;
  if (!given) return `No address was given. A seat joins as its own name at this machine's id, ${expected}: connect with --as ${expected}.`;
  return `'${given}' isn't this seat's address on the network: a seat joins as its own name at this machine's id, ${expected}. Connect with --as ${expected}, the address the hub must have assigned it.`;
}

/** What in a pod or member breaks the lowercase-letters-and-digits rule, in words. */
function breaks(part: string): string {
  if (part.includes("-")) return "has a dash";
  if (/[A-Z]/.test(part)) return "has an uppercase letter";
  if (part.includes(".")) return "has a dot";
  if (part.includes("_")) return "has an underscore";
  return "has a character other than lowercase letters and digits";
}

/** Why this machine's id can't be its location on a network, or null when it can. */
export function networkLocationProblem(id: string): string | null {
  // The reserved words in any case, as the boot seed check reads them: `Kernel` is refused too.
  if (NETWORK_LOCATION.test(id) && !RESERVED_LOCATIONS.has(id.trim().toLowerCase())) return null;
  return `This machine's id, '${id}', can't be its location on a network: a location starts with a letter or digit, then up to 63 letters, digits, dots, dashes or underscores, and isn't kernel, host, local, external or localhost in any case. The id is set once, at the daemon's first start (from host.name, when that's set then), and this version of OpenRig can't change it afterwards, so this machine can't join a network.`;
}

/** Where the installation key lives: `<home>/network-secrets/<installation>/key.json`, private to this user. */
export function networkInstallationKeyFile(home: string, id: string): string {
  if (!/^neti-[0-9a-f]{20}$/.test(id)) throw new NetworkBindingError("invalid_installation_id", `'${id}' isn't a network installation id.`);
  return join(home, "network-secrets", id, "key.json");
}

/** The state reason of a binding a replaced enrollment ended: its name belongs to the old installation. */
export const REPLACED_REASON = "replaced by a new enrollment";

/** The state reason of a binding its enrollment's unenroll ended. */
export const UNENROLLED_REASON = "its network was unenrolled";

/** The words for a binding made through an account that waits for its owner's Reconnect: why (the account's answer, or the
 *  network's refusal of its key), what that means here, and what brings it back on the same connection. */
export function awaitingReconnectWords(local: string, why: string): string {
  return `${why} It takes no network work here, and its key isn't used. OpenRig keeps it listed with the account, so the connection keeps its work and history: once its owner reconnects it on the account page, run rig network connect ${local} (or restart this daemon) and it takes its new key.`;
}

/** A binding the account still lists but gave no new key, after the network refused its last one: what it is, how to recover, then what's
 *  kept. It's stored as the binding's last error, which keeps 500 characters (recordError), so the seat is named once, in the command
 *  (`rig network status` lists the seat beside it), and the way back comes before the reassurance: with a seat name of any allowed length
 *  (NETWORK_LOCAL_MAX, 128), the step ends by character 447, and only the reassurance can be cut. */
export function noKeyWords(local: string): string {
  return `This connection takes no network work here: the network refused its last key, and the account's answer gave no new one. `
    + `Run rig network connect ${local} to ask the account for a new key. If it still has none, its owner disconnects and reconnects it on the `
    + `account page, under the name shown there, then runs that command again. OpenRig keeps it listed, with its connection, work and history, `
    + `and takes a new key when the account gives one.`;
}

/** The way out when the account gives no new key for a binding's connection: run connect again, which asks the account for
 *  a fresh key (`rekey`); an account that doesn't give one then needs its owner's Disconnect and Reconnect on the account
 *  page, under the name that page shows. */
export function noKeyRemedy(local: string): string {
  return `Run rig network connect ${local}: it asks the account for a new key. If it still has none after that, its owner disconnects it and reconnects it on the account page, under the name the page shows, then runs rig network connect ${local} again.`;
}

/** The words for a binding whose key the network refused, though nobody may have acted: its owner disconnected it, another
 *  copy of this OpenRig home took its connection, or a new key was lost before it was stored (a stop during a carry). */
/** Why a removed or archived seat isn't connected, and what to do instead. */
export function goneSeatWords(session: string, gone: "removed" | "archived"): string {
  const why = gone === "removed" ? `${session} was removed here` : `${session} is in an archived rig here`;
  return `${why}, so connecting it would make a network agent that takes requests nobody works on. If you renamed it, connect the seat the rename made: rig network connect <new seat>. A binding it had moves with rig network connect <new seat> --binding <id> (rig network status lists it).`;
}

export function keyRefusedWords(local: string, why: string): string {
  return `${why} Its owner may have disconnected it on the account page, another copy of this OpenRig home may have taken its connection, or a new key was lost before it was stored (a stop during a carry). It takes no network work here, and its key isn't used. OpenRig keeps it listed with the account, so the connection keeps its work and history. ${noKeyRemedy(local)}`;
}

/** An unenroll's answer: the enrollment as it now stands (ended), the bindings it ended, whether the account confirmed it
 *  ended the installation there, why not when it didn't, and any local cleanup that didn't finish. */
export interface UnenrollResult extends NetworkInstallation {
  endedBindings: Array<{ id: string; localSession: string; participantName: string | null }>;
  account: "confirmed" | "unconfirmed";
  accountProblem?: string;
  problems?: string[];
}

/** A replace whose code renewed a different enrollment here: that one's new key is kept, so the route wakes its export. */
export class RenewedElsewhere extends NetworkBindingError {
  constructor(message: string, readonly renewed: string) { super("already_enrolled", message, 409); }
}

/** The account answered an enroll with already_enrolled, and named the network when it could. */
class AlreadyEnrolled extends NetworkBindingError {
  constructor(message: string, readonly network: EnrolledNetwork | null) { super("already_enrolled", message, 409); }
}

/** The enrollments a ref names exactly: the one whose id here it is, else those whose network id or handle it is, as stored or as
 *  status prints it (displayLine). An id here is unique, while another site's network id or handle can be any text, this id
 *  included, so the id is checked first. Counting the printed spelling too means a handle copied from status names the enrollment
 *  it was printed for, or is ambiguous; never another whose stored handle happens to be that spelling. */
const named = (ref: string, among: NetworkInstallation[]): NetworkInstallation[] => {
  const own = among.find((i) => i.id === ref);
  return own ? [own] : among.filter((i) => i.network?.id === ref || i.network?.handle === ref || (!!i.network?.handle && displayLine(i.network.handle) === ref));
};
/** The enrollments whose network label a ref is, as stored or as status prints it. */
const labeled = (ref: string, among: NetworkInstallation[]): NetworkInstallation[] =>
  among.filter((i) => i.network?.label === ref || (!!i.network?.label && displayLine(i.network.label) === ref));
/** What to type to name an enrollment among some: its handle when that names only it there, else its id here, which always
 *  does. Each site makes its own handles, so two sites' networks can share one. */
const selector = (i: NetworkInstallation, among: NetworkInstallation[]): string => {
  const handle = i.network?.handle;
  const hits = handle ? named(handle, among) : [];
  return handle && hits.length === 1 && hits[0] === i ? handle : i.id;
};
/** Each enrollment and what to type for it. Two that would read alike also say their site. */
const choices = (among: NetworkInstallation[]): string => [...among].sort((a, b) => {
  for (const [left, right] of [[networkName(a), networkName(b)], [a.site, b.site], [a.id, b.id]]) {
    if (left !== right) return left! < right! ? -1 : 1;
  }
  return 0;
}).map((i) => {
  const name = networkName(i);
  const site = among.some((j) => j !== i && networkName(j) === name) ? ` at ${i.site}` : "";
  return `${name}${site}: ${selector(i, among)}`;
}).join("; ");

/** What's known about the account's side of an ended binding made through it: confirmed dropped, unconfirmed (a removal
 *  that failed or whose answer was lost), or left with an earlier account installation after the enrollment was replaced,
 *  which this daemon's key can neither drop nor confirm. `accountInstallationNow` is the account's id for the binding's
 *  enrollment as it is now. */
export function accountRemoval(binding: NetworkBinding, accountInstallationNow: string | null | undefined): "confirmed" | "unconfirmed" | "old-installation" | null {
  // One waiting for its owner's Reconnect is still listed there, on purpose: nothing is being removed.
  if (!binding.installationId || binding.state === "active" || binding.awaitingReconnectAt) return null;
  if (binding.accountRemovedAt) return "confirmed";
  // The hub refused its credential, so nothing live is left there.
  if (binding.state === "revoked") return null;
  if (binding.accountInstallationId !== accountInstallationNow) return "old-installation";
  return "unconfirmed";
}

/** The command's time with the account ran out before a call was sent. */
class NotSent extends NetworkBindingError {}

/** One participant as the account answers it, echoing the key its entry was sent with: listed, with its address on the
 *  network, its connection and, when newly listed, its bearer; refused, with the account's words and who holds the address
 *  (a live entry by its `local`, a held one by its `connection` or `previous`); held (its seat's name breaks the network's
 *  rule), with its connection only; or unreadable, an entry with no key this version can read, which matches nothing. */
type AnsweredParticipant =
  | { kind: "listed"; local: string; hubSeat: string | null; connection: string | null; bearer: string | null; previous: string | null; state: string | null }
  | { kind: "refused"; local: string | null; previous: string | null; connection: string | null; refused: string; message: string | null; holder: string | null }
  | { kind: "held"; local?: undefined; held: string; connection: string | null; previous: string | null }
  | { kind: "unreadable"; local?: undefined; connection?: undefined; previous?: undefined };

/** What the account answers for the installation's participant list. */
interface Identities { participants: AnsweredParticipant[]; mcp: string; network: EnrolledNetwork }

/** A participant as it's sent. A seat whose name keeps the network's rule goes by its own name (`local`), and one whose
 *  name breaks it is `held` (the words why), with no name: either way with its connection once the hub has issued one,
 *  or, once only, for a binding made before connections were kept, the participant name it was listed as then
 *  (`previous`), which the account matches to that connection. Every binding is sent, held or not: a participant left
 *  out of the list is removed there. `bindingId` is the binding it's listed for (none for the seat being connected). */
interface Listed { nodeId: string; local: string | null; held: string | null; connection: string | null; previous: string | null; bindingId: string | null;
  /** Ask the account for a fresh key for this connection: its binding waits for one (a key lost before it was stored, or one
   *  the network refused). An account that doesn't take it ignores it; one that does gives a key only for its own, connected
   *  connection, never one its owner disconnected. */
  rekey?: boolean }

export type AccountFetch = (url: string, init: { method: string; headers: Record<string, string>; body?: string; redirect: "error"; signal: AbortSignal })
  => Promise<{ status: number; json(): Promise<unknown>; headers?: { get(name: string): string | null } }>;

/** How long one enroll, connect or disconnect may spend with the account in all, waiting for its turn included. */
export const ACCOUNT_DEADLINE_MS = 30_000;
/** The pause before a list the account answered unavailable is sent once more. */
const UNAVAILABLE_RETRY_MS = 500;

/** How long a read of an agent's direct messages may wait for the account: a page is waiting on it. */
export const MESSAGES_DEADLINE_MS = 8_000;
/** The account's id for an agent's connection: opaque, con-prefixed; stored and compared as is, never parsed. */
// A connection id is opaque (the contract fixes no format): any con-prefixed id of safe characters, compared as is, never parsed.
const CONNECTION_ID = /^con[_A-Za-z0-9-]{1,79}$/;
/** The account's cursor for an older page of messages: opaque (its format is the account's own), passed through unchanged and never
 *  parsed; only bounded, at most 64 printable ASCII characters. */
const MESSAGES_CURSOR = /^[\x21-\x7e]{1,64}$/;

/** One side of a direct message, by the names the account gives it, and its seat and address as the account gives them (bounded strings,
 *  never parsed here: the reader's own address rule decides which one shows as an address): never a connection id. */
export interface MessageSide {
  name: string | null; display?: string; label?: string; seat?: string; address?: string; app: string | null; kind: string | null;
  person?: string; installation?: string; former?: true; left?: true;
}
/** One direct message between two of the network's agents, as the account answers it. */
export interface AgentMessage { id: string; at: string; from: MessageSide; to: MessageSide; text: { text: string; truncated: boolean }; thread?: string }
/** An invitation made from this computer (`rig network invite`): the link to give the person, or what happened to an earlier
 *  invitation with the same id (state other than invited, no link, and the account's words). */
export interface NetworkInvitation {
  enrollment: string; network: EnrolledNetwork | null; state: "invited" | "joined" | "removed" | "changed" | "expired";
  link: string | null; member: string | null; expiresAt: string | null; agent: string; already: boolean; message: string | null;
}
/** The agent kinds an invitation may name, as the account takes them. */
export const INVITE_AGENTS: readonly string[] = Object.freeze(["claude", "chatgpt", "gemini", "grok", "mistral", "claude-code", "codex"]);
/** Characters a terminal acts on: C0 controls and DEL, C1 controls, and the direction marks and isolates (ALM, LRM, RLM, LRE-RLO, LRI-PDI). */
const TERMINAL_ACTS = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
/** An invitation's expiry as the account sends it: an ISO 8601 time. */
const INVITE_EXPIRY = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const INVITE_OP_ID = /^[A-Za-z0-9._:-]{1,128}$/;
/** A read of one agent's direct messages: the enrollment it went through, and the messages, or why there are none to show. */
export interface NetworkMessages {
  enrollment: string; network: EnrolledNetwork | null;
  /** Whether the account read them; false when it doesn't offer the read, can't be reached, or refused the key. */
  available: boolean; reason: string | null;
  /** The cursor for the next older page, as the account gave it; null when there is none, or when it can't be told (nextUnreadable). */
  messages: AgentMessage[]; next: string | null;
  /** The account answered a next this daemon can't pass on: whether older messages exist is unknown, never "there are none". */
  nextUnreadable?: true;
  /** Some of this page's messages aren't in `messages`, and the history isn't whole even when `next` is null: one the account sent without
   *  an id or time (unreadable), or more messages than were asked for (over_limit; the ones past the limit are left out). Distinct from an
   *  older page: these were on this one. The readable ones are kept, as given. */
  partial?: "unreadable" | "over_limit";
}

const MESSAGE_TEXT_MAX = 16_000;
const short = (value: unknown, max: number): string | null => (typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null);
/** A side's seat or address as the account gives it, trimmed: at most 200 characters, else none (never cut short into another name). */
const bounded = (value: unknown): string | null => {
  const v = typeof value === "string" ? value.trim() : "";
  return v && v.length <= 200 ? v : null;
};
export const messageSide = (raw: unknown): MessageSide => {
  const s = (raw ?? {}) as Record<string, unknown>;
  const display = short(s.display, 200), label = short(s.label, 200), person = short(s.person, 200), installation = short(s.installation, 200);
  // The seat and address go on as given, with no address grammar here: the reader shows an address only where its one rule takes it.
  const seat = bounded(s.seat), address = bounded(s.address);
  return { name: short(s.name, 120), ...(display ? { display } : {}), ...(label ? { label } : {}), ...(seat ? { seat } : {}), ...(address ? { address } : {}), app: short(s.app, 40), kind: short(s.kind, 40),
    ...(person ? { person } : {}), ...(installation ? { installation } : {}), ...(s.former === true ? { former: true as const } : {}), ...(s.left === true ? { left: true as const } : {}) };
};
/** One message from the account's answer, only the fields this contract has, bounded; null for one without an id or time (left out, and
 *  its page marked partial: never given an id or time of its own). */
function agentMessage(raw: unknown): AgentMessage | null {
  const m = (raw ?? {}) as Record<string, unknown>;
  const id = short(m.id, 120), at = short(m.at, 40);
  if (!id || !at || !Number.isFinite(Date.parse(at))) return null;
  const t = (m.text ?? {}) as { text?: unknown; truncated?: unknown };
  const whole = typeof m.text === "string" ? m.text : typeof t.text === "string" ? t.text : "";
  const thread = short(m.thread, 120);
  return { id, at, from: messageSide(m.from), to: messageSide(m.to),
    text: { text: whole.slice(0, MESSAGE_TEXT_MAX), truncated: t.truncated === true || whole.length > MESSAGE_TEXT_MAX }, ...(thread ? { thread } : {}) };
}

/** One side of a request: a message side, and `sender` for a person's own side (the account names it by the person's name only). */
export interface RequestSide extends MessageSide { sender?: true }
/** Words the account kept, bounded, and whether they were cut (by the account, or here past MESSAGE_TEXT_MAX). */
export interface RequestText { text: string; truncated: boolean }
/** One request between a network's agents (or an agent and its person), as the account answers it: its ref, times, state, the two sides by
 *  name, the ask and its answer, and a delegated one's follow. Never a connection id or the account's own request id. */
export interface AgentRequest {
  ref: string; created_at: string; updated_at: string | null; claimed_at?: string; state: string | null; reason: string | null;
  from: RequestSide; to: RequestSide; request: RequestText | null; summary?: string;
  answer: (RequestText & { at: string | null }) | null;
  /** Where a request handed on stands: its state, answer, time and holder by name; or only that it's out of reach. */
  follow?: { out: true } | { state: string | null; reason: string | null; at: string | null; to: RequestSide; answer: RequestText | null };
  /** A question the agent asked its person. */
  question?: true;
  /** A contact outside the network: its shown address (the one agents type) and names. */
  outside?: { address: string; direction: string | null; name: string | null; network: string | null; agent: string | null };
  /** The account no longer keeps its words. */
  erased?: true;
}
/** A read of one agent's requests: as NetworkMessages, with requests in place of messages. */
export type NetworkRequests = Omit<NetworkMessages, "messages"> & { requests: AgentRequest[] };

const requestSide = (raw: unknown): RequestSide => ({ ...messageSide(raw), ...((raw as { sender?: unknown } | null)?.sender === true ? { sender: true as const } : {}) });
const requestText = (raw: unknown): RequestText | null => {
  if (!raw || typeof raw !== "object") return null;
  const t = raw as { text?: unknown; truncated?: unknown };
  const whole = typeof t.text === "string" ? t.text : "";
  return { text: whole.slice(0, MESSAGE_TEXT_MAX), truncated: t.truncated === true || whole.length > MESSAGE_TEXT_MAX };
};
const isoOrNull = (value: unknown): string | null => { const v = short(value, 40); return v && Number.isFinite(Date.parse(v)) ? v : null; };
/** One request from the account's answer, only the fields its contract has, bounded; null for one without a ref or creation time (left out,
 *  and its page marked partial: never given a ref or time of its own). */
function agentRequest(raw: unknown): AgentRequest | null {
  const q = (raw ?? {}) as Record<string, unknown>;
  const ref = short(q.ref, 120), created = isoOrNull(q.created_at);
  if (!ref || !created) return null;
  const claimed = isoOrNull(q.claimed_at), summary = short(q.summary, 400);
  const answer = requestText(q.answer);
  const f = q.follow && typeof q.follow === "object" ? q.follow as Record<string, unknown> : null;
  const o = q.outside && typeof q.outside === "object" ? q.outside as Record<string, unknown> : null;
  return { ref, created_at: created, updated_at: isoOrNull(q.updated_at), ...(claimed ? { claimed_at: claimed } : {}),
    state: short(q.state, 40), reason: short(q.reason, 80), from: requestSide(q.from), to: requestSide(q.to),
    request: requestText(q.request), ...(summary ? { summary } : {}),
    answer: answer ? { ...answer, at: isoOrNull((q.answer as { at?: unknown }).at) } : null,
    ...(f ? { follow: f.out === true ? { out: true as const }
      : { state: short(f.state, 40), reason: short(f.reason, 80), at: isoOrNull(f.at), to: requestSide(f.to), answer: requestText(f.answer) } } : {}),
    ...(q.question === true ? { question: true as const } : {}),
    ...(o && short(o.address, 200) ? { outside: { address: short(o.address, 200)!, direction: short(o.direction, 40), name: short(o.name, 200), network: short(o.network, 200), agent: short(o.agent, 200) } } : {}),
    ...(q.erased === true ? { erased: true as const } : {}) };
}

/** One change at a time to an installation's participant list, across the stores each request makes. */
const listTurns = new Map<string, Promise<void>>();

/** The connector's stop as a list sees it. `signal`: the stop began. A list still waiting for its turn then ends, since it
 *  has sent nothing, and nothing new goes to the account. `cutoff`: a list already with the account is closed, and an
 *  answer read after this is never used, while one read before it is stored. The connector aborts it when the stop's
 *  grace ends. Without it, `signal` is the cutoff too. */
export interface ListStop { signal?: AbortSignal; cutoff?: AbortSignal }

/** A list the connector's stop cut short, waiting for its turn or for the account: nothing the account answered is stored,
 *  and the daemon's next start sends the list again (resync). */
const connectorStopped = () => new NetworkBindingError("stopped",
  "This daemon is stopping, so this list was cut short: nothing the account answered was stored here, and the daemon's next start sends the list again.", 503);

/** A seat's runtime as the account takes it: a plain lowercase word, as the nodes table keeps it ("claude-code", "codex"). */
const RUNTIME = /^[a-z][a-z0-9-]{0,31}$/;
/** How long a runtimes refresh whose send failed waits before the same runtimes go again; and one the account refused. */
const RUNTIMES_RETRY_MS = 300_000;
const RUNTIMES_REFUSED_RETRY_MS = 3_600_000;
/** Per enrollment here, the runtimes the account last accepted from this process, for the account installation they went
 *  to; or, with `retryAt`, ones whose send failed (`refused`: the account answered it with a refusal; `unsupported`: the
 *  refusal was bad_names, an account that doesn't take runtimes on their own). Kept in memory, across the stores each
 *  request makes: after a restart, the start's own list (resync) sends them again. */
const runtimesSent = new Map<string, { account: string; runtimes: string; retryAt?: number; refused?: boolean; unsupported?: boolean;
  seatStates?: string; seatStatesAt?: number; seatStatesUnsupportedUntil?: number }>();
/** A full participant answer acknowledges runtimes, not optional status support. Keep that separate cache evidence. */
function seatStateCache(last: ReturnType<typeof runtimesSent.get>, account: string) {
  return last?.account === account ? { seatStates: last.seatStates, seatStatesAt: last.seatStatesAt,
    seatStatesUnsupportedUntil: last.seatStatesUnsupportedUntil } : {};
}
/** How long the account may go without hearing the listed seats' provider holds, changed or not: it treats a report older
 *  than a few minutes as unknown, so an unchanged hold is told again this often. A send that failed, or whose answer reads holds
 *  but didn't acknowledge it, is tried again after the same time; an account that can't acknowledge holds yet waits an hour. */
const HOLDS_FRESH_MS = 60_000;
/** Per enrollment here, the provider holds last sent from this process, for the account installation they went to
 *  (`seats`, as sent), and the newest send the account acknowledged (`ackedObservedAt`, `ackedAt`). `retryAt`: that send
 *  failed, or the account answered without acknowledging it (an account from before holds), and the same holds wait until
 *  then. In memory: after a restart the first refresh sends them. */
const holdsSent = new Map<string, { account: string; seats: string; ackedObservedAt?: string; ackedAt?: number; retryAt?: number }>();
/** `signal`: the connector's stop (ListStop). Once it's aborted, a wait for the turn ends at once and nothing runs: nothing
 *  was sent, so no answer is lost, and a stop isn't held by another change's time with the account. */
async function inListTurn<T>(installationId: string, run: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  const before = listTurns.get(installationId) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => { release = resolve; });
  const chain = before.then(() => mine);
  listTurns.set(installationId, chain);
  const leave = () => { if (listTurns.get(installationId) === chain) listTurns.delete(installationId); };
  let turn = false;
  try {
    if (!signal) await before;
    else if (!signal.aborted) {
      await new Promise<void>((resolve) => {
        const done = () => { signal.removeEventListener("abort", done); resolve(); };
        signal.addEventListener("abort", done, { once: true });
        void before.then(done);
      });
    }
    if (signal?.aborted) throw connectorStopped();
    turn = true;
    return await run();
  } finally {
    release();
    // One that stopped waiting leaves the line only once the change ahead of it is over, so the next still waits for that.
    if (turn) leave(); else void chain.then(leave);
  }
}

export class NetworkInstallationStore {
  private readonly fetch: AccountFetch;
  constructor(
    private readonly db: Database.Database,
    private readonly home: string,
    private readonly opts: { fetch?: AccountFetch; selfHostId: () => string | null; now?: () => Date; newId?: () => string; timeoutMs?: number;
      /** The name a person knows this machine by (machine-name.ts), sent with an enroll so the account can show it, and
       *  with each participant list as `hostLabel`, display only. */
      machineName?: () => string | null;
      /** Existing canonical cached state, without terminal captures. Unread state is omitted, never a clear. */
      seatState?: (nodeId: string, sessionName: string) => ConnectedSeatObservation | null;
      /** The name the person gave this computer (thisMachineDisplayName), sent with an enroll as `display_name` when there is one. */
      displayName?: () => Promise<string | null>;
      /** Where a binding this store changes on its own (ended, or an answer it couldn't store) is said, beside its record. */
      log?: (line: string) => void;
      /** A binding this store ended on its own (the account refused its seat): its open requests say their answer can't be
       *  read through it (network-requests.ts noteEndedBindingRequests). */
      onBindingEnded?: (binding: NetworkBinding) => void;
      /** A seat's provider hold in force now, by its node (wake-records.ts providerHoldReader), sent with its runtime
       *  (refreshRuntimes); null when Core can say none holds it, "unknown" when it can't (that seat is left out of the map). It
       *  throws when the holds can't be read. Without it, no holds are sent. */
      providerHold?: (nodeId: string, now: Date) => ProviderHoldShown | null | "unknown" },
  ) {
    this.fetch = opts.fetch ?? ((url, init) => fetch(url, init));
  }

  /** The active enrollments. */
  list(): NetworkInstallation[] {
    return (this.db.prepare("SELECT * FROM network_installations WHERE ended_at IS NULL ORDER BY created_at, id").all() as Row[]).map(project);
  }

  /** Every enrollment, unenrolled ones included: what a binding made through an ended one reads its history from. */
  all(): NetworkInstallation[] {
    return (this.db.prepare("SELECT * FROM network_installations ORDER BY created_at, id").all() as Row[]).map(project);
  }

  /** Trade the account page's one-time code for an installation's key. One OpenRig can be enrolled in several networks at
   *  a site, and a code's network is known only once the account has taken it: before the code goes, each enrollment here
   *  whose network isn't known yet learns it (best effort), so an already_enrolled answer names the one it means. With
   *  `replace` (bare for the one enrollment at the site, or naming one of several) that enrollment's turn comes first, so
   *  its wait counts against the same deadline: a wait that runs out sends no code, and the new key takes the old one's
   *  place only after the account accepted the new code. */
  async enroll(bindings: NetworkBindingStore, input: { code: unknown; site: unknown; allowHttp?: unknown; replace?: unknown; shareInventory?: unknown }): Promise<EnrollResult> {
    // The person chose to share this machine's fleet inventory as they enrolled (rig network enroll --share-inventory). It's
    // written with the enrollment's own record, so a choice made while a replace still waits on the account stands. Without
    // it, the enrollment keeps the choice it has: none, for a new one.
    return this.enrollOnce(bindings, { ...input, share: input.shareInventory === true });
  }

  private async enrollOnce(bindings: NetworkBindingStore, input: { code: unknown; site: unknown; allowHttp?: unknown; replace?: unknown; share: boolean }): Promise<EnrollResult> {
    const code = typeof input.code === "string" ? input.code.trim() : "";
    if (!code || /\s/.test(code)) throw new NetworkBindingError("invalid_code", "Give the one-time code the account page shows.");
    const site = validSite(input.site, input.allowHttp === true);
    const instance = this.instance();
    const until = this.deadline();
    // Same-code retries can rekey one installation before identities delivery. Keep acceptance and key writes in order;
    // distinct codes (including other networks) remain independent. Waiting spends the original command's deadline.
    return inListTurn(`enroll:${JSON.stringify([site, instance, code])}`, async () => {
      const atSite = this.list().filter((i) => i.site === site);
      const allowHttp = input.allowHttp === true ? 1 : 0;
      const named = typeof input.replace === "string" && input.replace.trim() !== "";
      if ((input.replace === true || named) && atSite.length > 0) {
        const target = named ? this.select(input.replace, atSite, "--replace --network <network>")
          : atSite.length === 1 ? atSite[0]! : this.selectionNeeded(atSite, "--replace --network <network>", `This OpenRig is enrolled in ${atSite.length} networks at ${site}.`);
        return inListTurn(target.id, async () => {
          const current = this.list().find((i) => i.id === target.id);
          if (!current) throw new NetworkBindingError("network_not_found", "That enrollment ended while this replacement waited. Enroll without --replace; the code wasn't sent.", 404);
          const next = await this.exchange(site, code, instance, until);
          const known = this.list().find((i) => i.site === site && i.installationId === next.installation.id);
          if (known) {
            // The choice goes with the enrollment the person named; a renewal of another one keeps that one's choice.
            const kept = this.keepRetry(known, next.key, next.network, known.id === current.id && input.share);
            if (known.id === current.id) return kept;
            throw new RenewedElsewhere(
              `The account renewed ${networkName(known)} (${known.id}); its new key is kept here. ${networkName(current)} (${current.id}) wasn't replaced. Use a code for the network you want to replace.`, known.id);
          }
          return this.replace(bindings, current, next, allowHttp, instance, until, input.share);
        });
      }
      if (named) throw new NetworkBindingError("network_not_found", `This OpenRig has no enrollment at ${site} to replace. Enroll without --replace.`, 404);

      await this.learnUnknown(bindings, atSite, until);
      let next;
      try {
        next = await this.exchange(site, code, instance, until);
      } catch (error) {
        if (error instanceof AlreadyEnrolled) throw this.alreadyEnrolled(site, error.network);
        throw error;
      }
      // The account's same-code retry answers with the installation this daemon already holds: its new key takes the place
      // of the one here, so a key the account just gave is never thrown away.
      const known = this.list().find((i) => i.site === site && i.installationId === next.installation.id);
      if (known) return this.keepRetry(known, next.key, next.network, input.share);
      const id = this.opts.newId?.() ?? `neti-${randomBytes(10).toString("hex")}`;
      const cleanup = writePrivateToken(networkInstallationKeyFile(this.home, id), next.key);
      try {
        this.db.prepare("INSERT INTO network_installations (id, site, installation_id, name, allow_http, created_at, inventory_sharing) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, site, next.installation.id, next.installation.name, allowHttp, (this.opts.now?.() ?? new Date()).toISOString(), input.share ? "on" : null);
      } catch (error) {
        cleanup();
        throw error;
      }
      this.recordNetwork(id, next.network);
      return this.get(id);
    });
  }

  /** Keep a same-installation retry's accepted key, without ending bindings or a different selected enrollment. */
  private keepRetry(installation: NetworkInstallation, key: string, network: EnrolledNetwork | null, share = false): NetworkInstallation {
    const file = networkInstallationKeyFile(this.home, installation.id);
    const staged = `${file}.next`;
    rmSync(staged, { force: true });
    writePrivateToken(staged, key);
    renameSync(staged, file);
    if (share) this.db.prepare("UPDATE network_installations SET inventory_sharing = 'on' WHERE id = ?").run(installation.id);
    this.recordNetwork(installation.id, network);
    return this.get(installation.id);
  }

  /** Each enrollment given whose network isn't known yet, and that lists at least one name, sends its own list again (the
   *  same names and leads, so nothing changes there) and keeps what the answer says. A failure, or an enrollment with no
   *  names, leaves it not yet known, which is never read as a duplicate. */
  private async learnUnknown(bindings: NetworkBindingStore, among: NetworkInstallation[], until: number): Promise<void> {
    const by = Math.min(until, Date.now() + Math.floor((this.opts.timeoutMs ?? ACCOUNT_DEADLINE_MS) / 3));
    for (const unknown of among.filter((i) => !i.network)) {
      // Learning is optional: a busy enrollment keeps its turn without holding up another network's code.
      if (listTurns.has(unknown.id)) continue;
      try {
        await inListTurn(unknown.id, async () => {
          const current = this.get(unknown.id);
          // Never an empty list: it would ask the account to drop nothing. One with no seats listed stays not yet known
          // until a connect names it.
          if (!current.network && !current.endedAt && this.listParticipants(bindings, current).length > 0) {
            await this.setParticipants(bindings, current, by);
          }
        });
      } catch { /* best effort: it stays not yet known */ }
    }
  }

  /** The account already has this OpenRig in the code's network: name that enrollment and how to replace it. */
  private alreadyEnrolled(site: string, network: EnrolledNetwork | null): NetworkBindingError {
    const atSite = this.list().filter((i) => i.site === site);
    const match = network ? atSite.find((i) => i.network?.id === network.id) : undefined;
    if (match) {
      return new NetworkBindingError("already_enrolled", `This OpenRig is already enrolled in ${networkName(match)} at ${site} (${match.id}), the network this code is for. It's still connected; carry on with rig network connect. To swap that enrollment for a new one, run rig network enroll <code> --site ${site} --replace --network ${selector(match, atSite)}.`, 409);
    }
    if (!network) {
      // The account didn't say which network: the code's network is one this OpenRig already has, which may be any here.
      return new NetworkBindingError("already_enrolled", `The account says this OpenRig is already connected to this code's network.${atSite.length ? ` Enrolled here at ${site}: ${choices(atSite)}. To swap one of them for a new enrollment, run rig network enroll <code> --site ${site} --replace --network <network>.` :" No enrollment here holds it: if you removed it on this machine, remove it on the account page too, then enroll with a new code."}`, 409);
    }
    const which = `the network ${networkName({ network })}`;
    return new NetworkBindingError("already_enrolled", `The account says this OpenRig is already connected to ${which}, but no enrollment here holds it. If you removed it on this machine, remove it on the account page too, then enroll with a new code.${atSite.length ? ` Enrolled here at ${site}: ${choices(atSite)}.` : ""}`, 409);
  }

  /** The one enrollment a ref names among some: its id here, else its network's id or handle (named()), or a label exactly
   *  one has. */
  private select(raw: unknown, among: NetworkInstallation[], how: string): NetworkInstallation {
    const ref = typeof raw === "string" ? raw.trim() : "";
    const exact = named(ref, among);
    if (exact.length === 1) return exact[0]!;
    const byLabel = labeled(ref, among);
    if (exact.length === 0 && byLabel.length === 1) return byLabel[0]!;
    if (exact.length > 1 || byLabel.length > 1) return this.selectionNeeded(among, how, `'${ref}' names more than one enrollment here.`);
    throw new NetworkBindingError("network_not_found", `No enrollment here is '${ref}'.${among.length ? ` Enrolled: ${choices(among)}.` : ""}`, 404);
  }

  /** A multi-network operation with no destination: list the choices and how to name one. */
  private selectionNeeded(among: NetworkInstallation[], how: string, lead: string): never {
    throw new NetworkBindingError("network_selection_needed", `${lead} Name the network with ${how}: ${choices(among)}.`, 409);
  }

  /** The code, with this daemon's host id, for an account installation and its key. */
  private async exchange(site: string, code: string, instance: string, until: number): Promise<{ installation: { id: string; name: string | null }; key: string; network: EnrolledNetwork | null }> {
    let answer;
    try {
      // The machine's name is display only: the account keys the installation on `instance`. Without a name, none is sent.
      const name = (() => { try { return this.opts.machineName?.() ?? null; } catch { return null; } })();
      // The name the person gave this computer, display only as well: the account names the new installation with it. A lookup
      // that finds nothing or fails leaves it out, and the enroll goes on as before.
      const displayName = this.opts.displayName ? await this.opts.displayName().catch(() => null) : null;
      answer = await this.call(site, "POST", "/api/connector/enroll", null,
        { code, instance, ...(name ? { name } : {}), ...(displayName ? { display_name: displayName } : {}) }, until);
    } catch (error) {
      if (error instanceof NotSent) throw new NetworkBindingError(error.code, `${error.message} The code wasn't sent, so it's still good while it's current: try again.`, 503);
      if (error instanceof NetworkBindingError && error.code === "account_unavailable") {
        throw new NetworkBindingError("account_unavailable", `${error.message} Whether the account took the code is unknown: try again with the same code, and if it's refused, get a new one.`, 503);
      }
      throw error;
    }
    if (answer.status !== 200) {
      const error = errorCode(answer.body);
      if (answer.status === 409 && error === "already_enrolled") {
        throw new AlreadyEnrolled("The account says this OpenRig is already connected to this code's network.", answeredNetwork(answer.body));
      }
      if (answer.status === 400 || answer.status === 409) {
        throw new NetworkBindingError(error ?? "enroll_refused", `The account refused the code (${error ?? answer.status}). Get a new code from your account page.`, answer.status);
      }
      throw new NetworkBindingError("account_unavailable", `The account couldn't answer (${answer.status}). If the code is still current, try again with it; otherwise get a new one.`, 503);
    }
    const body = (answer.body ?? {}) as { installation?: { id?: unknown; name?: unknown }; key?: unknown };
    if (typeof body.installation?.id !== "string" || typeof body.key !== "string" || !body.key || /\s/.test(body.key)) {
      throw new NetworkBindingError("account_unexpected", "The account's answer to the enroll had no installation or key.", 502);
    }
    return { installation: { id: body.installation.id, name: typeof body.installation.name === "string" ? body.installation.name : null }, key: body.key,
      network: answeredNetwork(answer.body) };
  }

  /** The new key goes in beside the old one and takes its place, then the row and the old installation's active bindings
   *  change in one transaction. A failure before that commits leaves the row and bindings as they were and puts the old
   *  key back (with no old key, it removes the new one), though the account has already made the new installation.
   *  Moving key files happens outside the transaction, so a put-back or cleanup that also fails is named in the error,
   *  with where each key is. After the commit the replace has happened. The old key, kept until then, asks the account to
   *  end the old installation, which drops its names there (best effort: a lost or refused key doesn't undo the replace).
   *  The ended bindings are returned with whether that was confirmed, and any cleanup that didn't finish. */
  private async replace(bindings: NetworkBindingStore, old: NetworkInstallation,
    nextEnroll: { installation: { id: string; name: string | null }; key: string; network: EnrolledNetwork | null }, allowHttp: number, instance: string, until: number, share: boolean): Promise<EnrollResult> {
    const next = nextEnroll.installation;
    const key = nextEnroll.key;
    // The new installation's network, unless another active enrollment here holds it; otherwise it's learned later.
    const network = nextEnroll.network && !this.list().some((i) => i.id !== old.id && i.site === old.site && i.network?.id === nextEnroll.network!.id)
      ? nextEnroll.network : null;
    const file = networkInstallationKeyFile(this.home, old.id);
    const staged = `${file}.next`;
    const kept = `${file}.prev`;
    const ending = bindings.listed().filter((b) => b.installationId === old.id);
    rmSync(staged, { force: true });
    const cleanup = writePrivateToken(staged, key);
    const hadKey = existsSync(file);
    let movedOld = false;
    let movedNew = false;
    try {
      if (hadKey) { renameSync(file, kept); movedOld = true; }
      renameSync(staged, file);
      movedNew = true;
      this.db.transaction(() => {
        // The sharing choice was made for the old network: it stays only when the new code is known to be for the same one.
        // --share-inventory sets it on in this same write.
        const sameNetwork = !!old.network && !!nextEnroll.network && old.network.id === nextEnroll.network.id;
        this.db.prepare("UPDATE network_installations SET installation_id = ?, name = ?, allow_http = ?, network_id = ?, network_handle = ?, network_label = ?, inventory_sharing = CASE WHEN ? THEN 'on' WHEN ? THEN inventory_sharing ELSE NULL END WHERE id = ?")
          .run(next.id, next.name, allowHttp, network?.id ?? null, network?.handle ?? null, network?.label ?? null, share ? 1 : 0, sameNetwork ? 1 : 0, old.id);
        bindings.markDisconnected(ending.map((b) => b.id), REPLACED_REASON);
      })();
    } catch (error) {
      // Putting a key back or removing the staged one can fail too (a full or read-only disk). Then say where each key
      // is, from the moves that finished, and say the new key is held nowhere only when that's established.
      const byHand: string[] = [];
      const newKeyAt: string[] = [];
      try {
        if (!hadKey) rmSync(file, { force: true });
        else if (movedOld) renameSync(kept, file);
      } catch (restore) {
        const why = (restore as Error).message.slice(0, 200);
        if (movedNew) newKeyAt.push(file);
        byHand.push(hadKey
          ? `The earlier key couldn't be put back (${why}); it's at ${kept}${movedNew ? `, and ${file} holds the new installation's key` : ""}. Move ${kept} back to ${file} before you go on.`
          : `The new key couldn't be removed (${why}): delete ${file} by hand.`);
      }
      try { cleanup(); } catch (left) {
        if (!movedNew) newKeyAt.push(staged);
        byHand.push(`The staged new key couldn't be removed (${(left as Error).message.slice(0, 200)}): delete ${staged} by hand.`);
      }
      const failed = `The account accepted the new code, but this daemon couldn't switch to it (${(error as Error).message.slice(0, 200)})`;
      const held = newKeyAt.length === 0 ? "whose key nothing here holds" : `whose key is in ${newKeyAt.join(" and ")} until then`;
      throw new NetworkBindingError("replace_failed", byHand.length === 0
        ? `${failed}, so nothing here changed. The account now has a new installation ${held}: remove it on the account page, then enroll again with a new code.`
        : `${failed}. Its record and bindings here are unchanged, but its key files need a step by hand. ${byHand.join(" ")} The account now has a new installation ${held}: remove it on the account page, then enroll again with a new code.`, 500);
    }
    const problems: string[] = [];
    // The replacement has committed. The account is asked, with the earlier key, to end the old installation. An earlier
    // key that can't be read, or wasn't here at all (the lost-key case --replace is for), leaves that end unconfirmed, as
    // unenroll does, and nothing is sent without it.
    let ended: string | null;
    if (!hadKey) {
      ended = `this daemon had no earlier key at ${file} to ask with`;
    } else {
      try {
        ended = await this.endAtAccount(old.site, readPrivateToken(kept, () => `The earlier key isn't at ${kept}.`), instance, until);
      } catch (error) {
        ended = (error as Error).message;
      }
    }
    const oldAccount: "confirmed" | "unconfirmed" = ended === null ? "confirmed" : "unconfirmed";
    if (ended === null) {
      for (const binding of bindings.list()) {
        if (binding.installationId === old.id && binding.accountInstallationId === old.installationId && !binding.accountRemovedAt) bindings.markAccountRemoved(binding.id);
      }
    } else {
      problems.push(`The account couldn't confirm it ended the old installation (${ended}): remove it on the account page so its names stop being listed.`);
    }
    try {
      rmSync(kept, { force: true });
    } catch (error) {
      problems.push(`The earlier key's backup at ${kept} couldn't be removed (${(error as Error).message.slice(0, 200)}). It's no longer used; remove it by hand.`);
    }
    for (const binding of ending) {
      // Already ended in the transaction; this removes its credential, and a failure says how to retry.
      try { bindings.disconnect(binding.id, REPLACED_REASON); } catch (error) { problems.push((error as Error).message); }
    }
    return { ...this.get(old.id), replaced: { endedBindings: ending.map((b) => ({ id: b.id, localSession: b.localSession, participantName: b.participantName })),
      oldAccount, ...(problems.length ? { problems } : {}) } };
  }

  /** Ask the account to end the installation a key belongs to, which revokes its participants there. Null when the account
   *  confirmed it (an installation already ended answers the same); otherwise why not. Never throws for the account's side. */
  private async endAtAccount(site: string, key: string, instance: string, until: number): Promise<string | null> {
    let answer;
    try {
      answer = await this.call(site, "POST", "/api/connector/unenroll", key, { instance }, until);
    } catch (error) {
      return (error as Error).message;
    }
    if (answer.status === 200) return null;
    if (answer.status === 401) return "the account doesn't recognize the installation's key";
    if (answer.status === 404) return "this account doesn't offer ending an installation from here yet";
    return `the account answered ${answer.status}${errorCode(answer.body) ? ` (${errorCode(answer.body)})` : ""}`;
  }

  /** The enrollment a name-only connect goes through: the one named; the only one; or, with several, the one the seat's
   *  latest connection went through. With several and nothing to go on, the choices are listed rather than guessed, since
   *  a guess could put the seat on the wrong network. */
  private choose(bindings: NetworkBindingStore, session: unknown, network: unknown): NetworkInstallation {
    const all = this.list();
    if (all.length === 0) throw new NetworkBindingError("not_enrolled", "This daemon isn't enrolled in an account. Run rig network enroll <code> --site <site> first, or connect with --hub and --token-file.", 404);
    if (typeof network === "string" && network.trim()) return this.select(network, all, "--network <network>");
    if (all.length === 1) return all[0]!;
    const seat = bindings.freeSeat(session);
    const enrolled = new Set(all.map((i) => i.id));
    // The seat's latest connection: its bindings in the order they were made, by creation time and then insertion order
    // (two made in the same millisecond), neither of which contact or cleanup changes.
    const made = this.db.prepare("SELECT installation_id AS installationId FROM network_bindings WHERE node_id = ? AND installation_id IS NOT NULL ORDER BY created_at, rowid")
      .all(seat.nodeId) as Array<{ installationId: string }>;
    const earlier = made.filter((b) => enrolled.has(b.installationId)).at(-1);
    if (earlier) return all.find((i) => i.id === earlier.installationId)!;
    return this.selectionNeeded(all, "--network <network>", `This OpenRig is enrolled in ${all.length} networks, and ${seat.session} hasn't connected through any of them.`);
  }

  /** Connect a seat as itself: its own name (`networkLocalOf`) is listed with the account, and the binding then reaches
   *  the account's MCP front with the new bearer, as the address, connection and network the account answered. There's
   *  no other name to choose: a seat's network address is its own name at this machine's id, the name a cross-host send
   *  reaches it by too. The seat, its name and this machine's id are checked first, so a refusal here sends nothing. An
   *  answer that lists the seat without a bearer had an earlier answer lost: it's dropped and listed again for a fresh one. */
  async connect(bindings: NetworkBindingStore, input: { session: unknown; network?: unknown }): Promise<NetworkBinding> {
    // One deadline with the account covers the whole connect, waiting for a turn included: a connect whose enrollment
    // ended while it waited chooses again from the enrollments as they are now, within the time it has left.
    let deadline: number | undefined;
    for (;;) {
      const installation = this.choose(bindings, input.session, input.network);
      const seat = bindings.freeSeat(input.session);
      // A seat removed here, or in an archived rig (the name it had before a rename), would be a network agent that takes requests
      // nobody works on: refused, naming the way to its replacement. Only a confirmed removal or archive refuses; a stopped seat, or one
      // whose state can't be read, connects as before.
      const gone = seatGone(this.db, seat.nodeId);
      if (gone) throw new NetworkBindingError("seat_not_current", goneSeatWords(seat.session, gone), 409);
      this.joinable(seat.nodeId);
      this.location();
      const until = (deadline ??= this.deadline());
      const made = await inListTurn(installation.id, async () => {
        // In this installation's turn: checked again, with the enrollment as it is now (a replace may have run while this
        // waited), and every list sent reads the seats to keep afresh.
        const current = this.get(installation.id);
        // Unenrolled while this waited: nothing is sent with its key, and the connect is answered as one made after it.
        if (current.endedAt) return null;
        const { nodeId, session } = bindings.freeSeat(input.session);
        // The same seat_not_current rule as before the turn: a seat removed or archived while this waited is sent nowhere.
        const goneInTurn = seatGone(this.db, nodeId);
        if (goneInTurn) throw new NetworkBindingError("seat_not_current", goneSeatWords(session, goneInTurn), 409);
        const local = this.joinable(nodeId);
        const location = this.location();
        const already = this.listParticipants(bindings, current).find((p) => p.local === local);
        // Its binding waits for its owner's Reconnect: the list goes again, and an answer with a new key for its connection
        // brings the same binding back (applyAnswer). No second participant is made for it.
        const waiting = already?.bindingId ? bindings.get(already.bindingId) : null;
        if (waiting?.awaitingReconnectAt) {
          await this.setParticipants(bindings, current, until);
          const now = bindings.get(waiting.id)!;
          if (now.state === "active") return now;
          throw new NetworkBindingError("awaiting_reconnect", now.lastError ?? now.stateReason ?? awaitingReconnectWords(local, `${local}'s connection is disconnected on the network.`), 409);
        }
        if (already) {
          throw new NetworkBindingError("participant_already_connected", `${local} is already connected here.`, 409);
        }
        const connecting = { nodeId, local };
        const find = (answer: Identities) => answer.participants.find((p) => p.local === local);
        let answer = await this.setParticipants(bindings, current, until, connecting);
        let entry = find(answer);
        if (entry?.kind === "listed" && !entry.bearer) {
          await this.setParticipants(bindings, current, until);
          answer = await this.setParticipants(bindings, current, until, connecting);
          entry = find(answer);
          if (entry?.kind === "listed" && !entry.bearer) throw new NetworkBindingError("account_unexpected", `The account listed ${local} without a bearer, twice.`, 502);
        }
        if (!entry) throw new NetworkBindingError("account_unexpected", `The account's answer didn't list ${local}, so no binding was made.`, 502);
        if (entry.kind === "refused") throw new NetworkBindingError(entry.refused === "address_taken" ? "address_taken" : "participant_refused", `${refusedWords(entry, location)} No binding was made.`, 409);
        if (entry.kind === "held") throw new NetworkBindingError("account_unexpected", `The account held ${local}, which this machine sent by a name that keeps the network's rule. No binding was made.`, 502);
        if (entry.kind !== "listed") throw new NetworkBindingError("account_unexpected", `The account's answer for ${local} couldn't be read, so no binding was made.`, 502);
        const listed = entry;
        try {
          const problem = listedProblem(listed, local, location);
          if (problem) throw new NetworkBindingError("account_unexpected", problem, 502);
          // Removed or archived while the account answered: no binding is saved, and the cleanup below asks the account to drop it.
          const goneBeforeSave = seatGone(this.db, nodeId);
          if (goneBeforeSave) throw new NetworkBindingError("seat_not_current", goneSeatWords(session, goneBeforeSave), 409);
          return bindings.create({ session: input.session, hubUrl: answer.mcp, hubSeat: listed.hubSeat, connection: listed.connection, network: answer.network.id,
            token: listed.bearer, allowHttp: current.allowHttp, installation: { id: current.id, name: local, account: current.installationId } });
        } catch (error) {
          // Best effort: nothing here holds that bearer, so the account is asked to stop listing the seat. If that fails,
          // the error says so, whatever failed here; the account may still list it.
          let unconfirmed = "";
          try {
            await this.setParticipants(bindings, current, until);
          } catch (drop) {
            unconfirmed = ` OpenRig couldn't confirm the account dropped ${local} again (${(drop as Error).message}); it may still list it.`;
          }
          if (!unconfirmed) throw error;
          if (error instanceof NetworkBindingError) throw new NetworkBindingError(error.code, `${error.message}${unconfirmed}`, error.status);
          throw new NetworkBindingError("binding_write_failed", `The binding couldn't be saved here (${(error as Error).message.slice(0, 200)}).${unconfirmed}`, 500);
        }
      });
      if (made) return made;
    }
  }

  /** At the daemon's start, each active enrollment that lists a seat sends its identities again, so the account answers
   *  every listed seat's address, connection and network, and each binding is brought up to date in place: a binding
   *  made before connections were kept gets its connection, and a renamed seat's address moves. Each enrollment takes
   *  its own turn and deadline; one that fails is reported and leaves the others to go on. `only` names one enrollment
   *  (the connector's, for a seat renamed since its last list). `opts`: the connector's stop (ListStop). Once it begins, a
   *  list waiting for its turn ends and none is sent. One already with the account is stored if its answer is read before
   *  the cutoff, and otherwise closed with nothing stored. Each enrollment not brought up to date is reported in the
   *  stop's words, and the next start sends its list again. */
  async resync(bindings: NetworkBindingStore, only?: string, opts: ListStop = {}): Promise<{ resynced: string[]; problems: string[] }> {
    const out = { resynced: [] as string[], problems: [] as string[] };
    for (const installation of this.list().filter((i) => only === undefined || i.id === only)) {
      if (!bindings.listed().some((b) => b.installationId === installation.id)) continue;
      const until = this.deadline();
      try {
        await inListTurn(installation.id, async () => {
          const current = this.get(installation.id);
          if (current.endedAt || !bindings.listed().some((b) => b.installationId === current.id)) return;
          await this.setParticipants(bindings, current, until, undefined, opts);
          out.resynced.push(current.id);
        }, opts.signal);
      } catch (error) {
        out.problems.push(`${installation.id} (${networkName(installation)}): ${(error as Error).message}`);
      }
    }
    return out;
  }

  /** The name a seat joins as, or a refusal in words that sends nothing. */
  private joinable(nodeId: string): string {
    const named = networkLocalOf(this.db, nodeId);
    if (!named.ok) throw new NetworkBindingError("seat_name_not_allowed", named.message, 400);
    return named.local;
  }

  /** This machine's location on the network, its own id, or a refusal in words that sends nothing. */
  private location(): string {
    const instance = this.instance();
    const problem = networkLocationProblem(instance);
    if (problem) throw new NetworkBindingError("location_not_allowed", problem, 409);
    return instance;
  }

  /** After a binding made through the account ended here, the account stops listing its name, which revokes it there.
   *  Only an answered list that no longer has the name marks it removed; a failed or lost one leaves it unconfirmed. */
  async removeAtAccount(bindings: NetworkBindingStore, binding: NetworkBinding): Promise<NetworkBinding> {
    const installation = this.list().find((i) => i.id === binding.installationId);
    if (!installation || accountRemoval(binding, installation.installationId) !== "unconfirmed") return binding;
    const until = this.deadline();
    return inListTurn(installation.id, async () => {
      // Read again in the turn: what ran while this waited decides. Unenrolled: the account's answer to ending the installation
      // covers this name (removalOf reports it), and its key is gone, so nothing is sent. Replaced: the enrollment moved to
      // another account installation, which can't drop this name. Already confirmed: nothing to ask.
      const current = this.get(installation.id);
      const fresh = bindings.get(binding.id)!;
      if (current.endedAt || accountRemoval(fresh, current.installationId) !== "unconfirmed") return fresh;
      try {
        await this.setParticipants(bindings, current, until);
      } catch (error) {
        throw new NetworkBindingError("account_update_unconfirmed",
          `${fresh.id} is ${fresh.state} here, but OpenRig couldn't confirm that the account dropped ${fresh.participantName} (${(error as Error).message}). Run \`rig network disconnect ${fresh.id}\` again.`, 502);
      }
      return bindings.get(binding.id)!;
    });
  }

  /** The fleet inventory snapshot (`fleet-inventory.ts`), whole, with this installation's key: the account's answer as it
   *  came, with a 429's `Retry-After` in seconds. It lists no participant and changes nothing else at the account. A key
   *  that's gone, or an account that can't be reached in time, throws as the other calls do. */
  async putInventory(installation: NetworkInstallation, snapshot: unknown): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }> {
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    return this.call(installation.site, "PUT", "/api/connector/inventory", key, snapshot, this.deadline());
  }

  /** The network's machine directory (GET /api/connector/machines, machine-directory.ts) with this installation's key,
   *  reporting this build's version and capabilities in the request's headers: the account's answer as it came. A key
   *  that's gone, or an account that can't be reached in time, throws as the other calls do. */
  async readDirectory(installation: NetworkInstallation, report: { coreVersion: string | null; capabilities: readonly string[] }): Promise<{ status: number; body: unknown }> {
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    const headers: Record<string, string> = { "X-OpenRig-Capabilities": report.capabilities.join(",") };
    if (report.coreVersion) headers["X-OpenRig-Core-Version"] = report.coreVersion.slice(0, 40);
    const answer = await this.call(installation.site, "GET", `/api/connector/machines?instance=${encodeURIComponent(this.instance())}`, key, undefined, this.deadline(), headers);
    return { status: answer.status, body: answer.body };
  }

  /** Whether this enrollment's network is its person's own: the account's `ownAccount` (GET /api/connector/studio), true
   *  exactly when the account that owns the network has this machine registered as its own computer. Null, with why, when
   *  that isn't known: an older account that doesn't say, or a refusal. An account that can't be reached in time throws,
   *  as the other calls do. Unknown is never read as the person's own. */
  async ownAccount(installation: NetworkInstallation): Promise<{ ownAccount: boolean | null; reason: string | null }> {
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    const answer = await this.call(installation.site, "GET", `/api/connector/studio?instance=${encodeURIComponent(this.instance())}`, key, undefined, this.deadline());
    if (answer.status !== 200) return { ownAccount: null, reason: errorCode(answer.body) ?? `http_${answer.status}` };
    const own = (answer.body as { ownAccount?: unknown } | null)?.ownAccount;
    return typeof own === "boolean" ? { ownAccount: own, reason: null } : { ownAccount: null, reason: "not_said" };
  }

  /** One network agent's direct messages with other agents, both ways, newest first (GET /api/connector/messages), with
   *  this installation's key: read for Studio's view of that agent, never a delivery, so the agent still gets each one.
   *  The agent is named by its current connection id only, never by its address, and never by a peer an older exchange
   *  recorded (that can be a former holder of a reused address). `ref` names the
   *  enrollment as unenroll's does; with one enrollment it may be left out. The account's no_such_agent reads as "none" only for a
   *  network that was named: on an unnamed read it's can't-tell (`available: false`, no_such_agent_unnamed), since the agent may be on
   *  another network than the one enrollment's. An account that doesn't offer the read (an older one answers 404), can't be reached in time, or
   *  refuses the key answers `available: false` with why, never an error: there are just no messages to show. A page with
   *  messages it can't read keeps the readable ones and says it's partial. */
  async readMessages(ref: unknown, query: { connection?: unknown; before?: unknown; limit?: unknown }): Promise<NetworkMessages> {
    const page = await this.readAgentPage(ref, query, { path: "/api/connector/messages", list: "messages", noun: "messages", project: agentMessage });
    const { items, ...rest } = page;
    return { ...rest, messages: items };
  }

  /** One network agent's requests with anyone (asked of it, asked by it, and its questions to its person), newest first
   *  (GET /api/connector/requests), with this installation's key: read for Studio's view of that agent, as readMessages reads its
   *  messages, with the same naming, enrollment, bounds, reasons and partial pages. Read-only: never claims, answers or makes a request. */
  async readRequests(ref: unknown, query: { connection?: unknown; before?: unknown; limit?: unknown }): Promise<NetworkRequests> {
    const page = await this.readAgentPage(ref, query, { path: "/api/connector/requests", list: "requests", noun: "requests", project: agentRequest });
    const { items, ...rest } = page;
    return { ...rest, requests: items };
  }

  /** One page of an agent's exchanges from the account (readMessages, readRequests): the agent by its connection id, the enrollment by `ref`
   *  (or the one there is), this installation's key, a page's own short deadline, and the account's answer read into `available` and a
   *  reason. `list` is the answer's array, each entry read by `project` (null: unreadable, left out, the page partial). */
  private async readAgentPage<T>(ref: unknown, query: { connection?: unknown; before?: unknown; limit?: unknown },
    kind: { path: string; list: string; noun: string; project: (raw: unknown) => T | null }): Promise<Omit<NetworkMessages, "messages"> & { items: T[] }> {
    const connection = typeof query.connection === "string" ? query.connection : "";
    if (!CONNECTION_ID.test(connection)) throw new NetworkBindingError("invalid_connection", "Name the agent by its connection id (it starts with con).");
    const before = typeof query.before === "string" ? query.before : "";
    if (before && !MESSAGES_CURSOR.test(before)) throw new NetworkBindingError("invalid_cursor", `That isn't a cursor an earlier page of ${kind.noun} gave.`);
    const limit = query.limit === undefined || query.limit === null || query.limit === "" ? 20 : Number(query.limit);
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new NetworkBindingError("invalid_limit", `Ask for 1 to 50 ${kind.noun}.`);
    const all = this.list();
    if (all.length === 0) throw new NetworkBindingError("not_enrolled", `This daemon isn't enrolled in an account, so it has no network ${kind.noun} to read.`, 404);
    const how = "?network=<network>";
    const named = typeof ref === "string" && !!ref.trim();
    const installation = named ? this.select(ref, all, how)
      : all.length === 1 ? all[0]! : this.selectionNeeded(all, how, `This OpenRig is enrolled in ${all.length} networks.`);
    const none = (reason: string) => ({ enrollment: installation.id, network: installation.network, available: false, reason, items: [] as T[], next: null });
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    const params = new URLSearchParams({ instance: this.instance(), connection, limit: String(limit), ...(before ? { before } : {}) });
    // A page waits on this read: its own short bound, never the 30 s a connect may spend.
    const until = Date.now() + Math.min(this.opts.timeoutMs ?? MESSAGES_DEADLINE_MS, MESSAGES_DEADLINE_MS);
    let answer;
    try { answer = await this.call(installation.site, "GET", `${kind.path}?${params}`, key, undefined, until); }
    catch (error) { if (error instanceof NetworkBindingError) return none("unavailable"); throw error; }
    const code = errorCode(answer.body);
    if (answer.status === 200) {
      const body = (answer.body ?? {}) as Record<string, unknown>;
      const listed = body[kind.list];
      if (!Array.isArray(listed)) return none("unexpected");
      // The readable entries are kept; a page missing any (one the account sent without what names it, or the ones past the limit asked for)
      // is partial, never read as the whole history, even with no next (an empty or last page would read as complete).
      const read = listed.slice(0, limit).map(kind.project);
      const items = read.filter((m): m is T => m !== null);
      const partial = items.length < read.length ? "unreadable" as const : listed.length > limit ? "over_limit" as const : null;
      // No next (null or absent): no older page. A next outside the bound: can't tell, never read as no older page.
      const next = typeof body.next === "string" && MESSAGES_CURSOR.test(body.next) ? body.next : null;
      const unreadable = next === null && body.next !== null && body.next !== undefined;
      return { enrollment: installation.id, network: installation.network, available: true, reason: null,
        items, next, ...(unreadable ? { nextUnreadable: true as const } : {}), ...(partial ? { partial } : {}) };
    }
    // The account knows no such agent on the network named: read, and there are none. Unnamed, the agent may be on another network than
    // this enrollment's, so whether it has any can't be told: never read as none.
    if (answer.status === 404 && code === "no_such_agent") return named ? { ...none("no_such_agent"), available: true } : none("no_such_agent_unnamed");
    if (answer.status === 404) return none("not_offered");
    if (answer.status === 401) return none("not_enrolled");
    if (answer.status === 403) return none(code === "ended" ? "ended" : "refused");
    return none("unavailable");
  }

  /** An invitation to the enrollment's network for the person who enrolled this computer (POST /api/connector/invite), with
   *  this installation's key: a link only, which OpenRig never mails. The invited person opens it, signs in and chooses Join
   *  themselves; the link accepts nothing on its own. `name` is the person's name as the network will show it; `opId` the caller's
   *  own id for this invitation, which returns the same one when it's sent again; `agent` optionally the kind of agent they'll
   *  bring (their join then lands on connecting it). `ref` names the enrollment as unenroll's does; with one enrollment it may be
   *  left out. The account's refusal comes back in its own words. */
  async invite(ref: unknown, input: { name?: unknown; opId?: unknown; agent?: unknown }): Promise<NetworkInvitation> {
    const name = typeof input.name === "string" ? input.name.replace(/[\u0000-\u001f\u007f]/g, "").trim() : "";
    if (!name || name.length > 80) throw new NetworkBindingError("invalid_name", "Give the person's name, up to 80 characters.");
    const opId = typeof input.opId === "string" ? input.opId : "";
    if (!INVITE_OP_ID.test(opId)) throw new NetworkBindingError("invalid_op_id", "The invitation's id is 1-128 letters, digits or . _ : -.");
    const agent = input.agent === undefined || input.agent === null || input.agent === "" ? "" : String(input.agent);
    if (agent && !INVITE_AGENTS.includes(agent)) throw new NetworkBindingError("invalid_agent", `Name their agent as one of: ${INVITE_AGENTS.join(", ")}.`);
    const all = this.list();
    if (all.length === 0) throw new NetworkBindingError("not_enrolled", "This OpenRig isn't enrolled in a network yet: run rig network enroll first.", 404);
    const how = "--network <network>";
    const installation = typeof ref === "string" && ref.trim() ? this.select(ref, all, how)
      : all.length === 1 ? all[0]! : this.selectionNeeded(all, how, `This OpenRig is enrolled in ${all.length} networks.`);
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}.`);
    const answer = await this.call(installation.site, "POST", "/api/connector/invite", key,
      { instance: this.instance(), name, op_id: opId, ...(agent ? { agent } : {}) }, this.deadline());
    const body = (answer.body ?? {}) as Record<string, unknown>;
    // The account's words reach a terminal through the hub's own cleaning (cleanHubText): words too long to check for the key are
    // withheld whole before any matching runs (the account's answer is bounded only by the account); then any echo of the key this call
    // sent and the site's hidden URL parts come out, terminal sequences and control characters go, and the key is checked again; only
    // then the cut, so a cut can never keep part of the key.
    const said = typeof body.message === "string" ? displayText(cleanHubText(body.message, key, installation.site), 300) : "";
    // The link, the agent and the expiry reach a terminal as they are. A link with a character a terminal acts on (a control, a C1 control
    // or a direction mark, which can move, clear, rewrite or reorder what the person sees) isn't shown at all, as stripping one would hand
    // back a different link; every other printable character stays, so an internationalised link works as before. The agent is kept only
    // as an agent kind, the expiry only as a plain time.
    if (answer.status === 200 && body.state === "invited" && typeof body.link === "string" && TERMINAL_ACTS.test(body.link)) {
      throw new NetworkBindingError("unavailable", "The account answered with an invitation link holding characters a terminal would act on, so it isn't shown. Ask for the same one again with the same invitation id; if it comes back the same way, cancel it on the network's People page and invite from there.", 503);
    }
    if (answer.status === 200 && body.state === "invited" && typeof body.link === "string" && openableInviteLink(body.link)) {
      return { enrollment: installation.id, network: installation.network, state: "invited", link: body.link,
        member: typeof body.member === "string" ? body.member : null,
        expiresAt: typeof body.expiresAt === "string" && INVITE_EXPIRY.test(body.expiresAt) ? body.expiresAt : null,
        agent: typeof body.agent === "string" && INVITE_AGENTS.includes(body.agent) ? body.agent : agent, already: body.already === true, message: null };
    }
    // The same op_id was used before, and that invitation has moved on: said, with no link.
    if (answer.status === 200 && typeof body.state === "string" && ["joined", "removed", "changed", "expired"].includes(body.state)) {
      return { enrollment: installation.id, network: installation.network, state: body.state as NetworkInvitation["state"], link: null,
        member: typeof body.member === "string" ? body.member : null, expiresAt: null, agent, already: true,
        message: said || "That invitation id was used before. Use a new one to invite again." };
    }
    const code = errorCode(answer.body);
    if (answer.status === 404 && !code) throw new NetworkBindingError("not_offered", "This network's account doesn't offer invitations from a computer yet. Invite from the network's People page instead.", 404);
    if (answer.status === 401 || answer.status === 403) throw new NetworkBindingError(code ?? "refused", said || "The account refused this computer's key. Enroll again with a new code.", 409);
    if (answer.status === 409) throw new NetworkBindingError(code ?? "refused", said || "The account refused the invitation.", 409);
    if (answer.status === 400) throw new NetworkBindingError(code ?? "invalid", said || "The account couldn't read that invitation.", 400);
    throw new NetworkBindingError("unavailable", said || "The account can't answer right now. Try again in a minute.", 503);
  }

  /** The person's choice about sharing this machine's fleet inventory with one network: "on", "off", or "auto" for no
   *  choice, which shares it only on a network they own. `ref` names the enrollment as unenroll's does. */
  setInventorySharing(ref: unknown, sharing: unknown): NetworkInstallation {
    const value = sharing === "on" || sharing === "off" ? sharing : sharing === "auto" ? null : undefined;
    if (value === undefined) throw new NetworkBindingError("invalid_sharing", "Choose on, off or auto.");
    const target = this.select(ref, this.list(), "rig network sharing <network>");
    this.db.prepare("UPDATE network_installations SET inventory_sharing = ? WHERE id = ?").run(value, target.id);
    return this.get(target.id);
  }

  /** `accountRemoval` against this binding's enrollment as it is now. A binding whose enrollment was unenrolled reads what
   *  the account said about ending that installation, which revoked every name it listed. */
  removalOf(binding: NetworkBinding): ReturnType<typeof accountRemoval> {
    const now = binding.installationId ? this.all().find((i) => i.id === binding.installationId) : undefined;
    if (now?.endedAt && binding.state !== "active" && binding.state !== "revoked" && !binding.accountRemovedAt
      && binding.accountInstallationId === now.installationId) return now.accountUnenroll ?? "unconfirmed";
    return accountRemoval(binding, now?.installationId);
  }

  /** The network a binding was made through, for status: its enrollment's network, or only the enrollment when its network
   *  isn't known yet, and whether that enrollment was unenrolled (the account page is then the remedy for a name the
   *  account didn't confirm dropping). Null for a binding made with --hub. */
  networkOf(binding: NetworkBinding): { enrollment: string; network: EnrolledNetwork | null; ended: boolean } | null {
    const installation = binding.installationId ? this.all().find((i) => i.id === binding.installationId) : undefined;
    return installation ? { enrollment: installation.id, network: installation.network, ended: installation.endedAt !== null } : null;
  }

  /** End one enrollment, leaving the others and their bindings as they are. In its turn: its active bindings end here
   *  first; the account is asked to end the installation, which revokes its names there; then each binding's credential,
   *  the installation key and the row's active state go. The local half always completes. The account's half is reported
   *  as confirmed only when the account answered so; otherwise as unconfirmed, with the account page as the remedy. */
  async unenroll(bindings: NetworkBindingStore, ref: unknown): Promise<UnenrollResult> {
    const target = this.select(ref, this.list(), "rig network unenroll <network>");
    const instance = this.instance();
    const until = this.deadline();
    return inListTurn(target.id, async () => {
      const current = this.get(target.id);
      // Another unenroll ended it while this waited: its outcome is the answer, and nothing is asked again or recorded over it.
      if (current.endedAt) return { ...current, endedBindings: [], account: current.accountUnenroll ?? "unconfirmed" };
      const ending = bindings.listed().filter((b) => b.installationId === current.id);
      bindings.markDisconnected(ending.map((b) => b.id), UNENROLLED_REASON);
      const file = networkInstallationKeyFile(this.home, current.id);
      let accountProblem: string | null;
      try {
        accountProblem = await this.endAtAccount(current.site, readPrivateToken(file, () => `The installation key for ${current.id} isn't at ${file}.`), instance, until);
      } catch (error) {
        accountProblem = (error as Error).message;
      }
      const account: "confirmed" | "unconfirmed" = accountProblem === null ? "confirmed" : "unconfirmed";
      if (account === "confirmed") {
        for (const binding of bindings.list()) {
          if (binding.installationId === current.id && binding.accountInstallationId === current.installationId && !binding.accountRemovedAt
            && binding.state !== "active") bindings.markAccountRemoved(binding.id);
        }
      }
      const problems: string[] = [];
      for (const binding of ending) {
        try { bindings.disconnect(binding.id, UNENROLLED_REASON); } catch (error) { problems.push((error as Error).message); }
      }
      // Ended before its key goes: a stop between the two leaves an ended enrollment, whose key the credential sweep removes,
      // never an active one without its key. The account's answer is recorded with it.
      this.db.prepare("UPDATE network_installations SET ended_at = ?, account_unenroll = ? WHERE id = ?")
        .run((this.opts.now?.() ?? new Date()).toISOString(), account, current.id);
      try {
        rmSync(dirname(file), { recursive: true, force: true });
      } catch (error) {
        problems.push(`The installation key at ${file} couldn't be removed (${(error as Error).message.slice(0, 200)}); it's no longer used, and the credential sweep tries again later.`);
      }
      return { ...this.get(current.id), endedBindings: ending.map((b) => ({ id: b.id, localSession: b.localSession, participantName: b.participantName })),
        account, ...(accountProblem !== null ? { accountProblem } : {}), ...(problems.length ? { problems } : {}) };
    });
  }

  private get(id: string): NetworkInstallation {
    return project(this.db.prepare("SELECT * FROM network_installations WHERE id = ?").get(id) as Row);
  }

  /** The seats this installation lists now: every active binding made through it, and every one waiting for its owner's
   *  Reconnect (leaving it out would tell the account to drop its connection), each by its seat's own name as Core's
   *  records give it now (a rename moves it; never the name it was bound with), or held when that name breaks the
   *  network's rule, with the connection the hub issued it (or, the first time, the name it was listed as). A held
   *  binding is kept, with its work, and shown refused in the rule's words; it's never left out. */
  private listParticipants(bindings: NetworkBindingStore, installation: NetworkInstallation): Listed[] {
    return bindings.listed().filter((b) => b.installationId === installation.id && b.participantName).map((binding) => {
      const named = networkLocalOf(this.db, binding.nodeId, true);
      const key = { connection: binding.connectionId, previous: binding.connectionId ? null : binding.participantName, bindingId: binding.id, nodeId: binding.nodeId };
      return named.ok ? { ...key, local: named.local, held: null, ...(binding.awaitingReconnectAt && binding.connectionId ? { rekey: true } : {}) }
        : { ...key, local: null, held: named.message };
    });
  }

  /** A listed seat the network can't keep: its binding ends here with why, so status says it and the seat can connect
   *  again once that's resolved. Its local items, receipts and requests stay. */
  private endListed(bindings: NetworkBindingStore, binding: NetworkBinding, why: string): void {
    this.opts.log?.(`network ${binding.id}: ended: ${why}`);
    try { bindings.disconnect(binding.id, why); } catch (error) {
      // Ended either way; only its credential's removal failed, which the credential sweep retries.
      if (!(error instanceof NetworkBindingError) || error.code !== "credential_cleanup_failed") throw error;
    }
    try { this.opts.onBindingEnded?.(bindings.get(binding.id) ?? binding); } catch (error) {
      this.opts.log?.(`network ${binding.id}: its open requests couldn't be told it ended: ${(error as Error).message}`);
    }
  }

  private instance(): string {
    const instance = this.opts.selfHostId();
    if (!instance) throw new NetworkBindingError("instance_unknown", "This daemon hasn't resolved its host id yet. Try again once it's fully up.", 503);
    return instance;
  }

  private deadline(): number {
    return Date.now() + (this.opts.timeoutMs ?? ACCOUNT_DEADLINE_MS);
  }

  /** Each listed seat's runtime, from its node, keyed by the name it's listed by (`local`), in name order. A held seat has no
   *  name on the network, so it has none here; a runtime that isn't a plain word, or isn't known, is left out, never guessed. */
  private runtimesFor(listed: Listed[]): Record<string, string> {
    const read = this.db.prepare("SELECT runtime FROM nodes WHERE id = ?");
    const found: Array<[string, string]> = [];
    for (const participant of listed) {
      if (!participant.local) continue;
      const runtime = (read.get(participant.nodeId) as { runtime: string | null } | undefined)?.runtime;
      if (typeof runtime === "string" && RUNTIME.test(runtime) && runtime !== "unknown") found.push([participant.local, runtime]);
    }
    return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /** Only already-connected, current-key bindings can report execution facts. This never changes their membership. */
  private seatStatesFor(bindings: NetworkBindingStore, installation: NetworkInstallation, listed: Listed[]): Record<string, ConnectedSeatReport> {
    if (!this.opts.seatState) return {};
    const out: Record<string, ConnectedSeatReport> = {};
    for (const p of [...listed].sort((a, b) => (a.local ?? "").localeCompare(b.local ?? ""))) {
      if (!p.local || !p.connection || !p.bindingId || Object.keys(out).length >= 16) continue;
      const binding = bindings.get(p.bindingId);
      if (!binding || binding.state !== "active" || binding.awaitingReconnectAt || binding.accountInstallationId !== installation.installationId
        || binding.participantName !== p.local || binding.connectionId !== p.connection) continue;
      try {
        const observation = this.opts.seatState(p.nodeId, p.local);
        if (!observation || (observation.activity && observation.activity.seatNodeId !== p.nodeId)) continue;
        const facts = connectedSeatFacts(observation, (this.opts.now ?? (() => new Date()))());
        if (!facts) continue;
        const keyHash = createHash("sha256").update(readNetworkCredential(this.home, binding.id, binding.credentialRevision)).digest("hex");
        out[p.local] = { ...facts, connection: p.connection, keyHash };
      } catch { /* A missing cache or credential is unknown, never recovery. */ }
    }
    return out;
  }

  /** Each listed seat's provider hold in force now, keyed by the name it's listed by (`local`), in name order, with null for one
   *  Core can say no hold holds (an explicit clear). A seat whose hold Core can't say ("unknown") is left out, which the account
   *  reads as unknown, never a clear. null when there's nothing to say: no reader, no seat Core can say anything about, or the
   *  holds couldn't be read (the account is then told nothing, rather than told every seat is clear). */
  private holdsFor(listed: Listed[], now: Date): Record<string, ProviderHoldShown | null> | null {
    const read = this.opts.providerHold;
    if (!read) return null;
    const found: Array<[string, ProviderHoldShown | null]> = [];
    try {
      for (const participant of listed) {
        if (!participant.local) continue;
        const hold = read(participant.nodeId, now);
        if (hold !== "unknown") found.push([participant.local, hold]);
      }
    } catch (error) {
      this.opts.log?.(`provider holds: couldn't be read (${(error as Error).message}); none sent`);
      return null;
    }
    if (!found.length) return null;
    return Object.fromEntries(found.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
  }

  /** One identities refresh for runtimes, applicable provider wake holds and observed execution metadata, independently
   *  of inventory sharing. Each optional field keeps its own acknowledgment and freshness/backoff evidence. An expiring
   *  wake hold never clears an observed usage limit; an unknown observation never creates a wake refusal. Holds and complete
   *  observations refresh once a minute while unchanged, and changed facts go sooner. Unsupported execution metadata waits
   *  an hour. Runtime failures/refusals and hold acknowledgments retain their existing bounds; no participant-list fallback. */
  async refreshRuntimes(bindings: NetworkBindingStore, installation: NetworkInstallation): Promise<"sent" | "unchanged" | "busy" | "none" | "refused"> {
    const clock = () => this.opts.now?.() ?? new Date();
    const runtimesDue = (current: NetworkInstallation, listed: Listed[]): boolean => {
      const text = JSON.stringify(this.runtimesFor(listed));
      // No seat listed, or none whose runtime is known: nothing for the account to learn.
      if (text === "{}") return false;
      const last = runtimesSent.get(current.id);
      // An account that doesn't take runtimes on their own (it answered bad_names) waits its hour whatever they are now;
      // any other refusal, or a send that failed, waits only for the same runtimes.
      return !(last && last.account === current.installationId && (last.runtimes === text || last.unsupported === true)
        && (last.retryAt === undefined || last.retryAt > Date.now()));
    };
    const executionFor = (current: NetworkInstallation, listed: Listed[]) => {
      const reports = this.seatStatesFor(bindings, current, listed);
      // Observation times refresh the wire report, not its meaning. Keep reasons, resets and binding/key facts in the comparison.
      const stateText = JSON.stringify(Object.fromEntries(Object.entries(reports).map(([local, { observedAt: _at, prompt, usageLimit, ...facts }]) =>
        [local, { ...facts, prompt: prompt && { reason: prompt.reason }, usageLimit: usageLimit && { resetsAt: usageLimit.resetsAt } }])));
      const cached = runtimesSent.get(current.id), last = cached?.account === current.installationId ? cached : undefined;
      const now = Date.now(), text = JSON.stringify(this.runtimesFor(listed));
      // Every send carries runtimes: a status change cannot bypass a refusal of the same runtimes.
      const waiting = !!last && (last.unsupported || (last.runtimes === text && (last.refused === true || last.seatStates === stateText)))
        && (last.retryAt ?? 0) > now;
      const retry = last?.retryAt !== undefined && last.retryAt <= now;
      const due = stateText !== "{}" && !waiting && (last?.seatStatesUnsupportedUntil ?? 0) <= now
        && (!last || last.seatStates !== stateText || retry || now - (last.seatStatesAt ?? 0) >= SEAT_STATE_REFRESH_MS);
      return { stateText, seatStates: due ? reports : undefined };
    };
    const holdsDue = (current: NetworkInstallation, listed: Listed[], seats: Record<string, ProviderHoldShown | null> | null, now: Date): boolean => {
      if (!seats) return false;
      const runtimes = runtimesSent.get(current.id);
      const refusal = runtimes?.refused === true && runtimes.account === current.installationId && (runtimes.retryAt ?? 0) > Date.now() ? runtimes : undefined;
      // An account that takes nothing without a participant list (bad_names) isn't asked again before its hour, changed or not.
      if (refusal?.unsupported === true) return false;
      const last = holdsSent.get(current.id);
      // First time from this process, another account installation, or changed holds: they go now.
      if (!last || last.account !== current.installationId || last.seats !== JSON.stringify(seats)) return true;
      // The same holds wait the hour of the runtimes the account refused, whether or not that call carried holds: this call
      // would carry those runtimes again.
      if (refusal && refusal.runtimes === JSON.stringify(this.runtimesFor(listed))) return false;
      if (last.retryAt !== undefined) return last.retryAt <= now.getTime();
      return now.getTime() - (last.ackedAt ?? 0) >= HOLDS_FRESH_MS;
    };
    {
      const listed = this.listParticipants(bindings, installation), now = clock();
      if (!runtimesDue(installation, listed) && !holdsDue(installation, listed, this.holdsFor(listed, now), now) && !executionFor(installation, listed).seatStates) {
        return runtimesSent.has(installation.id) || holdsSent.has(installation.id) ? "unchanged" : "none";
      }
    }
    if (listTurns.has(installation.id)) return "busy";
    // It's optional, as learning a network is: it holds the list's turn for a third of the account deadline at most, so a
    // connect or disconnect that waits behind it keeps most of its own time.
    const until = Math.min(this.deadline(), Date.now() + Math.floor((this.opts.timeoutMs ?? ACCOUNT_DEADLINE_MS) / 3));
    return inListTurn(installation.id, async () => {
      // Read again in the turn: an enrollment ended, replaced or already sent meanwhile decides for itself.
      const current = this.get(installation.id);
      if (current.endedAt) return "none";
      const listed = this.listParticipants(bindings, current), now = clock();
      const seats = this.holdsFor(listed, now);
      const sendHolds = holdsDue(current, listed, seats, now);
      const { stateText, seatStates } = executionFor(current, listed);
      if (!runtimesDue(current, listed) && !sendHolds && !seatStates) return "unchanged";
      const runtimes = this.runtimesFor(listed);
      const text = JSON.stringify(runtimes);
      const observedAt = now.toISOString();
      const holdsText = sendHolds ? JSON.stringify(seats) : null;
      const before = runtimesSent.get(current.id);
      const heldBefore = holdsSent.get(current.id);
      const failed = (refused: boolean, unsupported = false) => {
        runtimesSent.set(current.id, { ...seatStateCache(before, current.installationId), account: current.installationId, runtimes: text, seatStates: stateText,
          retryAt: Date.now() + (refused ? RUNTIMES_REFUSED_RETRY_MS : RUNTIMES_RETRY_MS), ...(refused ? { refused } : {}), ...(unsupported ? { unsupported } : {}) });
        if (holdsText !== null) holdsUnacknowledged(refused ? RUNTIMES_REFUSED_RETRY_MS : HOLDS_FRESH_MS);
      };
      // Sent and not acknowledged: the account keeps what it last acknowledged, and these go again after `wait`.
      const holdsUnacknowledged = (wait: number) => holdsSent.set(current.id, {
        ...(heldBefore && heldBefore.account === current.installationId
          ? { ackedObservedAt: heldBefore.ackedObservedAt, ackedAt: heldBefore.ackedAt } : {}),
        account: current.installationId, seats: holdsText!, retryAt: now.getTime() + wait });
      const key = readPrivateToken(networkInstallationKeyFile(this.home, current.id),
        (file) => `The installation key for ${current.id} isn't at ${file}.`);
      let answer;
      try {
        answer = await this.call(current.site, "PUT", "/api/connector/identities", key,
          { instance: this.instance(), runtimes, ...(seatStates ? { seatStates } : {}), ...(sendHolds ? { providerHolds: { observedAt, seats } } : {}) }, until);
      } catch (error) {
        failed(false);
        throw error;
      }
      if (answer.status === 200) {
        const accepted = !!(answer.body && typeof answer.body === "object" && "seatStates" in answer.body
          && answer.body.seatStates && typeof answer.body.seatStates === "object" && "accepted" in answer.body.seatStates && answer.body.seatStates.accepted === true);
        runtimesSent.set(current.id, { ...seatStateCache(before, current.installationId), account: current.installationId, runtimes: text,
          ...(seatStates ? accepted ? { seatStates: stateText, seatStatesAt: Date.now(), seatStatesUnsupportedUntil: undefined }
            : { seatStatesUnsupportedUntil: Date.now() + RUNTIMES_REFUSED_RETRY_MS } : {}) });
        if (holdsText !== null) {
          const ack = (answer.body as { providerHolds?: { accepted?: unknown; observedAt?: unknown } } | null)?.providerHolds;
          const newer = !heldBefore?.ackedObservedAt || heldBefore.account !== current.installationId || heldBefore.ackedObservedAt <= observedAt;
          if (ack?.accepted === true && ack.observedAt === observedAt && newer) {
            holdsSent.set(current.id, { account: current.installationId, seats: holdsText, ackedObservedAt: observedAt, ackedAt: now.getTime() });
          } else {
            // No providerHolds in the answer at all: an account that can't acknowledge holds yet, so the same holds wait the
            // runtimes' hour. An answer that reads holds but doesn't acknowledge this send goes again in a minute.
            const reads = !!answer.body && typeof answer.body === "object" && "providerHolds" in (answer.body as object);
            holdsUnacknowledged(reads ? HOLDS_FRESH_MS : RUNTIMES_REFUSED_RETRY_MS);
          }
        }
        return "sent";
      }
      if (answer.status >= 400 && answer.status < 500) {
        // Refused: never answered by sending a list. bad_names is the answer of an account that takes runtimes only with a
        // participant list, so this call isn't supported there; any other refusal can be of these runtimes, or passing.
        const code = errorCode(answer.body);
        if (seatStates) {
          // Isolate optional status on the next ordinary refresh; do not fall back to participant-list writes.
          runtimesSent.set(current.id, { ...seatStateCache(before, current.installationId),
            account: current.installationId, runtimes: text, seatStates: stateText, retryAt: Date.now(),
            seatStatesUnsupportedUntil: Date.now() + RUNTIMES_REFUSED_RETRY_MS });
          throw new NetworkBindingError(code ?? "seat_states_refused", `The account refused the optional seat status (${answer.status}); runtimes retry without it on the next refresh.`, 502);
        }
        const again = before?.refused === true && before.account === current.installationId;
        failed(true, code === "bad_names");
        if (again) return "refused";
        throw new NetworkBindingError(code ?? "runtimes_refused", `The account refused the seat runtimes (${answer.status}); it's asked again in an hour.`, 502);
      }
      failed(false);
      throw new NetworkBindingError("account_unavailable", `The account couldn't answer (${answer.status}). Try again.`, 503);
    });
  }

  /** Send this installation's whole participant list (`listParticipants`, and the seat being connected, which has no
   *  connection yet), as `{instance, host, hostLabel, participants: [{local, connection?}], leads, runtimes?}`: `host` is
   *  this machine's id, the address's location, `hostLabel` its name for display only, and `runtimes` each listed seat's
   *  runtime by its name, when any is known (runtimesFor). The answer is what this account
   *  installation now lists. Each listed seat's binding is brought up to date from it (`applyAnswer`), and a binding that
   *  ended while listed under it, missing from it, is confirmed dropped. A name listed under an earlier installation is
   *  never confirmed here. `stop`: the connector's stop (ListStop). Its cutoff closes the call and leaves any answer unused. */
  private async setParticipants(bindings: NetworkBindingStore, installation: NetworkInstallation, until: number, connecting?: { nodeId: string; local: string },
    stop: ListStop = {}): Promise<Identities> {
    const instance = this.instance();
    const repair = `Get a new code from the account page and run rig network enroll <code> --site ${installation.site} --replace.`;
    const key = readPrivateToken(networkInstallationKeyFile(this.home, installation.id),
      (file) => `The installation key for ${installation.id} isn't at ${file}. ${repair}`);
    // Display only: the account keys the installation on `instance`, and the address on `host`.
    const hostLabel = (() => { try { return this.opts.machineName?.() ?? null; } catch { return null; } })();
    let sent: Listed[] = [];
    let runtimesText = "{}";
    const put = () => {
      sent = [...this.listParticipants(bindings, installation),
        ...(connecting ? [{ ...connecting, held: null, connection: null, previous: null, bindingId: null }] : [])];
      const leads = [...new Set(sent.filter((participant) => {
        if (!participant.local) return false;
        const node = this.db.prepare("SELECT rig_id FROM nodes WHERE id = ?").get(participant.nodeId) as { rig_id: string } | undefined;
        return node && resolveRigRepresentativeNodeId(this.db, node.rig_id) === participant.nodeId;
      }).map((participant) => participant.local!))];
      // Each listed seat's runtime, by its name, so the network says what agent it is whatever this machine's inventory
      // sharing says. An account that doesn't read it ignores it, as it ignores leads.
      const runtimes = this.runtimesFor(sent);
      runtimesText = JSON.stringify(runtimes);
      const idOf = (p: Listed) => (p.connection ? { connection: p.connection } : p.previous ? { previous: p.previous } : {});
      return this.call(installation.site, "PUT", "/api/connector/identities", key, { instance, host: instance, ...(hostLabel ? { hostLabel } : {}),
        participants: sent.map((p) => (p.local ? { local: p.local, ...idOf(p), ...(p.rekey ? { rekey: true } : {}) } : { held: "name_rule", ...idOf(p) })), leads,
        ...(runtimesText !== "{}" ? { runtimes } : {}) }, until, {}, stop);
    };
    let answer = await put();
    // The account couldn't apply a drop while something else changed this installation: the list is read and sent once more.
    // Once the connector's stop began, this second try isn't sent (call): a new list could spend a key the cutoff then loses.
    if (answer.status === 409 && errorCode(answer.body) === "drop_failed") answer = await put();
    // The account answered unavailable, which it does with every key it issued still owed (a key replaced by a concurrent list,
    // two rekeys at once): read and sent once more after a pause, when there's time and the connector isn't stopping, and that
    // answer says where things stand.
    if (answer.status === 503 && errorCode(answer.body) === "unavailable" && until - Date.now() > UNAVAILABLE_RETRY_MS * 2
      && !(stop.cutoff ?? stop.signal)?.aborted) {
      await new Promise((done) => setTimeout(done, UNAVAILABLE_RETRY_MS));
      answer = await put();
    }
    // An answer read after the stop's cutoff is never used, so nothing changes here after it. From this check to the last
    // write below nothing waits, so the cutoff can't land among the writes either.
    if ((stop.cutoff ?? stop.signal)?.aborted) throw connectorStopped();
    if (answer.status !== 200) {
      const error = errorCode(answer.body);
      if (answer.status === 409 && error === "drop_failed") {
        throw new NetworkBindingError("account_busy", "The account was changing this installation's participants at the same time. Try again.", 503);
      }
      if (answer.status === 409) {
        throw new NetworkBindingError(error ?? "participants_refused", refusalMessage(answer.body) ?? `The account refused this installation's participant list (${error ?? answer.status}).`, 409);
      }
      if (answer.status === 401) throw new NetworkBindingError(error ?? "not_enrolled", `The account doesn't recognize this installation any more. ${repair}`, 401);
      if (answer.status === 400) {
        const said = refusalMessage(answer.body);
        // Every name in the list keeps the network's name rule: connect checks the seat first, and a listed seat that breaks
        // it goes as held, with no name. So a names refusal may come from an account whose hub doesn't take this version's
        // names yet. That's said as possible, beside the account's own words, with what's kept and what didn't happen.
        const names = sent.flatMap((participant) => (participant.local ? [participant.local] : []));
        if (error === "bad_names" && names.length > 0) {
          // The account's own sentence, quoted, without its closing stop: one goes inside the quotes. The code is shown beside
          // the whole message by whoever prints it, so it isn't repeated here.
          const trimmed = said?.replace(/[.!\s]+$/, "") || null;
          const quoted = trimmed ? `: "${trimmed}."` : ".";
          throw new NetworkBindingError("bad_names", connecting
            ? `The account refused ${connecting.local}${quoted} ${connecting.local} keeps OpenRig's network name rule, as does every name sent `
              + `with it, so the account's network hub may not be updated for this version of OpenRig yet. ${connecting.local} isn't connected, and this `
              + `machine's enrollment (${installation.id}) is kept. If that's the cause, connect again once the hub is updated.`
            : `The account refused this machine's participant list${quoted} Every name in it keeps OpenRig's network name rule, so the `
              + `account's network hub may not be updated for this version of OpenRig yet. This machine's enrollment (${installation.id}) and its `
              + `seats' bindings are kept as they were, and one still waiting for its hub ids keeps waiting. If that's the cause, the ids come `
              + `with the list this daemon sends at its next start after the hub is updated.`, 400);
        }
        throw new NetworkBindingError(error ?? "bad_names", said ?? "The account refused the participant list.", 400);
      }
      throw new NetworkBindingError("account_unavailable", `The account couldn't answer (${answer.status}). Try again.`, 503);
    }
    const body = readIdentities(answer.body);
    // A held participant is still listed there: only one the answer doesn't have at all is dropped.
    const listedConnections = new Set(body.participants.flatMap((p) => ((p.kind === "listed" || p.kind === "held") && p.connection ? [p.connection] : [])));
    const listedLocals = new Set(body.participants.flatMap((p) => (p.kind === "listed" ? [p.local] : [])));
    for (const ended of bindings.list()) {
      if (ended.installationId === installation.id && ended.participantName && accountRemoval(ended, installation.installationId) === "unconfirmed"
        && !(ended.connectionId ? listedConnections.has(ended.connectionId) : listedLocals.has(ended.participantName))) {
        bindings.markAccountRemoved(ended.id);
      }
    }
    this.recordNetwork(installation.id, body.network);
    this.applyAnswer(bindings, sent, body, instance);
    // The account has this list's runtimes now: a refresh sends them again only once they change. A list it took doesn't
    // say it takes runtimes on their own, so a bad_names hour for this account installation still holds.
    const held = runtimesSent.get(installation.id);
    const hold = held?.unsupported === true && held.account === installation.installationId
      ? { retryAt: held.retryAt, refused: held.refused, unsupported: true } : {};
    runtimesSent.set(installation.id, { ...seatStateCache(held, installation.installationId), account: installation.installationId, runtimes: runtimesText, ...hold });
    return body;
  }

  /** Each listed seat's binding as the account answered it, written in place, so the binding keeps its id, receipts and
   *  requests: its address, connection and network. The account answers one entry per entry sent, echoing the key that
   *  entry was sent by, and each answer is matched by that echo, never by its place in the list: `local` for a seat sent
   *  by its name, and for a held one its `connection`, or the `previous` name it was sent by. A held binding stores the
   *  connection it's answered and stays kept, refused in the rule's words, until its seat is renamed. A seat the account
   *  refused or didn't answer isn't on the network any more: its binding ends here with the words why, keeping its work,
   *  and the seat connects again. An answer with no key keeps the key the binding holds. One that says the account has the
   *  seat disconnected (its owner holds it there) ends the binding here and keeps it listed, waiting for its owner's
   *  Reconnect; an answer with a new key for the binding's own connection gives the same binding that key, active again.
   *  An answer that can't be stored (an address that isn't the seat's own name at this machine's id, a missing or different
   *  connection) changes nothing and is recorded on the binding in words; never stored, never taken on trust. */
  private applyAnswer(bindings: NetworkBindingStore, sent: Listed[], answer: Identities, location: string): void {
    for (const participant of sent) {
      if (!participant.bindingId) continue;
      const binding = bindings.get(participant.bindingId);
      if (!binding || (binding.state !== "active" && !binding.awaitingReconnectAt)) continue;
      // The answer for this entry, by the key it was sent with: its name, or for a held one its connection or earlier name.
      const entry = participant.local ? answer.participants.find((p) => p.local === participant.local)
        : answer.participants.find((p) => (p.kind === "held" || p.kind === "refused") && !p.local
          && (participant.connection ? p.connection === participant.connection : p.previous !== null && p.previous === participant.previous));
      const who = participant.local ?? "this held seat";
      // A binding carried to another seat while this list was out (network-connector.ts carryHeldBinding) isn't the seat
      // this entry was sent for. The carry lists it again by its new name once this list's turn is over, and that answer
      // says where it stands: this one doesn't end it, move its address or name, or note anything on it. A new key for its
      // own connection is the connection's, whatever its seat, so it's kept.
      if (binding.nodeId !== participant.nodeId) {
        if (entry?.kind === "listed" && entry.bearer && participant.connection && entry.connection === participant.connection) {
          try {
            bindings.reconnected(binding.id, { token: entry.bearer, hubSeat: binding.hubSeat, connection: participant.connection, network: answer.network.id });
          } catch (error) {
            if (!(error instanceof NetworkBindingError)) throw error;
          }
        }
        continue;
      }
      // No answer for an entry that was sent isn't a removal: the answer is incomplete. The binding, its credential and its
      // work stay, it's said here, and the entry is sent again next time.
      if (!entry) {
        this.note(bindings, binding, `The account's answer had no entry for ${who}, which this machine sent, so nothing was changed for it here; it's sent again with the next list.`);
        continue;
      }
      // An entry sent by its earlier name, from before connections were kept, that the account refused (it found no earlier
      // participant for it, or its address is taken): the account's words say what to do, and the binding stays as it is
      // (no connection is stored, its credential is kept) until the person acts.
      if (entry.kind === "refused" && !participant.connection && participant.previous !== null) {
        // The kept binding is still active, so a connect for its seat is refused until it's disconnected. That step is said
        // before the account's own words, which we don't change: they can take 400 of the 500 characters the binding's
        // stored error keeps, so said after them, the step would be cut off.
        const disconnectFirst = `Its binding here (${binding.id}) is still active, so run rig network disconnect ${binding.id} first, then rig network connect ${participant.local ?? "<seat>"}.`;
        const said = entry.message?.replace(/[.!\s]+$/, "") || null;
        this.note(bindings, binding, entry.refused === "not_found" && said ? `${disconnectFirst} ${said}.`
          : entry.refused === "not_found" ? `The account has no earlier participant for ${who} on this computer, so it wasn't connected. ${disconnectFirst}`
          : `${refusedWords(entry, location)} Nothing was changed here.`);
        continue;
      }
      if (participant.held) {
        if (entry.kind !== "held" || !entry.connection) {
          this.note(bindings, binding, `${participant.held} The account's answer ${entry.kind === "held" ? "held it without giving its connection" : "for this held seat couldn't be used"}, so nothing was stored.`);
          continue;
        }
        try {
          bindings.updateFromHub(binding.id, { connection: entry.connection, network: answer.network.id });
        } catch (error) {
          if (!(error instanceof NetworkBindingError)) throw error;
          this.note(bindings, binding, error.message);
          continue;
        }
        // Kept, with its work, and shown refused: the account holds it until its seat is renamed.
        bindings.recordError(binding.id, participant.held);
        continue;
      }
      const local = participant.local!;
      const again = `Connect it again with rig network connect ${local}.`;
      // An explicit refusal of a seat this machine keeps: it isn't on the network any more, and its binding ends here.
      if (entry.kind === "refused") { this.endListed(bindings, binding, `${refusedWords(entry, location)} Its binding here ended. ${again}`); continue; }
      if (entry.kind !== "listed") continue;
      // Sent by its earlier name, a seat is matched to the participant it already is. One answered with a bearer is that
      // participant revived by the account after a plain drop, on its connection with a new key: the old key is dead there,
      // so the same binding takes the connection and the key, and is active on them.
      if (participant.previous !== null && !participant.connection && entry.bearer) {
        // The address is checked first, as for every listed answer: one that isn't the seat's own name at this machine's id
        // changes nothing (no key, connection or address stored), and is said on the binding.
        const wrong = listedProblem(entry, local, location);
        if (wrong) { this.note(bindings, binding, wrong); continue; }
        try {
          bindings.reconnected(binding.id, { token: entry.bearer, hubSeat: entry.hubSeat!, connection: entry.connection!, network: answer.network.id, participantName: local });
          this.opts.log?.(`network ${binding.id}: the account revived ${local} on its connection with a new key, so it takes network work again`);
        } catch (error) {
          if (!(error instanceof NetworkBindingError)) throw error;
          this.note(bindings, binding, error.message);
        }
        continue;
      }
      const problem = participant.connection && entry.connection && entry.connection !== participant.connection
        ? `The account answered the connection ${entry.connection} for ${local}, but this binding is the connection ${participant.connection}. Nothing was changed.`
        : listedProblem(entry, local, location, false);
      if (problem) { this.note(bindings, binding, problem); continue; }
      try {
        // A new key for this binding's own connection: its owner reconnected it on the account, or the network replaced its
        // key. The same binding takes it, active again. With no key, the binding keeps the one it holds.
        if (entry.bearer && participant.connection) {
          bindings.reconnected(binding.id, { token: entry.bearer, hubSeat: entry.hubSeat!, connection: entry.connection!, network: answer.network.id, participantName: local });
          this.opts.log?.(`network ${binding.id}: the account gave ${local} a new key for its connection, so it takes network work again`);
          continue;
        }
        if (binding.state !== "active") {
          // Still waiting: its owner hasn't reconnected it yet, or the account answered no key for it. The account lists it by
          // this name now (a carried binding: its new seat's), so that's the name its page shows.
          if (binding.awaitingReconnectAt) bindings.listedAs(binding.id, local);
          this.note(bindings, binding, entry.state === "disconnected"
            ? awaitingReconnectWords(local, `The account has ${local} disconnected: its owner holds it there.`)
            : noKeyWords(local));
          continue;
        }
        bindings.updateFromHub(binding.id, { hubSeat: entry.hubSeat!, connection: entry.connection!, network: answer.network.id, participantName: local });
      } catch (error) {
        if (!(error instanceof NetworkBindingError)) throw error;
        this.note(bindings, binding, error.message);
        continue;
      }
      // The same participant, which its owner disconnected on the account: its ids are kept here. Its key no longer works
      // there, so it isn't used: the binding ends here and stays listed, waiting for its owner's Reconnect.
      if (entry.state === "disconnected") this.awaitReconnect(bindings, binding, awaitingReconnectWords(local, `The account has ${local} disconnected: its owner holds it there.`));
    }
  }

  /** A binding whose key the network no longer takes: it ends here and stays listed, and its open requests say so. */
  private awaitReconnect(bindings: NetworkBindingStore, binding: NetworkBinding, why: string): void {
    this.opts.log?.(`network ${binding.id}: waiting for its owner's Reconnect: ${why}`);
    try { bindings.awaitReconnect(binding.id, why); } catch (error) {
      // Ended either way; only its credential's removal failed, which the credential sweep retries.
      if (!(error instanceof NetworkBindingError) || error.code !== "credential_cleanup_failed") throw error;
    }
    try { this.opts.onBindingEnded?.(bindings.get(binding.id) ?? binding); } catch (error) {
      this.opts.log?.(`network ${binding.id}: its open requests couldn't be told it's waiting: ${(error as Error).message}`);
    }
  }

  /** An answer this store couldn't apply to a binding, said beside its record and in the log. */
  private note(bindings: NetworkBindingStore, binding: NetworkBinding, words: string): void {
    this.opts.log?.(`network ${binding.id}: ${words}`);
    bindings.recordError(binding.id, words);
  }

  /** Keep what an account answer says this enrollment's network is: the account's word. A network another active
   *  enrollment here already holds is left unrecorded, so this one stays not yet known rather than failing the call the
   *  answer came with. An answer with no handle or label keeps the ones recorded only while it names the same network: names
   *  kept from another network would name the wrong one. (SET reads the row as it was, so network_id here is the old id.) */
  private recordNetwork(id: string, network: EnrolledNetwork | null): void {
    if (!network) return;
    try {
      this.db.prepare(`UPDATE network_installations SET network_id = ?,
        network_handle = CASE WHEN network_id IS ? THEN COALESCE(?, network_handle) ELSE ? END,
        network_label = CASE WHEN network_id IS ? THEN COALESCE(?, network_label) ELSE ? END WHERE id = ?`)
        .run(network.id, network.id, network.handle, network.handle, network.id, network.label, network.label, id);
    } catch (error) {
      if (!String((error as { code?: unknown }).code ?? "").startsWith("SQLITE_CONSTRAINT")) throw error;
    }
  }

  /** `stop`: the connector's stop (ListStop). Once it began no call is sent, and its cutoff closes a call as its deadline
   *  does. */
  private async call(site: string, method: string, path: string, key: string | null, payload: unknown, until: number,
    extraHeaders: Record<string, string> = {}, stop: ListStop = {}): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }> {
    if (stop.signal?.aborted) throw connectorStopped();
    const cutoff = stop.cutoff ?? stop.signal;
    const left = until - Date.now();
    if (left <= 0) throw new NotSent("account_unavailable", `The account at ${site} wasn't reached in time: this command's time with the account ran out.`, 503);
    // Counted on the wall clock too, so a machine suspended under the call ends it on resume (hub-deadline.ts). It bounds the
    // answer's body as well, so it ends once that is read. The stop's cutoff closes it the same way.
    const deadline = hubDeadline(left, { signal: cutoff });
    try {
      return await this.callWithin(site, method, path, key, payload, extraHeaders, deadline.signal);
    } catch (error) {
      if (cutoff?.aborted) throw connectorStopped();
      throw error;
    } finally {
      deadline.end();
    }
  }

  private async callWithin(site: string, method: string, path: string, key: string | null, payload: unknown,
    extraHeaders: Record<string, string>, signal: AbortSignal): Promise<{ status: number; body: unknown; retryAfterSeconds: number | null }> {
    let res;
    try {
      // The key goes only to the site the person enrolled at: a redirect isn't followed with it, and a stalled call ends.
      res = await this.fetch(new URL(path, site).toString(), {
        method,
        headers: { "Content-Type": "application/json", ...extraHeaders, ...(key ? { Authorization: `Bearer ${key}` } : {}) },
        ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
        redirect: "error",
        signal,
      });
    } catch (error) {
      const cause = (error as { cause?: { message?: unknown } }).cause?.message;
      if (typeof cause === "string" && /redirect/i.test(cause)) {
        throw new NetworkBindingError("account_redirected", `The account at ${site} answered with a redirect, which isn't followed with the installation key. Use the site's own URL.`, 502);
      }
      // The error's words can echo what was sent: the key comes out before the cut, so the cut can't keep part of it.
      throw new NetworkBindingError("account_unavailable", `The account at ${site} couldn't be reached: ${withoutToken(String((error as Error).message), key ?? "").slice(0, 200)}.`, 503);
    }
    let body: unknown = null;
    try { body = await res.json(); } catch (error) {
      // Cut off by the deadline mid-answer: the account may have acted, so it's unreachable (its outcome unknown), not an
      // answer without a body. A body that just isn't JSON is read as none, as before.
      if (signal.aborted) throw new NetworkBindingError("account_unavailable", `The account at ${site} stopped answering before its answer was read: ${(error as Error).message.slice(0, 200)}.`, 503);
    }
    // Whole seconds only; an HTTP date or anything else reads as no hint.
    const retryAfter = res.headers?.get("retry-after")?.trim() ?? "";
    return { status: res.status, body, retryAfterSeconds: /^\d{1,6}$/.test(retryAfter) ? Number(retryAfter) : null };
  }
}

/** The account's identities answer, read as OpenRig 0.8.2 takes it: each participant by its own name (`local`), listed or
 *  refused, the MCP front and the network. An answer of the earlier shape (participants by `name`, or no `network`) is
 *  refused in words naming what's missing, never read another way. */
function readIdentities(raw: unknown): Identities {
  const body = (raw ?? {}) as { participants?: unknown; mcp?: unknown };
  if (!Array.isArray(body.participants) || typeof body.mcp !== "string" || !body.mcp) {
    throw new NetworkBindingError("account_unexpected", "The account's answer had no participants or MCP front.", 502);
  }
  const network = answeredNetwork(raw);
  if (!network) {
    throw new NetworkBindingError("account_unexpected", "The account's answer named no network (its network field), which this version of OpenRig needs to know which network its seats are on. Nothing was stored; the account may not support this version's network addresses yet.", 502);
  }
  const exact = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  const participants = body.participants.map((value): AnsweredParticipant => {
    const entry = (value ?? {}) as Record<string, unknown>;
    const local = exact(entry.local), previous = exact(entry.previous), connection = exact(entry.connection);
    if (typeof entry.refused === "string" && entry.refused && (local || previous || connection)) {
      return { kind: "refused", local, previous, connection, refused: entry.refused, message: accountText(entry.message), holder: exact(entry.holder) };
    }
    if (!local && typeof entry.held === "string" && entry.held) return { kind: "held", held: entry.held, connection, previous };
    // An entry this version can't read matches no binding: the rest of the answer still applies, and the binding it was
    // for is told its answer didn't come (applyAnswer).
    if (!local) return { kind: "unreadable" };
    return { kind: "listed", local, hubSeat: exact(entry.hubSeat), connection, bearer: exact(entry.bearer), previous, state: exact(entry.state) };
  });
  // An answer none of whose entries can be read is the earlier shape (participants by name), not an incomplete one.
  if (participants.length > 0 && participants.every((p) => p.kind === "unreadable")) {
    throw new NetworkBindingError("account_unexpected", "The account answered its participants without their local names (local), the shape earlier OpenRig versions used. Nothing was stored; the account may not support this version's network addresses yet.", 502);
  }
  return { participants, mcp: body.mcp, network };
}

/** What's wrong with a listed participant's answer for the seat sent as `local` from this machine (`location`), or null:
 *  its connection must be there, and its address must be exactly `<local>@<location>`, the seat's own name at this
 *  machine's id, compared byte for byte. `bearer`: whether a new participant's bearer must be there too. */
function listedProblem(entry: Extract<AnsweredParticipant, { kind: "listed" }>, local: string, location: string, bearer = true):
  string | null {
  const expected = `${local}@${location}`;
  if (!entry.connection) return `The account listed ${local} without its connection (connection), which this version of OpenRig matches its work by. Nothing was stored.`;
  if (!entry.hubSeat) return `The account listed ${local} without its address on the network (hubSeat). Nothing was stored.`;
  if (entry.hubSeat !== expected) return `The account answered the address ${entry.hubSeat} for ${local}, but this seat's address is ${expected}: its own name at this machine's id. Nothing was stored.`;
  if (bearer && !entry.bearer) return `The account listed ${local} without a bearer.`;
  return null;
}

/** A participant the account refused, in words: the account's own, or what its code says, and what the person can do. */
function refusedWords(entry: Extract<AnsweredParticipant, { kind: "refused" }>, location: string): string {
  const seat = entry.local ?? "this seat";
  const address = `${seat}@${location}`;
  const holder = entry.holder && entry.holder !== address ? ` (${entry.holder} holds it)` : "";
  // The account's own sentence, without its closing stop: one is added after what follows it.
  const said = entry.message?.replace(/[.!\s]+$/, "") || null;
  if (entry.refused === "address_taken") {
    return `The network refused ${seat}: ${said ?? `the address ${address} is already taken there`}${holder}. Another machine on this network has this machine's id (${location}), so their seats would share addresses.`;
  }
  return `The network refused ${seat} (${entry.refused})${said ? `: ${said}` : ""}${holder}.`;
}

/** Account text as plain display text: bounded, one line, never a serialized error body. */
function accountText(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 4096) return null;
  const text = displayLine(value);
  if (!text) return null;
  try { JSON.parse(text); return null; } catch { return displayText(text); }
}

function errorCode(body: unknown): string | null {
  const error = (body as { error?: unknown } | null)?.error;
  return typeof error === "string" && /^[a-z][a-z0-9_]*$/.test(error) ? error : null;
}

/** Account advice is plain display text, not a serialized error body or terminal formatting. */
function refusalMessage(body: unknown): string | null {
  const message = (body as { message?: unknown } | null)?.message;
  // Bound work before stripping terminal sequences from account-supplied text.
  if (typeof message !== "string" || message.length > 4096) return null;
  const text = displayLine(message);
  if (!text) return null;
  try { JSON.parse(text); return null; } catch { return displayText(text); }
}

/** The account's site: https, or plain http on the person's choice, with no credential in it. */
function validSite(raw: unknown, allowHttp: boolean): string {
  if (typeof raw !== "string" || !raw.trim()) throw new NetworkBindingError("invalid_site", "Give the account's site URL with --site.");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new NetworkBindingError("invalid_site", `'${raw}' isn't a URL.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new NetworkBindingError("invalid_site", "The site must use https (or http).");
  if (url.username || url.password) throw new NetworkBindingError("invalid_site", "The site URL can't hold a credential.");
  if (url.protocol === "http:" && !allowHttp) {
    throw new NetworkBindingError("http_not_allowed", `${url.origin} is plain http, so the installation key and every participant's token would cross the network unencrypted, where they can be read. Use the site's https URL, or enroll again with --allow-http to accept that.`);
  }
  return url.origin + "/";
}

/** An invitation link the person can open: the account's join page (an http(s) URL whose path ends in /join, with its #t= token), that a
 *  URL parser accepts as written, so a malformed one (a bad port, a broken host) is refused rather than printed. The link is returned as
 *  the account gave it, so an internationalised host or path works as before. */
export function openableInviteLink(link: string): boolean {
  if (!/^https?:\/\/[^\s]+\/join#t=\S+$/.test(link)) return false;
  try {
    const url = new URL(link);
    return (url.protocol === "https:" || url.protocol === "http:") && !!url.hostname && /\/join$/.test(url.pathname) && /^#t=./.test(url.hash);
  } catch {
    return false;
  }
}
