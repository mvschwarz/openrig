// A selected local seat joined to one participant of a remote hub: the account's network rig, which this daemon reaches
// as an MCP client with that participant's own credential (an external grant). The binding names the local seat by its
// durable node id, so a renamed or relaunched seat keeps it. The participant is known by the connection the hub issued
// it, which never changes; its address (`pod-seat@rig@location`) is what the hub answers and can move with a rename.
// The credential is a private file under the OpenRig home; this table only says where the binding stands.
import type Database from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { resolveSessionNodeId } from "../queue-owner.js";

export type NetworkBindingState = "active" | "revoked" | "disconnected";

export interface NetworkBindingProvider {
  id: string;
  installation: string;
  participant: string;
  remoteInstallation?: string;
}
export type ProviderRemovalStatus = "pending" | "confirmed" | "unconfirmed" | "superseded";
export interface NetworkProviderRemoval {
  bindingId: string;
  credentialRevision: number;
  removalRevision: string;
  provider: NetworkBindingProvider;
  hubUrl: string;
  hubSeat: string;
  hasCapability: boolean;
  status: ProviderRemovalStatus;
  reason: string | null;
  attempts: number;
  nextAttemptAt: string;
}

export interface NetworkBinding {
  id: string;
  nodeId: string;
  /** The seat's address when it was bound, for display; the node id is what the binding follows. */
  localSession: string;
  hubUrl: string;
  /** The participant's address on the network (`pod-seat@rig@location`), as the hub answered it. Display and the text
   *  OpenRig writes; never what work is matched by. */
  hubSeat: string;
  /** The connection the hub issued this participant (`con_…`): what its work is matched by, and what its derived item
   *  ids hash. Null until the hub has said it; a binding without one takes no work. */
  connectionId: string | null;
  /** The network the hub said this participant is on (`net…`). Null until the hub has said it. */
  networkId: string | null;
  /** The person chose, for this binding, to send the participant's token to a plain-http hub. */
  allowHttp: boolean;
  /** The hub URL is plain http, so the token and the work cross the network unencrypted. */
  unencrypted: boolean;
  state: NetworkBindingState;
  stateReason: string | null;
  /** Set when a binding made through an account ended because the network refused its key (its owner disconnected it
   *  there, say): it takes no work and its key is gone, but it stays in its enrollment's list, so the account keeps the
   *  connection, its work and its history for the owner's Reconnect. Null otherwise. */
  awaitingReconnectAt: string | null;
  createdAt: string;
  updatedAt: string;
  lastContactAt: string | null;
  lastError: string | null;
  /** Set when the binding was made through an enrolled account: its installation (`neti-…`) and the local name the
   *  account last listed it as (the seat's own session name, `pod-seat@rig`). */
  installationId: string | null;
  participantName: string | null;
  /** The account's own id for the installation the name was listed under. A replaced enrollment keeps the local id and
   *  moves to a new account installation, so only a list from this one can confirm the name was dropped. */
  accountInstallationId: string | null;
  /** When the account stopped listing this participant, after the binding ended here. */
  accountRemovedAt: string | null;
  provider: NetworkBindingProvider | null;
  credentialRevision: number;
  credentialCleanup: "pending" | "complete";
  providerRemoval: ProviderRemovalStatus | null;
  providerRemovalRevision: string | null;
  providerRemovalReason: string | null;
  providerRemovalReceipt: Record<string, unknown> | null;
}

export class NetworkBindingError extends Error {
  constructor(readonly code: string, message: string, readonly status: 400 | 401 | 404 | 409 | 500 | 502 | 503 = 400) {
    super(message);
  }
}

interface Row {
  id: string; node_id: string; local_session: string; hub_url: string; hub_seat: string; connection_id: string | null; network_id: string | null;
  allow_http: number; state: NetworkBindingState; awaiting_reconnect_at?: string | null;
  state_reason: string | null; created_at: string; updated_at: string; last_contact_at: string | null; last_error: string | null;
  installation_id: string | null; participant_name: string | null; account_removed_at: string | null; account_installation_id: string | null;
  provider_json: string | null; credential_revision: number; removal_revision: string | null; credential_cleanup_pending: number;
}

const project = (row: Row): NetworkBinding => ({
  id: row.id, nodeId: row.node_id, localSession: row.local_session, hubUrl: row.hub_url, hubSeat: row.hub_seat,
  connectionId: row.connection_id ?? null, networkId: row.network_id ?? null,
  allowHttp: row.allow_http === 1, unencrypted: row.hub_url.startsWith("http:"), state: row.state, stateReason: row.state_reason,
  awaitingReconnectAt: row.state === "active" ? null : row.awaiting_reconnect_at ?? null, createdAt: row.created_at, updatedAt: row.updated_at,
  lastContactAt: row.last_contact_at, lastError: row.last_error,
  installationId: row.installation_id, participantName: row.participant_name, accountRemovedAt: row.account_removed_at,
  accountInstallationId: row.account_installation_id,
  provider: row.provider_json ? JSON.parse(row.provider_json) as NetworkBindingProvider : row.installation_id && row.participant_name
    ? { id: "account", installation: row.installation_id, participant: row.participant_name, ...(row.account_installation_id ? { remoteInstallation: row.account_installation_id } : {}) } : null,
  credentialRevision: row.credential_revision,
  credentialCleanup: row.credential_cleanup_pending === 1 ? "pending" : "complete",
  providerRemoval: row.account_removed_at ? "confirmed" : row.installation_id && row.state !== "active" && !row.awaiting_reconnect_at ? "unconfirmed" : null,
  providerRemovalRevision: row.removal_revision,
  providerRemovalReason: null,
  providerRemovalReceipt: null,
});

const MAX_CREDENTIAL_BYTES = 16384;

/** Where a binding's credential lives: `<home>/network-secrets/<binding id>/credential.json`, private to this user. */
export function networkCredentialFile(home: string, bindingId: string, revision = 0): string {
  if (!/^netb-[0-9a-f]{20}$/.test(bindingId)) throw new NetworkBindingError("invalid_binding_id", `'${bindingId}' isn't a network binding id.`);
  if (!Number.isSafeInteger(revision) || revision < 0) throw new NetworkBindingError("invalid_revision", "The credential revision must be a nonnegative integer.");
  return join(home, "network-secrets", bindingId, revision === 0 ? "credential.json" : `credential-${revision}.json`);
}

/** The participant's bearer, read from its private file. A file anyone else can read, a link or an oversized file is
 *  refused, with the path named and the value never shown. */
export function readNetworkCredential(home: string, bindingId: string, revision = 0): string {
  return readPrivateToken(networkCredentialFile(home, bindingId, revision),
    (file) => `The credential for ${bindingId} isn't at ${file}. Connect the seat again with its token file.`);
}

/** A token from one of the network's private files (`{"version":1,"token":…}`), checked the same way for every kind. */
export function readPrivateToken(file: string, missing: (file: string) => string): string {
  let stat;
  try { stat = lstatSync(file); } catch {
    throw new NetworkBindingError("credential_missing", missing(file), 404);
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_CREDENTIAL_BYTES || (stat.mode & 0o077) !== 0) {
    throw new NetworkBindingError("credential_unsafe", `${file} must be a regular file readable only by this user.`);
  }
  // A parse error can quote the file's text, which holds the token: say only which file.
  let value: { version?: unknown; token?: unknown };
  try { value = JSON.parse(readFileSync(file, "utf8")) as typeof value; } catch {
    throw new NetworkBindingError("credential_invalid", `${file} isn't a network credential.`);
  }
  if (value === null || typeof value !== "object" || value.version !== 1 || typeof value.token !== "string" || !value.token) {
    throw new NetworkBindingError("credential_invalid", `${file} isn't a network credential.`);
  }
  return value.token;
}

/** Write a token to its own private file: a 0700 folder and a 0600 file, opened exclusively. On failure, only what
 *  this call made is removed: the file it opened, and the folder if it made it (`mkdirSync` returns the first folder it
 *  made, so any value means this one is new). Returns the cleanup for a later step that fails. */
export function writePrivateToken(file: string, token: string): () => void {
  let created = false;
  let madeFolder: string | undefined;
  const cleanup = () => {
    if (created) rmSync(file, { force: true });
    if (madeFolder !== undefined) rmSync(dirname(file), { recursive: true, force: true });
  };
  try {
    madeFolder = mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const fd = openSync(file, "wx", 0o600);
    created = true;
    try { writeFileSync(fd, `${JSON.stringify({ version: 1, token })}\n`); fsyncSync(fd); } finally { closeSync(fd); }
    // Flush the directory entry before a DB revision can select this immutable file.
    if (process.platform !== "win32") {
      const folder = openSync(dirname(file), "r");
      try { fsyncSync(folder); } finally { closeSync(folder); }
    }
  } catch (error) {
    cleanup();
    throw error;
  }
  return cleanup;
}

export function validHubUrl(raw: unknown, allowHttp: boolean): string {
  if (typeof raw !== "string" || !raw.trim()) throw new NetworkBindingError("invalid_hub_url", "A hub URL is required.");
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new NetworkBindingError("invalid_hub_url", `'${raw}' isn't a URL.`); }
  if (url.protocol !== "https:" && url.protocol !== "http:") throw new NetworkBindingError("invalid_hub_url", "The hub URL must use https (or http).");
  // A credential in the URL would be stored in plain text in this table and shown in status.
  if (url.username || url.password) throw new NetworkBindingError("invalid_hub_url", "Put the participant's token in its token file, not in the hub URL.");
  // Plain http is the person's choice per binding. The scheme is kept as given, and the address isn't judged: a private
  // or tailnet address doesn't prove the connection is protected.
  if (url.protocol === "http:" && !allowHttp) {
    throw new NetworkBindingError("http_not_allowed", `${url.toString()} is plain http, so the participant's token and its work would cross the network unencrypted, where they can be read. Use the hub's https URL, or connect again with --allow-http to accept that for this binding.`);
  }
  return url.toString();
}

/** An agent's address on the network: exactly three non-empty parts, `pod-seat@rig@location`. The address is compared
 *  byte for byte, never folded. */
export function isNetworkAddress(raw: unknown): raw is string {
  return typeof raw === "string" && /^[^@\s]+@[^@\s]+@[^@\s]+$/.test(raw);
}

export function validHubSeat(raw: unknown): string {
  const seat = typeof raw === "string" ? raw.trim() : raw;
  if (!isNetworkAddress(seat)) {
    throw new NetworkBindingError("invalid_hub_seat", `${typeof raw === "string" && raw.trim() ? `'${raw.trim()}' isn't` : "The hub participant is"} an agent's address on the network: pod-seat@rig@location, three parts, as the hub assigned it.`);
  }
  return seat;
}

/** An id the hub issued (a connection `con_…` or a network `net…`): opaque, one word. */
function validHubId(raw: unknown, what: "connection" | "network"): string {
  const id = typeof raw === "string" ? raw.trim() : "";
  if (!id || /\s/.test(id) || id.length > 200) throw new NetworkBindingError(`invalid_${what}`, `The hub's ${what} id must be one non-empty word.`);
  return id;
}

function validToken(raw: unknown): string {
  const token = typeof raw === "string" ? raw.trim() : "";
  if (!token || /\s/.test(token) || Buffer.byteLength(token) > 8192) {
    throw new NetworkBindingError("invalid_token", "The participant's token must be one non-empty line with no spaces.");
  }
  return token;
}

function validProvider(value: unknown): NetworkBindingProvider | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new NetworkBindingError("invalid_provider", "The provider must name its id, installation and participant.");
  const v = value as Record<string, unknown>;
  for (const key of ["id", "installation", "participant"]) {
    if (typeof v[key] !== "string" || !(v[key] as string).trim()) throw new NetworkBindingError("invalid_provider", `The provider needs ${key}.`);
  }
  if (v.remoteInstallation !== undefined && (typeof v.remoteInstallation !== "string" || !v.remoteInstallation.trim())) throw new NetworkBindingError("invalid_provider", "The remote installation must be a nonempty reference.");
  return { id: (v.id as string).trim(), installation: (v.installation as string).trim(), participant: (v.participant as string).trim(),
    ...(v.remoteInstallation === undefined ? {} : { remoteInstallation: (v.remoteInstallation as string).trim() }) };
}
function validRemoval(value: unknown): { revision: string; token: string } | null {
  if (value === undefined || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v !== "object" || Array.isArray(v) || typeof v.revision !== "string" || !v.revision.trim()) throw new NetworkBindingError("invalid_removal", "Removal needs an opaque revision and its separate token.");
  return { revision: v.revision.trim(), token: validToken(v.token) };
}
function removalFile(home: string, id: string, revision: number): string {
  return join(dirname(networkCredentialFile(home, id, revision)), `removal-${revision}.json`);
}
interface RemovalRow {
  binding_id: string; credential_revision: number; removal_revision: string; provider_json: string; hub_url: string; hub_seat: string;
  has_capability: number; status: ProviderRemovalStatus; reason: string | null; receipt_json: string | null; attempts: number; next_attempt_at: string;
}
const projectRemoval = (r: RemovalRow): NetworkProviderRemoval => ({ bindingId: r.binding_id, credentialRevision: r.credential_revision,
  removalRevision: r.removal_revision, provider: JSON.parse(r.provider_json) as NetworkBindingProvider, hubUrl: r.hub_url, hubSeat: r.hub_seat,
  hasCapability: r.has_capability === 1, status: r.status, reason: r.reason, attempts: r.attempts, nextAttemptAt: r.next_attempt_at });

/** Whether a seat is positively gone here: its node removed ("removed"), or its rig archived ("archived", as rig down and rig up
 *  a renamed spec leaves the old one). Anything this can't read for sure, a rig row missing or a read that fails, is null: an
 *  unknown seat is never refused for it: only a confirmed removal or archive refuses. */
export function seatGone(db: Database.Database, nodeId: string): "removed" | "archived" | null {
  try {
    const node = db.prepare("SELECT rig_id AS rigId FROM nodes WHERE id = ?").get(nodeId) as { rigId: string } | undefined;
    if (!node) return "removed";
    const rig = db.prepare("SELECT archived_at AS archivedAt FROM rigs WHERE id = ?").get(node.rigId) as { archivedAt: string | null } | undefined;
    return rig && rig.archivedAt !== null ? "archived" : null;
  } catch {
    return null;
  }
}

export class NetworkBindingStore {
  constructor(
    private readonly db: Database.Database,
    private readonly home: string,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => `netb-${randomBytes(10).toString("hex")}`,
  ) {}

  list(): NetworkBinding[] {
    return (this.db.prepare("SELECT * FROM network_bindings ORDER BY created_at, id").all() as Row[]).map((row) => this.project(row));
  }

  active(): NetworkBinding[] {
    return (this.db.prepare("SELECT * FROM network_bindings WHERE state = 'active' ORDER BY created_at, id").all() as Row[]).map((row) => this.project(row));
  }

  /** The bindings an enrollment lists with its account: the active ones, and those waiting for their owner's Reconnect. */
  listed(): NetworkBinding[] {
    return (this.db.prepare("SELECT * FROM network_bindings WHERE state = 'active' OR awaiting_reconnect_at IS NOT NULL ORDER BY created_at, id").all() as Row[])
      .map((row) => this.project(row));
  }

  get(id: string): NetworkBinding | null {
    const row = this.db.prepare("SELECT * FROM network_bindings WHERE id = ?").get(id) as Row | undefined;
    return row ? this.project(row) : null;
  }

  /** The active binding of the local seat a session names, by its node: the seat's own, never one found by an address. */
  ofSeat(session: string): NetworkBinding | null {
    const nodeId = resolveSessionNodeId(this.db, session);
    const row = nodeId ? this.db.prepare("SELECT * FROM network_bindings WHERE node_id = ? AND state = 'active'").get(nodeId) as Row | undefined : undefined;
    return row ? this.project(row) : null;
  }

  /** A binding by its id, else the active binding of a local seat named by its session, else the active binding whose
   *  address on the network is exactly `ref` (the seat's `pod-seat@rig@location`, as whoami and status show it). */
  find(ref: string): NetworkBinding | null {
    const byId = this.get(ref);
    if (byId) return byId;
    const own = this.ofSeat(ref);
    if (own) return own;
    // An address can briefly be two active bindings' (one renamed away from it beside one made as it): that names neither.
    const rows = this.db.prepare("SELECT * FROM network_bindings WHERE hub_seat = ? AND state = 'active' ORDER BY created_at, id LIMIT 2").all(ref) as Row[];
    if (rows.length > 1) {
      throw new NetworkBindingError("binding_ambiguous", `${ref} is the address of more than one active binding here (${rows.map((r) => r.id).join(", ")}), so it names neither. Use the binding's id.`, 409);
    }
    return rows[0] ? this.project(rows[0]) : null;
  }

  /** Bind a local seat to a hub participant with that participant's token. The credential is written first, exclusively
   *  and private, then the row. If either step fails, the credential this call created is removed, so a refused bind
   *  leaves none behind; a file that was already at that path is never touched. */
  /** The seat to bind, by its node: it must exist and have no active binding. Checked before anything is sent anywhere. */
  freeSeat(rawSession: unknown): { session: string; nodeId: string } {
    const session = typeof rawSession === "string" ? rawSession.trim() : "";
    if (!session) throw new NetworkBindingError("invalid_seat", "Name the local seat to connect.");
    // The seat holding the name now: a current one (its rig not archived) before any other, newest first, so a name launched again
    // after rig down and up connects the seat running it, never the archived one it replaced, whatever order their rows were made in.
    const current = this.db.prepare(`SELECT s.node_id AS nodeId FROM sessions s JOIN nodes n ON n.id = s.node_id JOIN rigs r ON r.id = n.rig_id
      WHERE s.session_name = ? AND r.archived_at IS NULL ORDER BY s.created_at DESC, s.rowid DESC LIMIT 1`).get(session) as { nodeId: string } | undefined;
    const nodeId = current?.nodeId ?? resolveSessionNodeId(this.db, session);
    if (!nodeId) throw new NetworkBindingError("seat_not_found", `No local seat is named '${session}'.`, 404);
    const bound = this.db.prepare("SELECT id FROM network_bindings WHERE node_id = ? AND state = 'active'").get(nodeId) as { id: string } | undefined;
    if (bound) throw new NetworkBindingError("seat_already_connected", `${session} is already connected (${bound.id}). Disconnect it first.`, 409);
    return { session, nodeId };
  }

  /** A binding made with a hub URL and token, checked as create checks it, before anything is sent anywhere: the first contact
   *  (routes/network.ts) runs only after this, so a URL the binding would refuse (plain http without allowHttp, say) never receives
   *  the token. Returns the URL and token as create would store them. */
  checkDirect(input: { session: unknown; hubUrl: unknown; hubSeat: unknown; token: unknown; allowHttp?: unknown; provider?: unknown; removal?: unknown }): { hubUrl: string; token: string } {
    this.freeSeat(input.session);
    const hubUrl = validHubUrl(input.hubUrl, input.allowHttp === true);
    validHubSeat(input.hubSeat);
    const token = validToken(input.token);
    const provider = validProvider(input.provider);
    if (validRemoval(input.removal) && !provider) throw new NetworkBindingError("invalid_removal", "A removal capability needs its provider metadata.");
    return { hubUrl, token };
  }

  /** `connection` and `network` are the hub's ids for the participant: the account answers them with the bearer. A binding
   *  made with a hub URL and token learns them from the hub's first `rig_team` answer (its `you`, read by the connector),
   *  and takes no work until then. One active binding per hub and connection. */
  create(input: { session: unknown; hubUrl: unknown; hubSeat: unknown; token: unknown; allowHttp?: unknown; connection?: unknown; network?: unknown;
    installation?: { id: string; name: string; account: string }; provider?: unknown; removal?: unknown }): NetworkBinding {
    const { session, nodeId } = this.freeSeat(input.session);
    const allowHttp = input.allowHttp === true;
    const hubUrl = validHubUrl(input.hubUrl, allowHttp);
    const hubSeat = validHubSeat(input.hubSeat);
    const connection = input.connection === undefined || input.connection === null ? null : validHubId(input.connection, "connection");
    const network = input.network === undefined || input.network === null ? null : validHubId(input.network, "network");
    const token = validToken(input.token);
    const provider = validProvider(input.provider);
    const removal = validRemoval(input.removal);
    if (removal && !provider) throw new NetworkBindingError("invalid_removal", "A removal capability needs its provider metadata.");
    if (connection) this.refuseTakenConnection(hubUrl, connection, hubSeat);

    const id = this.newId();
    // The credential first, then the row; a failed row takes the credential with it. A file that was already at the path
    // is never touched, and a folder that was already there keeps its other files.
    const cleanup = writePrivateToken(networkCredentialFile(this.home, id), token);
    let cleanupRemoval: (() => void) | undefined;
    try {
      if (removal) cleanupRemoval = writePrivateToken(removalFile(this.home, id, 0), removal.token);
      const at = this.now().toISOString();
      this.db.prepare(`INSERT INTO network_bindings (id, node_id, local_session, hub_url, hub_seat, connection_id, network_id, allow_http, state, created_at, updated_at,
        installation_id, participant_name, account_installation_id, provider_json, removal_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, nodeId, session, hubUrl, hubSeat, connection, network, allowHttp ? 1 : 0, at, at, input.installation?.id ?? null, input.installation?.name ?? null,
          input.installation?.account ?? null, provider ? JSON.stringify(provider) : null, removal?.revision ?? null);
    } catch (error) {
      cleanupRemoval?.(); cleanup();
      throw error;
    }
    return this.get(id)!;
  }

  private refuseTakenConnection(hubUrl: string, connection: string, hubSeat: string, except?: string): void {
    const taken = this.db.prepare("SELECT id, hub_seat FROM network_bindings WHERE connection_id = ? AND state = 'active' AND id != ?")
      .get(connection, except ?? "") as { id: string; hub_seat: string } | undefined;
    if (taken) {
      throw new NetworkBindingError("participant_already_connected",
        `${hubSeat} at ${hubUrl} is already connected here as ${taken.hub_seat} (${taken.id}), the same participant: the hub gave both the connection ${connection}. Disconnect ${taken.id} first.`, 409);
    }
  }

  /** What the hub answered for an active binding's participant, written in place: its address, connection and network,
   *  and for a binding made through an account, the local name it was listed as. It's the same row, so its id, its
   *  receipts and its requests stay with it. A rename or a location fix moves the address and keeps the connection, so
   *  the binding's work and derived ids stay as they were. Refused, changing nothing, when another active binding here
   *  holds that connection, or the address isn't one. */
  updateFromHub(id: string, answer: { hubSeat?: string; connection: string; network: string; participantName?: string }): NetworkBinding {
    const binding = this.get(id);
    if (!binding || binding.state !== "active") throw new NetworkBindingError("binding_not_active", `${id} isn't an active binding.`, 409);
    // A participant the hub holds (its seat's name breaks the network's rule) is answered with its connection only: its
    // address stays as it was until the seat is renamed and listed again.
    const hubSeat = answer.hubSeat === undefined ? binding.hubSeat : validHubSeat(answer.hubSeat);
    const connection = validHubId(answer.connection, "connection");
    const network = validHubId(answer.network, "network");
    this.refuseTakenConnection(binding.hubUrl, connection, hubSeat, id);
    if (binding.hubSeat === hubSeat && binding.connectionId === connection && binding.networkId === network
      && (answer.participantName === undefined || binding.participantName === answer.participantName)) return binding;
    this.db.transaction(() => {
      this.db.prepare(`UPDATE network_bindings SET hub_seat = ?, connection_id = ?, network_id = ?, participant_name = COALESCE(?, participant_name), updated_at = ?
        WHERE id = ? AND state = 'active'`).run(hubSeat, connection, network, answer.participantName ?? null, this.now().toISOString(), id);
      // The binding's requests recorded before it had a connection are its participant's: they take it now, settled ones
      // too, so a same-id retry of any of them is read as the same request and a later binding for the connection reads them.
      if (!binding.connectionId) {
        this.db.prepare("UPDATE network_requests SET connection_id = ? WHERE binding_id = ? AND connection_id IS NULL").run(connection, id);
      }
    })();
    return this.get(id)!;
  }

  /** The person carries this binding from the seat on node `from` to another local seat (`rig network connect <seat>
   *  --binding <id>`, network-connector.ts carryHeldBinding). It's the same row on the seat's node, so its id, connection,
   *  key, receipts and requests stay with it, and its requests, settled ones too, are that seat's from now on, so a same-id
   *  retry from it reads the request it recorded. The error it showed was about the seat it left, so it's cleared.
   *  `heldKey`, for a binding whose seat the network held (which revoked its key
   *  there), says why it waits: in the same write it ends here as waiting for a new key for its connection, as
   *  awaitReconnect leaves one, still listed with its account, and its key is removed, so it's never sent again. `waiting`
   *  replaces the words of one already waiting for a new key, which named the seat it left. Refused,
   *  changing nothing, when the seat has an active binding, or the binding left `from` or ended meanwhile. */
  carry(id: string, from: string, toSession: unknown, heldKey?: string, waiting?: string): NetworkBinding {
    const { session, nodeId } = this.freeSeat(toSession);
    this.db.transaction(() => {
      const at = this.now().toISOString();
      const moved = this.db.prepare(`UPDATE network_bindings SET node_id = ?, local_session = ?, last_error = NULL, updated_at = ? WHERE id = ? AND node_id = ?
        AND (state = 'active' OR awaiting_reconnect_at IS NOT NULL)`).run(nodeId, session, at, id, from);
      if (moved.changes !== 1) throw new NetworkBindingError("binding_changed", `${id} changed while it was being carried. rig network status shows where it is; run the same command again.`, 409);
      if (heldKey) {
        this.db.prepare(`UPDATE network_bindings SET state = 'disconnected', state_reason = ?, awaiting_reconnect_at = COALESCE(awaiting_reconnect_at, ?),
          credential_cleanup_pending = 1 WHERE id = ?`).run(heldKey, at, id);
      } else if (waiting) {
        // Already waiting for a new key: its words named the seat it left, so they're replaced with ones that name this one.
        this.db.prepare("UPDATE network_bindings SET state_reason = ? WHERE id = ? AND state <> 'active' AND awaiting_reconnect_at IS NOT NULL").run(waiting, id);
      }
      this.db.prepare("UPDATE network_requests SET node_id = ? WHERE binding_id = ?").run(nodeId, id);
    })();
    // The write stands; a key file that can't be removed now goes at the credential sweep.
    if (heldKey) try { this.sweepSecretFiles(id); } catch { /* the credential sweep retries */ }
    return this.get(id)!;
  }

  /** A binding waiting for a new key that the account lists by a name: that's the name its account page shows now (after a
   *  carry, the new seat's), kept so its words name the entry the owner can find. Nothing else about it changes. */
  listedAs(id: string, participantName: string): void {
    this.db.prepare("UPDATE network_bindings SET participant_name = ? WHERE id = ? AND state <> 'active' AND awaiting_reconnect_at IS NOT NULL")
      .run(participantName, id);
  }

  /** A carried binding still waiting for a new key: its words are replaced, once the account has answered, so they name the
   *  entry the account page lists now. Only a binding that's still waiting is changed. */
  rewordWaiting(id: string, words: string): void {
    this.db.prepare("UPDATE network_bindings SET state_reason = ? WHERE id = ? AND state <> 'active' AND awaiting_reconnect_at IS NOT NULL").run(words, id);
  }

  /** The person ends this binding here. No new work comes in through it; local rows, results and other bindings stay. The
   *  credential is removed, and the hub still lists the participant until it's removed there too. */
  disconnect(ref: string, reason?: string): NetworkBinding {
    return this.end(ref, "disconnected", reason?.trim() || "disconnected here");
  }

  /** The hub refused the credential: it was revoked there. Same effect as a local disconnect. */
  markRevoked(id: string, reason: string): NetworkBinding {
    return this.end(id, "revoked", reason);
  }

  /** The network refused the key of a binding made through an account: it ends here as disconnected, with its key removed
   *  so it's never used again, and it stays listed with the account (`listed`) until a new key comes for its connection
   *  (`reconnected`) or the person ends it. */
  awaitReconnect(id: string, reason: string): NetworkBinding {
    return this.end(id, "disconnected", reason, true);
  }

  /** The account answered this binding's own connection with a new key (its owner reconnected it there, or the network
   *  replaced the key): the same binding takes the key, with what the account answered, and is active again, its id,
   *  receipts and requests kept. The key is written first, as a new revision; the old one is swept. Refused, changing
   *  nothing, when the binding is neither active nor waiting, or another active binding here holds the connection. */
  reconnected(id: string, answer: { token: unknown; hubSeat: string; connection: string; network: string; participantName?: string }): NetworkBinding {
    const binding = this.get(id);
    if (!binding || (binding.state !== "active" && !binding.awaitingReconnectAt)) {
      throw new NetworkBindingError("binding_not_active", `${id} isn't active or waiting for its owner's Reconnect.`, 409);
    }
    const token = validToken(answer.token);
    const hubSeat = validHubSeat(answer.hubSeat);
    const connection = validHubId(answer.connection, "connection");
    const network = validHubId(answer.network, "network");
    this.refuseTakenConnection(binding.hubUrl, connection, hubSeat, id);
    this.sweepSecretFiles(id);
    const revision = binding.credentialRevision + 1;
    const cleanup = writePrivateToken(networkCredentialFile(this.home, id, revision), token);
    try {
      this.db.transaction(() => {
        const changed = this.db.prepare(`UPDATE network_bindings SET state = 'active', state_reason = NULL, awaiting_reconnect_at = NULL, last_error = NULL,
          hub_seat = ?, connection_id = ?, network_id = ?, participant_name = COALESCE(?, participant_name), credential_revision = ?, credential_cleanup_pending = 1, updated_at = ?
          WHERE id = ? AND credential_revision = ? AND (state = 'active' OR awaiting_reconnect_at IS NOT NULL)`)
          .run(hubSeat, connection, network, answer.participantName ?? null, revision, this.now().toISOString(), id, binding.credentialRevision);
        if (changed.changes !== 1) throw new NetworkBindingError("binding_revision_changed", "The binding changed while its new key was stored; read it again.", 409);
        // As in updateFromHub: the binding's requests recorded before it had a connection are its participant's, so they take
        // it now, settled ones too, and a same-id retry or a later binding for the connection reads them.
        if (!binding.connectionId) {
          this.db.prepare("UPDATE network_requests SET connection_id = ? WHERE binding_id = ? AND connection_id IS NULL").run(connection, id);
        }
      })();
    } catch (error) { cleanup(); throw error; }
    try { this.sweepSecretFiles(id); } catch { /* the credential sweep retries */ }
    return this.get(id)!;
  }

  /** Ends these active bindings' state only, so a caller can do it in one transaction with its own change. Their
   *  credentials stay until the caller ends each one again with `disconnect`, which removes them. */
  markDisconnected(ids: string[], reason: string): void {
    this.db.transaction(() => {
      for (const id of ids) {
        const binding = this.get(id);
        // One waiting for its owner's Reconnect ends its wait: it's no longer listed.
        if (binding?.awaitingReconnectAt) this.db.prepare("UPDATE network_bindings SET awaiting_reconnect_at = NULL, updated_at = ? WHERE id = ?").run(this.now().toISOString(), id);
        if (!binding || binding.state !== "active") continue;
        this.recordRemovalIntent(binding);
        this.db.prepare("UPDATE network_bindings SET state = 'disconnected', state_reason = ?, credential_cleanup_pending = 1, updated_at = ? WHERE id = ? AND state = 'active'")
          .run(reason, this.now().toISOString(), id);
      }
    })();
  }

  /** The account stopped listing this ended binding's participant. */
  markAccountRemoved(id: string): void {
    this.db.transaction(() => {
      this.db.prepare("UPDATE network_bindings SET account_removed_at = ?, awaiting_reconnect_at = NULL, updated_at = ? WHERE id = ?").run(this.now().toISOString(), this.now().toISOString(), id);
      this.db.prepare("UPDATE network_binding_removals SET status = 'confirmed', reason = NULL, updated_at = ? WHERE binding_id = ? AND status = 'pending'").run(this.now().toISOString(), id);
    })();
    // The removal is recorded. A file that can't be removed now mustn't stop the unenroll or replace after it; the
    // credential sweep removes it later, as after a rotation.
    try { this.sweepSecretFiles(id); } catch { /* the credential sweep retries */ }
  }

  private project(row: Row): NetworkBinding {
    const binding = project(row);
    const removal = this.db.prepare("SELECT * FROM network_binding_removals WHERE binding_id = ? AND credential_revision = ?").get(binding.id, binding.credentialRevision) as RemovalRow | undefined;
    return removal ? { ...binding, providerRemoval: removal.status, providerRemovalRevision: removal.removal_revision, providerRemovalReason: removal.reason, providerRemovalReceipt: removal.receipt_json ? JSON.parse(removal.receipt_json) as Record<string, unknown> : null } : binding;
  }

  /** Stage immutable files, then select them in one DB commit. A stop before the commit leaves the old revision usable;
   *  a stop after it leaves unused files for the existing credential sweep. Binding and receipt identities never move. */
  rotateCredential(id: string, input: { expectedRevision: unknown; provider?: unknown; token: unknown; removal?: unknown }): NetworkBinding {
    const binding = this.get(id);
    if (!binding) throw new NetworkBindingError("binding_not_found", "No network binding has that id.", 404);
    if (binding.state !== "active" || input.expectedRevision !== binding.credentialRevision) throw new NetworkBindingError("binding_revision_changed", "Read the current active binding and retry with its credential revision.", 409);
    if (JSON.stringify(validProvider(input.provider)) !== JSON.stringify(binding.provider)) throw new NetworkBindingError("provider_revision_changed", "Use the binding's original provider references.", 409);
    const token = validToken(input.token); const removal = validRemoval(input.removal);
    if (binding.provider && (!removal || removal.revision === binding.providerRemovalRevision)) throw new NetworkBindingError("invalid_removal", "Provider rotation needs a new removal revision and its separate token.");
    if (!binding.provider && removal) throw new NetworkBindingError("invalid_removal", "A direct binding has no provider removal capability.");
    this.sweepSecretFiles(id); // Recover files staged by an interrupted earlier attempt before choosing the next revision.
    const revision = binding.credentialRevision + 1;
    const cleanup = writePrivateToken(networkCredentialFile(this.home, id, revision), token);
    let cleanupRemoval: (() => void) | undefined;
    try {
      if (removal) cleanupRemoval = writePrivateToken(removalFile(this.home, id, revision), removal.token);
      this.db.transaction(() => {
        const changed = this.db.prepare("UPDATE network_bindings SET credential_revision = ?, removal_revision = ?, credential_cleanup_pending = 1, updated_at = ? WHERE id = ? AND state = 'active' AND credential_revision = ?")
          .run(revision, removal?.revision ?? null, this.now().toISOString(), id, binding.credentialRevision);
        if (changed.changes !== 1) throw new NetworkBindingError("binding_revision_changed", "The binding changed during rotation; read it again.", 409);
      })();
    } catch (error) { cleanupRemoval?.(); cleanup(); throw error; }
    // The commit succeeded. Failure to remove an obsolete file must not turn a completed rotation into a failed one.
    try { this.sweepSecretFiles(id); } catch { /* Existing startup sweep retries unused secret cleanup. */ }
    return this.get(id)!;
  }

  private recordRemovalIntent(binding: NetworkBinding): void {
    if (!binding.provider) return;
    const removalRevision = (this.db.prepare("SELECT removal_revision FROM network_bindings WHERE id = ? AND credential_revision = ?")
      .get(binding.id, binding.credentialRevision) as Pick<Row, "removal_revision"> | undefined)?.removal_revision;
    const at = this.now().toISOString();
    this.db.prepare(`INSERT INTO network_binding_removals
      (binding_id,credential_revision,removal_revision,provider_json,hub_url,hub_seat,has_capability,status,next_attempt_at,updated_at)
      VALUES (?,?,?,?,?,?,?,'pending',?,?)
      ON CONFLICT(binding_id,credential_revision) DO UPDATE SET
        has_capability = MAX(network_binding_removals.has_capability, excluded.has_capability)
      WHERE network_binding_removals.status = 'pending'`).run(binding.id, binding.credentialRevision,
        removalRevision ?? `local-${binding.credentialRevision}`, JSON.stringify(binding.provider), binding.hubUrl, binding.hubSeat,
        removalRevision ? 1 : 0, at, at);
  }

  pendingProviderRemovals(): NetworkProviderRemoval[] {
    return (this.db.prepare("SELECT * FROM network_binding_removals WHERE status = 'pending' ORDER BY next_attempt_at,binding_id").all() as RemovalRow[]).map(projectRemoval);
  }
  readRemovalToken(removal: NetworkProviderRemoval): string {
    return readPrivateToken(removalFile(this.home, removal.bindingId, removal.credentialRevision), () => "The binding's removal credential is missing.");
  }
  deferProviderRemoval(removal: NetworkProviderRemoval, reason: string, delayMs: number): void {
    this.db.prepare("UPDATE network_binding_removals SET attempts = attempts + 1, reason = ?, next_attempt_at = ?, updated_at = ? WHERE binding_id = ? AND credential_revision = ? AND removal_revision = ? AND status = 'pending'")
      .run(reason, new Date(this.now().getTime() + delayMs).toISOString(), this.now().toISOString(), removal.bindingId, removal.credentialRevision, removal.removalRevision);
  }
  reportProviderRemoval(id: string, input: { provider: unknown; removalRevision: unknown; status: unknown; reason?: unknown; receipt?: Record<string, unknown> }): NetworkBinding {
    const binding = this.get(id);
    if (!binding) throw new NetworkBindingError("binding_not_found", "No network binding has that id.", 404);
    const row = this.db.prepare("SELECT * FROM network_binding_removals WHERE binding_id = ? AND credential_revision = ?").get(id, binding.credentialRevision) as RemovalRow | undefined;
    if (binding.state === "active" || !row || row.removal_revision !== input.removalRevision || JSON.stringify(validProvider(input.provider)) !== row.provider_json) throw new NetworkBindingError("provider_revision_changed", "The receipt must name this ended binding's original provider and removal revision.", 409);
    if (!["confirmed", "unconfirmed", "superseded"].includes(String(input.status))) throw new NetworkBindingError("invalid_removal_status", "Report confirmed, unconfirmed or superseded.");
    if ((row.status === "confirmed" || row.status === "superseded") && row.status !== input.status) throw new NetworkBindingError("provider_revision_changed", "A terminal receipt is already recorded for this revision.", 409);
    const reason = typeof input.reason === "string" ? input.reason.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 500) : null;
    this.db.prepare("UPDATE network_binding_removals SET status = ?, reason = ?, receipt_json = COALESCE(?,receipt_json), updated_at = ? WHERE binding_id = ? AND credential_revision = ?")
      .run(input.status, reason, input.receipt ? JSON.stringify(input.receipt) : null, this.now().toISOString(), id, binding.credentialRevision);
    try { this.sweepSecretFiles(id); } catch { /* Retry secret cleanup at the next sweep. Receipt stays durable. */ }
    return this.get(id)!;
  }

  private sweepSecretFiles(id: string): void {
    const folder = dirname(networkCredentialFile(this.home, id));
    if (!existsSync(folder)) { this.db.prepare("UPDATE network_bindings SET credential_cleanup_pending = 0 WHERE id = ?").run(id); return; }
    const binding = this.get(id);
    for (const name of readdirSync(folder)) {
      const work = /^(?:credential|credential-(\d+))\.json$/.exec(name);
      const removal = /^removal-(\d+)\.json$/.exec(name);
      if (work) {
        const revision = Number(work[1] ?? 0);
        if (binding?.state !== "active" || binding.credentialRevision !== revision) rmSync(join(folder, name), { force: true });
      } else if (removal) {
        const revision = Number(removal[1]);
        const owed = this.db.prepare("SELECT 1 FROM network_binding_removals WHERE binding_id = ? AND credential_revision = ? AND status = 'pending'").get(id, revision);
        if (!(binding?.state === "active" && binding.credentialRevision === revision) && !owed) rmSync(join(folder, name), { force: true });
      }
    }
    if (readdirSync(folder).length === 0) rmdirSync(folder);
    this.db.prepare("UPDATE network_bindings SET credential_cleanup_pending = 0 WHERE id = ?").run(id);
  }

  /** The connector reached the hub as this binding. */
  recordContact(id: string, at: Date = this.now()): void {
    this.db.prepare("UPDATE network_bindings SET last_contact_at = ?, last_error = NULL, updated_at = ? WHERE id = ?")
      .run(at.toISOString(), at.toISOString(), id);
  }

  /** The connector couldn't reach the hub as this binding, or the hub answered with an error; the binding stays active.
   *  Control characters are replaced, since the text can come from the hub and `rig network status` prints it. */
  recordError(id: string, message: string): void {
    this.db.prepare("UPDATE network_bindings SET last_error = ?, updated_at = ? WHERE id = ?")
      .run(message.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").slice(0, 500), this.now().toISOString(), id);
  }

  /** The binding ends first, so no new work comes in even if the credential can't be removed; removal is tried on every
   *  call, including again on an already ended binding, until its credential is gone. `awaiting` keeps it listed with its
   *  account for its owner's Reconnect, so nothing is to be removed there; any other end ends that wait. */
  private end(ref: string, state: "disconnected" | "revoked", reason: string, awaiting = false): NetworkBinding {
    const binding = this.find(ref);
    if (!binding) throw new NetworkBindingError("binding_not_found", `No network binding or connected seat is named '${ref}'.`, 404);
    if (binding.state === "active") {
      this.db.transaction(() => {
        if (!awaiting) this.recordRemovalIntent(binding);
        this.db.prepare("UPDATE network_bindings SET state = ?, state_reason = ?, awaiting_reconnect_at = ?, credential_cleanup_pending = 1, updated_at = ? WHERE id = ? AND state = 'active'")
          .run(state, reason, awaiting ? this.now().toISOString() : null, this.now().toISOString(), binding.id);
      })();
    } else if (binding.awaitingReconnectAt && !awaiting) {
      this.db.prepare("UPDATE network_bindings SET awaiting_reconnect_at = NULL, state_reason = ?, updated_at = ? WHERE id = ?").run(reason, this.now().toISOString(), binding.id);
    }
    try {
      this.removeCredential(binding.id);
    } catch (error) {
      // recordError cuts long text: the error code and what happens next go before the path, which the system error can repeat.
      const { code, message } = error as NodeJS.ErrnoException;
      // A disconnect would end the wait for its owner's Reconnect; the connector's sweep retries the removal either way.
      const ended = this.get(binding.id)!;
      const next = ended.awaitingReconnectAt ? "It still waits for its owner's Reconnect, and OpenRig retries the removal by itself."
        : `Run \`rig network disconnect ${binding.id}\` again to retry.`;
      throw new NetworkBindingError("credential_cleanup_failed",
        `${binding.id} is ${ended.state}, but its credential couldn't be removed${code ? ` (${code})` : ""}. ${next} The credential is at ${networkCredentialFile(this.home, binding.id)} (${message}).`, 500);
    }
    return this.get(binding.id)!;
  }

  /** Removes the credential folders whose binding isn't active: one a stop left between the credential write and its
   *  row, or one whose removal failed when its binding ended. Other names under the folder are left alone. */
  sweepCredentials(): { removed: string[]; failed: string[] } {
    const swept = { removed: [] as string[], failed: [] as string[] };
    for (const removal of this.pendingProviderRemovals()) {
      const binding = this.get(removal.bindingId);
      if (binding && binding.credentialRevision === removal.credentialRevision) this.recordRemovalIntent(binding);
    }
    let names: string[];
    try { names = readdirSync(join(this.home, "network-secrets")); } catch { return swept; }
    for (const name of names.sort()) {
      // An installation key whose enrollment ended (or whose row is gone) is no longer used: its folder goes too.
      if (/^neti-[0-9a-f]{20}$/.test(name)) {
        const live = this.db.prepare("SELECT 1 FROM network_installations WHERE id = ? AND ended_at IS NULL").get(name);
        if (!live) {
          try { rmSync(join(this.home, "network-secrets", name), { recursive: true, force: true }); swept.removed.push(name); } catch { swept.failed.push(name); }
        }
        continue;
      }
      if (!/^netb-[0-9a-f]{20}$/.test(name)) continue;
      if (this.get(name)?.state !== "active") this.db.prepare("UPDATE network_bindings SET credential_cleanup_pending = 1 WHERE id = ?").run(name);
      try { this.sweepSecretFiles(name); if (this.get(name)?.state !== "active") swept.removed.push(name); } catch { swept.failed.push(name); }
    }
    return swept;
  }

  private removeCredential(id: string): void {
    this.sweepSecretFiles(id);
  }
}
