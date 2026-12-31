import { readHostHeaders } from "@openrig/daemon/host-headers";
import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { getDefaultOpenRigPath, getOpenRigHome } from "./openrig-compat.js";
import { VIRTUAL_DOMAIN_TOKENS } from "./session-name.js";
import type { FailedStep } from "./cross-host-types.js";
import { DaemonClient, DaemonHttpRefusalError, RemoteOutcomeUnconfirmedError, headersFileFor, operatorAuthHeaders } from "./client.js";

export type { FailedStep };

// Only reading and writing hosts.yaml need yaml (~70 modules): it is required on that first use, so a
// caller that only validates an entry (a seat's origin check, on each of its commands) never loads it.
const yaml = (): typeof import("yaml") => createRequire(import.meta.url)("yaml") as typeof import("yaml");

export interface RemoteBearerResolution {
  ok: true;
  /** Absent for an anonymous (URL-only) host — a tokenless daemon, no
   *  Authorization header is sent. Present when bearer_env/bearer_file resolves. */
  token?: string;
}

export interface RemoteBearerFailure {
  ok: false;
  failedStep: FailedStep;
  error: string;
}

export function resolveRemoteBearer(host: HttpHostEntry): RemoteBearerResolution | RemoteBearerFailure {
  if (host.bearer_env) {
    const token = process.env[host.bearer_env]?.trim();
    if (token) return { ok: true, token };
    return { ok: false, failedStep: "permission-gate", error: `bearer env var ${host.bearer_env} is not set or empty for host ${host.id}` };
  }
  if (host.bearer_file) {
    try {
      const token = readFileSync(host.bearer_file, "utf-8").trim();
      if (token) return { ok: true, token };
      return { ok: false, failedStep: "permission-gate", error: `bearer file ${host.bearer_file} is empty for host ${host.id}` };
    } catch {
      return { ok: false, failedStep: "permission-gate", error: `bearer file ${host.bearer_file} not readable for host ${host.id}` };
    }
  }
  // No bearer configured is now a VALID anonymous host — a tokenless daemon
  // (host+VM are one founder-owned trust domain; the mesh is the auth
  // boundary). No token means no Authorization header downstream. A
  // configured-but-unresolvable pointer still fails above (fail-closed).
  return { ok: true };
}

/** Build the Authorization header for a resolved remote bearer. An anonymous
 *  (URL-only) host resolves to no token → no header (tokenless daemon). */
export function bearerAuthHeaders(token: string | undefined): Record<string, string> {
  return token ? { Authorization: `Bearer ${token}` } : {};
}

/** Everything a request to this host carries besides its own content: its bearer (if any) and the extra headers its
 *  headers_file names (if any), read now. `extra` says the second applies, so the caller doesn't follow a redirect: it
 *  would carry those headers to another address. A configured pointer that doesn't resolve fails, naming only its path. */
export function hostRequestHeaders(host: HttpHostEntry): { ok: true; headers: Record<string, string>; extra: boolean } | RemoteBearerFailure {
  const bearer = resolveRemoteBearer(host);
  if (!bearer.ok) return bearer;
  const extra = readHostHeaders(host);
  if (!extra.ok) return { ok: false, failedStep: "permission-gate", error: extra.detail };
  return { ok: true, headers: { ...bearerAuthHeaders(bearer.token), ...extra.headers }, extra: Object.keys(extra.headers).length > 0 };
}

export function classifyHttpFailedStep(status: number, body?: { error?: string }): FailedStep {
  if (status >= 200 && status < 300) return "none";
  if (status === 401 || status === 403) return "permission-gate";
  if (status >= 400 && status < 600) return "remote-command-failed";
  return "remote-daemon-unreachable";
}

export function classifyHttpError(err: unknown): FailedStep {
  if (err instanceof DaemonHttpRefusalError) return classifyHttpFailedStep(err.status);
  // 202 unconfirmed from a remote (client.ts): it may have arrived, so the outcome is unknown, never "unreachable".
  if (err instanceof RemoteOutcomeUnconfirmedError) return "remote-outcome-unknown";
  return "remote-daemon-unreachable";
}

export interface SshHostEntry {
  id: string;
  /**
   * The observed, immutable self-id of the host this entry points at — the JOIN KEY.
   *
   * `id` is MY label for that machine; `hostId` is what that machine calls itself and stamps into
   * every envelope it sends. Optional because every entry that exists today predates the field:
   * absent means "never learned", which resolves exactly as it does now. Nothing populates this
   * automatically in this slice.
   */
  hostId?: string;
  transport: "ssh";
  target: string;
  user?: string;
  /** #3269: this host's queue rows are staged on this side for it to pull, never pushed to `target`. */
  queue_delivery?: "pull";
  /** #3269: `rig queue pull` on this side pulls the queue rows the host at `target` staged for this one. */
  queue_pull?: true;
  /** #3269: the receiver name this side pulls as on that host (default: this host's self id). Needs queue_pull. */
  queue_pull_as?: string;
  /** #5755: the installation on that machine its commands use: its home (OPENRIG_HOME there), its CLI in place of the `rig`
   *  the login PATH finds, and its daemon's address (OPENRIG_URL there). Absent: the login shell's own, as before. */
  remote_home?: string;
  remote_cli?: string;
  remote_url?: string;
  notes?: string;
}

export interface HttpHostEntry {
  id: string;
  /** The observed self-id of the host this entry points at — the join key. See SshHostEntry.hostId. */
  hostId?: string;
  transport: "http";
  url: string;
  bearer_env?: string;
  bearer_file?: string;
  /** A private file of extra request headers for this host only (`Name: value` lines, such as an access gateway's
   *  service token), read at call time and sent on every request to `url`, never to another origin. */
  headers_file?: string;
  /** #3269: this host's queue rows are staged on this side for it to pull, never pushed to `url`. */
  queue_delivery?: "pull";
  /** #3269: `rig queue pull` fetches this side's rows from that host over `url`, with this entry's bearer (a paired
   *  machine's operator token) and headers. */
  queue_pull?: true;
  /** #3269: the receiver name this side pulls as on that host (default: this host's self id). Needs queue_pull. */
  queue_pull_as?: string;
  /** typing_off: seats on that machine whose input this daemon's relay doesn't send (`member@rig`). See typingOffList. */
  typing_off?: string[];
  notes?: string;
}

export type HostEntry = SshHostEntry | HttpHostEntry;

/** A host that receives queue rows by pulling them (#3269): no address, because it is never called. */
export interface PullReceiverEntry {
  id: string;
  /** The observed self-id of the receiving host (the join key). See SshHostEntry.hostId. */
  hostId?: string;
  queue_delivery: "pull";
  notes?: string;
}

/** A machine with no route in that dials its home daemon and holds a channel there (the daemon's reverse-channel.ts). Never called,
 *  so it has no address; its bearer is the pairing token, which the home sends with each request over that channel. The daemon's
 *  reader twin holds the same shape (hosts-registry-reader.ts ReverseHostEntry). */
export interface ReverseHostEntry {
  id: string;
  hostId?: string;
  transport: "reverse";
  bearer_env?: string;
  bearer_file?: string;
  /** Extra request headers for what this home sends it over the channel (a door's Openrig-Door-Pass), read per request. */
  headers_file?: string;
  /** typing_off: seats on that machine whose input this daemon's relay doesn't send (`member@rig`). See typingOffList. */
  typing_off?: string[];
  notes?: string;
}

/** Any entry hosts.yaml holds: a transport entry, an address-less pull receiver, or a machine that dials in. */
export type RegistryEntry = HostEntry | PullReceiverEntry | ReverseHostEntry;

export interface HostRegistry {
  hosts: HostEntry[];
  /** `transport: reverse` entries, in file order. Kept out of `hosts`; resolveHost reaches one through the local daemon. */
  reverseHosts?: ReverseHostEntry[];
  /** #3269: address-less `queue_delivery: pull` entries, in file order. Kept out of `hosts` so no
   *  transport consumer ever sees an entry it cannot call. The validator always sets it; optional so
   *  a registry literal of transport entries alone still type-checks. */
  pullReceivers?: PullReceiverEntry[];
}

export type HostRegistryLoadResult =
  | { ok: true; registry: HostRegistry }
  /** `missing` is set only when the file is known to be absent (ENOENT): this machine declares no hosts. Any other
   *  failure (permission, a read or parse error, an invalid entry) leaves it unset, so the registry's state is unknown. */
  | { ok: false; error: string; missing?: true };

export type HostResolution =
  | { ok: true; host: HostEntry }
  | { ok: false; error: string };

// OPR.0.4.6.MH1 FR-7 — reserved host ids (the cheap collision guard,
// arch rail 4): `kernel` and `host` are lexically claimed by the
// human-seat regex family (`@(kernel|host)$` — a host id reusing them
// would make host-qualified surfaces ambiguous with human-seat
// classification), and `local` is the shipped LOCAL_HOST_ID constant
// (a registered remote named "local" would shadow the local host in
// every selection/fan-out surface). Rejected at add/pair AND surfaced
// as a load-time finding on pre-existing files (fail loud, never
// silent). Mirrored verbatim in the daemon reader twin (parity test).
//
// M1 A1 — the virtual-domain tokens (VIRTUAL_DOMAIN_TOKENS, the A2 closed set = ONE
// source of truth) join the reserved host ids: a host registered `external` would make
// the `<local>@external` virtual-domain classification ambiguous (X@Y@external). The
// rig-name mint gate reserves the SAME tokens for the rig namespace (rigspec-preflight).
export const RESERVED_HOST_IDS = new Set(["kernel", "host", "local", ...VIRTUAL_DOMAIN_TOKENS]);

const KNOWN_TRANSPORTS = new Set(["ssh", "http"]);

/** #3269: the address keys a pull receiver refuses: it is never called, so an address belongs on an ssh or http entry. */
const PULL_RECEIVER_ADDRESS_FIELDS = ["target", "url", "user", "bearer_env", "bearer_file"] as const;

/** #3269: the pull runs over ssh, or over http with the entry's bearer (a paired machine's operator token), so only an
 *  ssh or http entry may opt into pulling from its host. */
const PULL_SOURCE_QUEUE_FIELDS = ["queue_pull", "queue_pull_as"] as const;

/** #5755: the settings that name the installation an ssh entry's commands use on that machine. Only an ssh entry runs a CLI
 *  there, so no other entry takes them. */
const REMOTE_INSTALLATION_FIELDS = ["remote_home", "remote_cli", "remote_url"] as const;

/** #5755: whether `url` is a daemon origin the CLI there reaches unchanged. Its status step sends the API requests of an http
 *  address to its host and port (7433 when it names none, and :80 reads as none) and those of an https address to its origin,
 *  so only an http origin with a port other than 80, or an https origin with or without a port, is taken, with at most one
 *  root slash (which the executor leaves out). A path, query, fragment, credentials or port 0 are never taken, so no part of
 *  what the operator wrote is dropped later. Nor is a backslash: the URL reader turns it into a slash, so after the port it
 *  would give the health probe a doubled slash. Mirrored in the daemon reader twin. */
function isReachableDaemonOrigin(url: unknown): url is string {
  if (typeof url !== "string" || !/^https?:\/\/[^/?#\\\s\x00-\x1f\x7f]+\/?$/.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "") return false;
  if (parsed.port === "0") return false;
  return parsed.protocol === "https:" || (parsed.protocol === "http:" && parsed.port !== "");
}

/** #5755: an ssh entry's remote installation settings. They are data, never a command: the home and the CLI are absolute
 *  paths, the address is a daemon origin (isReachableDaemonOrigin), and none holds a control character. The executor passes
 *  each as one quoted word (cross-host-executor.ts). Mirrored in the daemon reader twin. */
function remoteInstallationFields(entry: Record<string, unknown>, prefix: string):
  { ok: true; fields: { remote_home?: string; remote_cli?: string; remote_url?: string } } | { ok: false; error: string } {
  const fields: { remote_home?: string; remote_cli?: string; remote_url?: string } = {};
  for (const key of ["remote_home", "remote_cli"] as const) {
    const value = entry[key];
    if (value === undefined) continue;
    if (typeof value !== "string" || !value.startsWith("/") || /[\x00-\x1f\x7f]/.test(value)) {
      return { ok: false, error: `${prefix}.${key}: optional, but if present must be an absolute path on that machine, with no control characters` };
    }
    fields[key] = value;
  }
  const url = entry["remote_url"];
  if (url !== undefined) {
    if (!isReachableDaemonOrigin(url)) {
      return { ok: false, error: `${prefix}.remote_url: optional, but if present must be the origin of that machine's daemon, as rig reaches it unchanged: http://<host>:<port> with a port other than 80, or https://<host> with an optional port, and at most one slash after it (no path, query, fragment, credentials or spaces)` };
    }
    fields.remote_url = url;
  }
  return { ok: true, fields };
}

/** #3269: an ssh or http entry's queue_pull and queue_pull_as, checked alike: `queue_pull: false` says the same as no key,
 *  so it is dropped rather than written back, and queue_pull_as names this host on the sender, so it earns a host id's
 *  rules. */
function queuePullFields(entry: Record<string, unknown>, prefix: string):
  { ok: true; fields: { queue_pull?: true; queue_pull_as?: string } } | { ok: false; error: string } {
  const queuePull = entry["queue_pull"];
  if (queuePull !== undefined && typeof queuePull !== "boolean") {
    return { ok: false, error: `${prefix}.queue_pull: optional, but if present must be true or false` };
  }
  const queuePullAs = entry["queue_pull_as"];
  if (queuePullAs !== undefined) {
    if (queuePull !== true) {
      return { ok: false, error: `${prefix}.queue_pull_as: needs queue_pull: true (it names this host on that host for the pull)` };
    }
    if (typeof queuePullAs !== "string" || queuePullAs.trim() === "") {
      return { ok: false, error: `${prefix}.queue_pull_as: optional, but if present must be a non-empty string` };
    }
    if (RESERVED_HOST_IDS.has(queuePullAs)) {
      return {
        ok: false,
        error: `${prefix}.queue_pull_as: '${queuePullAs}' is a reserved host id (reserved set: ${[...RESERVED_HOST_IDS].sort().join(", ")}). It names this host as a pull receiver, so it can never be one of these.`,
      };
    }
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(queuePullAs)) {
      return {
        ok: false,
        error: `${prefix}.queue_pull_as: '${queuePullAs}' is not a valid host id. Allowed: letters, digits, dot, underscore, dash (starting with a letter or digit).`,
      };
    }
  }
  return { ok: true, fields: { ...(queuePull === true ? { queue_pull: true as const } : {}), ...(queuePullAs !== undefined ? { queue_pull_as: queuePullAs as string } : {}) } };
}

export function defaultHostRegistryPath(): string {
  return getDefaultOpenRigPath("hosts.yaml");
}

/**
 * Load and validate the host registry from disk. v0 file shape:
 *
 *     hosts:
 *       - id: remote-dev
 *         transport: ssh
 *         target: remote-dev.local
 *         user: your-username  # optional
 *         notes: "Tart VM"     # optional
 *       - id: laptop           # #3269: a pull receiver (no transport, no address)
 *         queue_delivery: pull
 *
 * #3269 queue delivery by pull: `queue_delivery: pull` on any entry stages that
 * host's queue rows here for it to pull; `queue_pull: true` (+ optional
 * `queue_pull_as`) on an ssh entry makes `rig queue pull` fetch from that host.
 *
 * Operator-managed; v0 does NOT auto-write or auto-modify this file. A missing
 * file returns a clear error pointing at the canonical path.
 */
export function loadHostRegistry(path: string = defaultHostRegistryPath()): HostRegistryLoadResult {
  if (!existsSync(path)) {
    return {
      ok: false,
      error: `host registry not found at ${path}. Create it with a 'hosts:' array; transport: ssh (target + user) or http (url; optional bearer_env or bearer_file — omit both for a tokenless daemon), or no transport with queue_delivery: pull for a host that receives queue rows by pull.`,
      ...(registryFileMissing(path) ? { missing: true as const } : {}),
    };
  }
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (err) {
    return { ok: false, error: `failed to read host registry at ${path}: ${(err as Error).message}` };
  }
  let parsed: unknown;
  try {
    parsed = yaml().parse(raw);
  } catch (err) {
    return { ok: false, error: `failed to parse host registry YAML at ${path}: ${(err as Error).message}` };
  }
  return validateHostRegistry(parsed, path);
}

/** `existsSync` is false for any failed check, a permission error included; only ENOENT on the path itself says the
 *  file is absent. A dangling link or an unreadable directory isn't proof, so it reads as unknown. */
function registryFileMissing(path: string): boolean {
  try {
    lstatSync(path);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** typing_off: the seats on that machine whose input this daemon's relay doesn't send, as that machine names them
 *  (`member@rig`). An operator's choice for this relay only: that machine isn't told and doesn't enforce it. */
function typingOffList(entry: Record<string, unknown>, prefix: string): { ok: true; value?: string[] } | { ok: false; error: string } {
  const raw = entry["typing_off"];
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw) || raw.some((s) => typeof s !== "string" || s.trim() === "")) {
    return { ok: false, error: `${prefix}.typing_off: must be a list of that machine's seat names (member@rig)` };
  }
  return { ok: true, value: [...new Set((raw as string[]).map((s) => s.trim()))] };
}

export function validateHostRegistry(parsed: unknown, sourcePath: string): HostRegistryLoadResult {
  if (parsed === null || typeof parsed !== "object") {
    return { ok: false, error: `host registry at ${sourcePath} must be a YAML object with a 'hosts' array` };
  }
  const obj = parsed as Record<string, unknown>;
  const hosts = obj["hosts"];
  if (!Array.isArray(hosts)) {
    return { ok: false, error: `host registry at ${sourcePath}: 'hosts' must be an array` };
  }

  const seenIds = new Set<string>();
  const validated: HostEntry[] = [];
  const pullReceivers: PullReceiverEntry[] = [];
  const reverseHosts: ReverseHostEntry[] = [];
  for (let i = 0; i < hosts.length; i++) {
    const raw = hosts[i];
    const prefix = `host registry at ${sourcePath}: hosts[${i}]`;
    if (raw === null || typeof raw !== "object") {
      return { ok: false, error: `${prefix}: must be an object with id/transport/target` };
    }
    const entry = raw as Record<string, unknown>;
    const id = entry["id"];
    if (typeof id !== "string" || id.trim() === "") {
      return { ok: false, error: `${prefix}.id: required non-empty string` };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `${prefix}.id: duplicate host id '${id}' (each host id must be unique within the registry)` };
    }
    if (RESERVED_HOST_IDS.has(id)) {
      return {
        ok: false,
        error: `${prefix}.id: '${id}' is a reserved host id (reserved set: ${[...RESERVED_HOST_IDS].sort().join(", ")}). 'kernel' and 'host' collide with human-seat session classification (@kernel/@host), and 'local' is the local host itself — pick a different id.`,
      };
    }
    // OPR.0.4.6.MH1 rev1-r2 B1 — host ids name FILES (the pair verb's
    // bearer_file path embeds the id) and render in tables: path-bearing
    // ids are rejected at the registry door, same home as reserved ids.
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id)) {
      return {
        ok: false,
        error: `${prefix}.id: '${id}' is not a valid host id — allowed: letters, digits, dot, underscore, dash (starting with a letter or digit). Host ids name credential files; path characters are not allowed.`,
      };
    }
    seenIds.add(id);
    // #3269: `queue_delivery: pull` stages this host's queue rows here for it to pull. With no
    // transport the entry is a pull receiver: no address, because nothing ever calls it.
    const queueDelivery = entry["queue_delivery"];
    if (queueDelivery !== undefined && queueDelivery !== "pull") {
      return { ok: false, error: `${prefix}.queue_delivery: optional, but if present must be "pull" (got ${JSON.stringify(queueDelivery)})` };
    }
    const transport = entry["transport"];
    const isPullReceiver = transport === undefined && queueDelivery === "pull";
    const isReverse = transport === "reverse";
    if (!isPullReceiver && !isReverse && (typeof transport !== "string" || !KNOWN_TRANSPORTS.has(transport))) {
      return {
        ok: false,
        error: `${prefix}.transport: must be one of ${[...KNOWN_TRANSPORTS].sort().join(", ")} (got ${JSON.stringify(transport)})${transport === undefined ? "; a host that receives queue rows by pull has no transport and sets queue_delivery: pull instead" : ""}`,
      };
    }
    const notes = entry["notes"];
    if (notes !== undefined && typeof notes !== "string") {
      return { ok: false, error: `${prefix}.notes: optional, but if present must be a string` };
    }
    // The join key is an id like any other, so it earns the SAME rules `id` already has — it can
    // reach a table and a path just as easily. The generated `host-XXXXXXXX` form passes them.
    const hostId = entry["hostId"];
    if (hostId !== undefined) {
      if (typeof hostId !== "string" || hostId.trim() === "") {
        return { ok: false, error: `${prefix}.hostId: optional, but if present must be a non-empty string` };
      }
      if (RESERVED_HOST_IDS.has(hostId)) {
        return {
          ok: false,
          error: `${prefix}.hostId: '${hostId}' is a reserved host id (reserved set: ${[...RESERVED_HOST_IDS].sort().join(", ")}) — a join key names a real machine's own identity and can never be one of these.`,
        };
      }
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(hostId)) {
        return {
          ok: false,
          error: `${prefix}.hostId: '${hostId}' is not a valid host id — allowed: letters, digits, dot, underscore, dash (starting with a letter or digit).`,
        };
      }
    }

    if (transport !== "ssh") {
      for (const key of REMOTE_INSTALLATION_FIELDS) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: only an ssh entry runs a CLI on that machine, so only an ssh entry takes ${key}` };
        }
      }
    }
    if (isReverse) {
      // A machine that dials in is never called, so it takes no address; its one bearer is the pairing token (the daemon's twin).
      for (const key of ["target", "url", "user", "queue_delivery", "queue_pull", "queue_pull_as"] as const) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: a reverse host dials its home daemon and is never called, so it takes no ${key}` };
        }
      }
      const bearerEnv = entry["bearer_env"];
      const bearerFile = entry["bearer_file"];
      if ((bearerEnv === undefined) === (bearerFile === undefined)) {
        return { ok: false, error: `${prefix}: a reverse host needs exactly one of bearer_env or bearer_file (its pairing token)` };
      }
      const value = bearerEnv ?? bearerFile;
      if (typeof value !== "string" || value.trim() === "") {
        return { ok: false, error: `${prefix}.${bearerEnv !== undefined ? "bearer_env" : "bearer_file"}: must be a non-empty string` };
      }
      // Extra headers for the requests this home sends it over its channel (a door in front of that machine's daemon, which admits a
      // request carrying its Openrig-Door-Pass): the file is read per request, as for an http host; never an address.
      const reverseHeadersFile = entry["headers_file"];
      if (reverseHeadersFile !== undefined && (typeof reverseHeadersFile !== "string" || reverseHeadersFile.trim() === "")) {
        return { ok: false, error: `${prefix}.headers_file: must be a non-empty file path` };
      }
      const reverseTypingOff = typingOffList(entry, prefix);
      if (!reverseTypingOff.ok) return reverseTypingOff;
      reverseHosts.push({
        id,
        ...(hostId !== undefined ? { hostId: hostId as string } : {}),
        transport: "reverse",
        ...(bearerEnv !== undefined ? { bearer_env: bearerEnv as string } : { bearer_file: bearerFile as string }),
        ...(reverseHeadersFile !== undefined ? { headers_file: reverseHeadersFile as string } : {}),
        ...(reverseTypingOff.value ? { typing_off: reverseTypingOff.value } : {}),
        ...(notes !== undefined ? { notes: notes as string } : {}),
      });
      continue;
    }
    if (isPullReceiver) {
      for (const key of PULL_RECEIVER_ADDRESS_FIELDS) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: a pull receiver (queue_delivery: pull, no transport) has no address, because it is never called. An address belongs on an ssh or http entry.` };
        }
      }
    }
    if (transport !== "ssh" && transport !== "http") {
      for (const key of PULL_SOURCE_QUEUE_FIELDS) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: only an ssh or http entry can pull queue rows from its host (the pull runs over ssh, or over http with the entry's bearer)` };
        }
      }
    }
    if (isPullReceiver) {
      pullReceivers.push({
        id,
        ...(hostId !== undefined ? { hostId: hostId as string } : {}),
        queue_delivery: "pull",
        ...(notes !== undefined ? { notes: notes as string } : {}),
      });
    } else if (transport === "ssh") {
      const target = entry["target"];
      if (typeof target !== "string" || target.trim() === "") {
        return { ok: false, error: `${prefix}.target: required non-empty string (an ssh target)` };
      }
      const user = entry["user"];
      if (user !== undefined && (typeof user !== "string" || user.trim() === "")) {
        return { ok: false, error: `${prefix}.user: optional, but if present must be a non-empty string` };
      }
      const pull = queuePullFields(entry, prefix);
      if (!pull.ok) return pull;
      const installation = remoteInstallationFields(entry, prefix);
      if (!installation.ok) return installation;
      validated.push({
        id,
        ...(hostId !== undefined ? { hostId: hostId as string } : {}),
        transport: "ssh",
        target,
        ...(user !== undefined ? { user: user as string } : {}),
        ...(queueDelivery !== undefined ? { queue_delivery: "pull" as const } : {}),
        ...pull.fields,
        ...installation.fields,
        ...(notes !== undefined ? { notes: notes as string } : {}),
      });
    } else if (transport === "http") {
      const url = entry["url"];
      if (typeof url !== "string" || url.trim() === "") {
        return { ok: false, error: `${prefix}.url: required non-empty string (the remote daemon's base URL)` };
      }
      const bearerEnv = entry["bearer_env"];
      const bearerFile = entry["bearer_file"];
      const hasEnv = bearerEnv !== undefined;
      const hasFile = bearerFile !== undefined;
      // bearer_env / bearer_file are OPTIONAL: omit both for an
      // anonymous/tokenless daemon (no Authorization sent). At most one may
      // be set — never both.
      if (hasEnv && hasFile) {
        return { ok: false, error: `${prefix}: specify at most one of bearer_env or bearer_file, not both (omit both for an anonymous/tokenless daemon)` };
      }
      if (hasEnv && (typeof bearerEnv !== "string" || bearerEnv.trim() === "")) {
        return { ok: false, error: `${prefix}.bearer_env: must be a non-empty env var name` };
      }
      if (hasFile && (typeof bearerFile !== "string" || bearerFile.trim() === "")) {
        return { ok: false, error: `${prefix}.bearer_file: must be a non-empty file path` };
      }
      const headersFile = entry["headers_file"];
      if (headersFile !== undefined && (typeof headersFile !== "string" || headersFile.trim() === "")) {
        return { ok: false, error: `${prefix}.headers_file: must be a non-empty file path` };
      }
      const typingOff = typingOffList(entry, prefix);
      if (!typingOff.ok) return typingOff;
      const pull = queuePullFields(entry, prefix);
      if (!pull.ok) return pull;
      validated.push({
        id,
        ...(hostId !== undefined ? { hostId: hostId as string } : {}),
        transport: "http",
        url: url as string,
        ...(hasEnv ? { bearer_env: bearerEnv as string } : {}),
        ...(hasFile ? { bearer_file: bearerFile as string } : {}),
        ...(headersFile !== undefined ? { headers_file: headersFile as string } : {}),
        ...(typingOff.value ? { typing_off: typingOff.value } : {}),
        ...(queueDelivery !== undefined ? { queue_delivery: "pull" as const } : {}),
        ...pull.fields,
        ...(notes !== undefined ? { notes: notes as string } : {}),
      });
    }
  }
  return { ok: true, registry: { hosts: validated, pullReceivers, ...(reverseHosts.length > 0 ? { reverseHosts } : {}) } };
}

/** A directory-only machine's `/api/hosts` id: `directory:<machine id>`. A colon is never in a registry id, so it can't be
 *  taken for an alias; resolving it says what it is, never that the machine is gone. Mirrored in the daemon/CLI twin. */
export const DIRECTORY_HOST_PREFIX = "directory:";
export function directoryHostRefusal(id: string): string {
  return `'${id}' is listed in the network's directory, but this machine has no route to it yet. Pair or link it here to act on it.`;
}

/**
 * Resolve a host id against a loaded registry. Unknown id returns an error
 * naming the requested id and listing up to 10 known ids for discoverability.
 */
export function hostDisplayTarget(host: HostEntry): string {
  return host.transport === "ssh" ? host.target : host.url;
}

export function resolveHost(
  registry: HostRegistry,
  id: string,
  learnedBindings?: Record<string, { hostId: string }>,
): HostResolution {
  if (id.startsWith(DIRECTORY_HOST_PREFIX)) return { ok: false, error: directoryHostRefusal(id) };
  // alias -> id -> transport. The human alias is the intentional handle, so an `id` match is tried
  // across the WHOLE registry before any join key — that tiebreak is defined rather than accidental,
  // even though a collision with a random self-id is near-impossible. A registry-declared `hostId`
  // outranks a sidecar-learned binding for the same reason: the operator wrote it down.
  // Reverse entries take part at every step, so an id is never shadowed by another entry's join key.
  // A machine that dials in has no address of its own: every --host verb reaches it through this machine's own daemon, which sends
  // the request over that machine's channel with the pairing token (the daemon's /api/hosts/<id>/via/<path>). The request to this
  // daemon carries this daemon's own operator bearer, as every local write does.
  const reverseHosts = registry.reverseHosts ?? [];
  const pick = (test: (h: { id: string; hostId?: string }) => boolean): HostResolution | undefined => {
    const direct = registry.hosts.find(test);
    if (direct) return { ok: true, host: direct };
    const reverse = reverseHosts.find(test);
    return reverse ? { ok: true, host: reverseViaLocalDaemon(reverse) } : undefined;
  };
  const found = pick((h) => h.id === id)
    ?? pick((h) => h.hostId === id)
    ?? (learnedBindings ? pick((h) => learnedBindings[h.id]?.hostId === id) : undefined);
  if (found) return found;
  const allIds = selectableHostEntries(registry).map((h) => h.id);
  const knownIds = allIds.slice(0, 10);
  const idsHint = knownIds.length > 0
    ? ` Known host ids: ${knownIds.join(", ")}${allIds.length > knownIds.length ? ` (+${allIds.length - knownIds.length} more)` : ""}.`
    : " (registry is empty)";
  return {
    ok: false,
    error: `unknown host id '${id}'.${idsHint}`,
  };
}

/** Direct transport entries plus dial-home (`transport: reverse`) entries (excludes address-less pull receivers). */
export function selectableHostEntries(registry: HostRegistry): Array<HostEntry | ReverseHostEntry> {
  return [...registry.hosts, ...(registry.reverseHosts ?? [])];
}

/** The http entry a reverse host resolves to: this machine's own daemon's relay for it. */
export function reverseViaLocalDaemon(reverse: ReverseHostEntry, localBaseUrl: string = new DaemonClient().baseUrl): HttpHostEntry {
  // Use the same own-daemon credential as a local operator call, keeping only its pointer in the projected entry.
  const localAuth = operatorAuthHeaders();
  const bearer = !localAuth.Authorization ? {}
    : process.env.OPENRIG_AUTH_BEARER_TOKEN?.trim() ? { bearer_env: "OPENRIG_AUTH_BEARER_TOKEN" }
    : process.env.OPENRIG_TERMINAL_BEARER_TOKEN?.trim() ? { bearer_env: "OPENRIG_TERMINAL_BEARER_TOKEN" }
    : { bearer_file: join(getOpenRigHome(), "terminal-token") };
  return {
    id: reverse.id,
    ...(reverse.hostId !== undefined ? { hostId: reverse.hostId } : {}),
    transport: "http",
    url: `${localBaseUrl.replace(/\/+$/, "")}/api/hosts/${encodeURIComponent(reverse.id)}/via`,
    ...bearer,
    // This machine's own daemon behind its sign-in door (OPENRIG_URL names the door): the first hop carries OPENRIG_HEADERS_FILE's pass,
    // exactly as every other local call does (headersFileFor: only for that same origin), read per request. The machine at the far end
    // gets its own door's pass from the home's entry (the daemon's via route), never this one.
    ...(headersFileFor(localBaseUrl) ? { headers_file: headersFileFor(localBaseUrl) } : {}),
    ...(reverse.notes !== undefined ? { notes: reverse.notes } : {}),
  };
}

/** True for a machine that dials its home daemon (`transport: reverse`). */
export function isReverseEntry(entry: RegistryEntry): entry is ReverseHostEntry {
  return "transport" in entry && entry.transport === "reverse";
}

/** #3269: true for an address-less pull receiver, false for an ssh or http entry. */
export function isPullReceiverEntry(entry: RegistryEntry): entry is PullReceiverEntry {
  return !("transport" in entry);
}

/** #3269: every entry in the order a rewrite writes it back: transport entries, then pull receivers. */
export function allRegistryEntries(registry: HostRegistry): RegistryEntry[] {
  // Reverse entries too, so a rewrite (`rig host add/edit/remove`) keeps them and an id they hold is taken.
  return [...registry.hosts, ...(registry.pullReceivers ?? []), ...(registry.reverseHosts ?? [])];
}

/** #3269: the registry entry a queue destination host token names when that host receives queue rows by pull.
 *  Matches id, then hostId, across pull receivers and hosts with queue_delivery: "pull". null when the token
 *  names no such entry (an ordinary entry or an unknown id). */
export function resolvePullReceiver(
  registry: HostRegistry,
  token: string,
): { id: string; hostId?: string; entry: PullReceiverEntry | HostEntry } | null {
  // resolveHost's order: an `id` match across every entry before any join key. The first match decides,
  // so a token that names an ordinary entry stays that entry's and is never staged for a pull.
  const all = allRegistryEntries(registry);
  const match = all.find((e) => e.id === token) ?? all.find((e) => e.hostId === token);
  if (!match || isReverseEntry(match) || match.queue_delivery !== "pull") return null;
  return { id: match.id, ...(match.hostId !== undefined ? { hostId: match.hostId } : {}), entry: match };
}

// ---------------------------------------------------------------------------
// OPR.0.4.4.13 FR-1 — the registry WRITE path (rig host add).
//
// ONE validation source: the candidate registry (existing entries + the new
// raw entry) is validated by the SAME validateHostRegistry the loader uses —
// add-time errors are load-time errors, verbatim (incl. duplicate ids,
// transport-appropriate fields, at-most-one-bearer — bearer optional for a
// tokenless daemon, never both). The standard path never
// hand-edits YAML; note: add REWRITES the file canonically (hand-authored
// comments are not preserved — hand-editing remains the path for exotica).
// ---------------------------------------------------------------------------

export type AddHostResult =
  | { ok: true; path: string; entry: RegistryEntry }
  | { ok: false; error: string };

/** OPR.0.4.6.MH1 (arch P3/P4): the CLI half of the ONE registry write
 *  contract — the daemon twin (packages/daemon/src/domain/hosts/
 *  hosts-registry-writer.ts) mirrors this verbatim, byte-parity-pinned by
 *  test. Concurrency ceiling (P4): atomic tmp+rename, whole-file
 *  LAST-WRITE-WINS on a concurrent add — one operator-scale registry
 *  file, NO locking machinery by design; a dropped concurrent entry
 *  re-converges by re-running the add. */
export function addHostEntry(rawEntry: Record<string, unknown>, path: string = defaultHostRegistryPath()): AddHostResult {
  // Load what exists; a MISSING file is a valid starting point for `add`
  // (the verb exists so operators never hand-create the YAML), but a present-
  // but-invalid file is a loud error — never silently clobber operator state.
  // #3269: pull receivers ride along with every rewrite; dropping them on an unrelated add would lose them.
  let existing: RegistryEntry[] = [];
  if (existsSync(path)) {
    const loaded = loadHostRegistry(path);
    if (!loaded.ok) {
      return { ok: false, error: `refusing to modify an invalid registry: ${loaded.error}` };
    }
    existing = allRegistryEntries(loaded.registry);
  }

  const candidate = { hosts: [...existing, rawEntry] };
  const validated = validateHostRegistry(candidate, path);
  if (!validated.ok) {
    return { ok: false, error: validated.error };
  }
  // Ids are unique across both lists, and the validator refused a non-string id, so this finds the new entry.
  const entry = allRegistryEntries(validated.registry).find((e) => e.id === rawEntry["id"])!;

  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = join(dirname(path), `.hosts.yaml.tmp-${process.pid}`);
    writeFileSync(tmp, yaml().stringify({ hosts: allRegistryEntries(validated.registry) }), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    return { ok: false, error: `failed to write host registry at ${path}: ${(err as Error).message}` };
  }
  return { ok: true, path, entry };
}

// ---------------------------------------------------------------------------
// OPR.0.4.6.MH1 FR-1 extension (issue #2128, maintainer boundary) — the
// edit/remove write paths, through the SAME ONE write contract as add:
// load-validate (a present-but-invalid registry is NEVER overwritten),
// candidate through validateHostRegistry (add-time errors are load-time
// errors, verbatim), atomic tmp+rename at 0600.
//
// Boundary pinned here: an edit keeps the host's id and transport FIXED;
// unknown fields fail loud with the allowed set (a typo'd flag must never
// silently no-op an edit); an empty string clears an OPTIONAL field (user,
// notes) — clearing is how a wrong value is dropped, while required fields
// (target, url) keep the validator's non-empty rule; remove deletes ONLY the
// registry entry (no credential files, no learned identity, no selection).
// #3269: queue_delivery, queue_pull and queue_pull_as clear the same way; a
// pull receiver edits its hostId and notes; every rewrite keeps the pull receivers
// (written after the transport entries).
//
// The daemon twin (packages/daemon/src/domain/hosts/hosts-registry-writer.ts)
// mirrors updateHostEntry/removeHostEntry verbatim; byte parity is pinned by
// packages/daemon/test/hosts-registry-parity.test.ts.
// ---------------------------------------------------------------------------

/** Fields an edit may touch, per transport (`pull`: an address-less pull receiver, #3269). id/transport never appear here. */
const EDITABLE_FIELDS: Record<"ssh" | "http" | "pull" | "reverse", readonly string[]> = {
  ssh: ["target", "user", "notes", "queue_delivery", "queue_pull", "queue_pull_as", "remote_home", "remote_cli", "remote_url"],
  http: ["url", "notes", "queue_delivery", "queue_pull", "queue_pull_as", "headers_file", "typing_off"],
  pull: ["hostId", "notes"],
  // A machine that dials in: its notes and its extra request headers (a door's pass); its credential changes by pairing again.
  reverse: ["notes", "headers_file", "typing_off"],
};

/** Optional editable fields an empty string CLEARS (drops the key). */
const CLEARABLE_FIELDS = new Set(["user", "notes", "hostId", "queue_delivery", "queue_pull", "queue_pull_as", "headers_file", "typing_off", "remote_home", "remote_cli", "remote_url"]);

export type UpdateHostResult =
  | { ok: true; path: string; entry: RegistryEntry; previous: RegistryEntry }
  | { ok: false; error: string };

export type RemoveHostResult =
  | { ok: true; path: string; entry: RegistryEntry }
  | { ok: false; error: string };

/** The write-path load: MISSING is an error here (nothing to edit/remove) with
 *  the loader's canonical message; INVALID is a loud refusal, never clobbered. */
function loadExistingForWrite(path: string): { ok: true; existing: RegistryEntry[] } | { ok: false; error: string } {
  const loaded = loadHostRegistry(path);
  if (loaded.ok) return { ok: true, existing: allRegistryEntries(loaded.registry) };
  const prefix = existsSync(path) ? "refusing to modify an invalid registry: " : "";
  return { ok: false, error: prefix + loaded.error };
}

/** Unknown-id error for a WRITE: names the id, lists known ids (resolveHost's shape). */
function unknownHostIdError(existing: RegistryEntry[], id: string): string {
  const knownIds = existing.map(h => h.id).slice(0, 10);
  const hint = knownIds.length > 0
    ? ` Known host ids: ${knownIds.join(", ")}${existing.length > knownIds.length ? ` (+${existing.length - knownIds.length} more)` : ""}.`
    : " (registry is empty)";
  return `unknown host id '${id}'.${hint}`;
}

/** The atomic registry write the write contract shares (tmp+rename, 0600). */
function writeRegistryFile(path: string, hosts: RegistryEntry[]): string | null {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = join(dirname(path), `.hosts.yaml.tmp-${process.pid}`);
    writeFileSync(tmp, yaml().stringify({ hosts }), { mode: 0o600 });
    renameSync(tmp, path);
    return null;
  } catch (err) {
    return `failed to write host registry at ${path}: ${(err as Error).message}`;
  }
}

/** Apply an edit to ONE entry: id/transport fixed, unknown fields refused,
 *  empty string clears an optional field, then the WHOLE registry validates. */
export function updateHostEntry(id: string, changes: Record<string, unknown>, path: string = defaultHostRegistryPath()): UpdateHostResult {
  const loaded = loadExistingForWrite(path);
  if (!loaded.ok) return loaded;
  const idx = loaded.existing.findIndex(h => h.id === id);
  if (idx === -1) return { ok: false, error: unknownHostIdError(loaded.existing, id) };
  const previous = loaded.existing[idx]!;

  if (changes["id"] !== undefined && changes["id"] !== id) {
    return { ok: false, error: `an edit keeps the host's id fixed — '${id}' cannot become '${String(changes["id"])}'` };
  }
  const kind = isPullReceiverEntry(previous) ? "pull" : previous.transport;
  if (changes["transport"] !== undefined) {
    return { ok: false, error: `an edit keeps the host's transport fixed — '${id}' stays '${kind}'` };
  }
  const allowed = EDITABLE_FIELDS[kind];
  const effective: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(changes)) {
    if (key === "id") continue; // an id echo naming the same host is a no-op
    if (!allowed.includes(key)) {
      return { ok: false, error: `field '${key}' is not editable on ${kind === "pull" ? "a pull receiver" : `an ${kind} host`} (editable fields: ${allowed.join(", ")})` };
    }
    effective[key] = value;
  }
  if (Object.keys(effective).length === 0) {
    return { ok: false, error: "no changes given" };
  }

  const updated = { ...previous } as Record<string, unknown>;
  for (const [key, value] of Object.entries(effective)) {
    if (CLEARABLE_FIELDS.has(key) && value === "") delete updated[key];
    else updated[key] = value;
  }
  const candidate = loaded.existing.map((h, i) => (i === idx ? updated : h));
  const validated = validateHostRegistry({ hosts: candidate }, path);
  if (!validated.ok) return { ok: false, error: validated.error };
  const entry = allRegistryEntries(validated.registry).find(h => h.id === id);
  if (!entry) return { ok: false, error: `host '${id}' did not survive validation` };
  const writeError = writeRegistryFile(path, allRegistryEntries(validated.registry));
  if (writeError) return { ok: false, error: writeError };
  return { ok: true, path, entry, previous };
}

/** Record that `rig host pair` wrote this token file as it is now: its marker (<file>.paired) names the sha256 of its bytes, the
 *  daemon's rule (paired-token.ts), so removing the host deletes the file and pairing it again starts clean. Throws when it can't be
 *  written. */
export function recordPairingTokenFile(tokenFile: string, bytes: Buffer = readFileSync(tokenFile)): void {
  // The bytes pairing WROTE when it has them (the daemon's rule, paired-token.ts): a file replaced between its write and this marker is
  // never recorded as pairing's.
  const marker = `${tokenFile}.paired`, tmp = `${marker}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, `${createHash("sha256").update(bytes).digest("hex")}\n`, { mode: 0o600, flag: "wx" });
  try { renameSync(tmp, marker); } catch (err) { rmSync(tmp, { force: true }); throw err; }
}

/** Undo pairing's own write: the token file only while it still holds exactly `bytes` (or, after a failed write, a part of them), and
 *  its marker only while it names them. Another writer's file in between stays. -> whether the token file was removed. */
export function undoPairingTokenFile(tokenFile: string, bytes: Buffer): boolean {
  let removed = false;
  try { const now = readFileSync(tokenFile); if (now.length <= bytes.length && bytes.subarray(0, now.length).equals(now)) { rmSync(tokenFile, { force: true }); removed = true; } } catch { /* gone or unreadable: left */ }
  try { if (readFileSync(`${tokenFile}.paired`, "utf8").trim() === createHash("sha256").update(bytes).digest("hex")) rmSync(`${tokenFile}.paired`, { force: true }); } catch { /* none */ }
  return removed;
}

/** Remove ONE entry — only the registry entry; nothing else is touched. */
/** The token file pairing wrote for a removed entry (secrets/host-<id>.token under this OpenRig home, or host-<id>+<8 hex>.token, which
 *  pairing writes beside a file it didn't write; only when it is that entry's own bearer_file), deleted so pairing the same machine
 *  again starts clean. The daemon's remove follows the same rule. Any other credential file stays. Returns null when the entry names
 *  no such file. */
export function removePairingTokenFile(entry: { id: string; bearer_file?: string }, home: string = getOpenRigHome()): { path: string; removed: boolean } | null {
  if (typeof entry.bearer_file !== "string") return null;
  // The daemon's rule (paired-token.ts): pairing's marker names the sha256 of the bytes it wrote, and only a file that still holds
  // them is pairing's. A file written by hand at that path, or put there in place of pairing's, stays.
  const secrets = join(home, "secrets"), name = basename(entry.bearer_file), beside = `host-${entry.id}+`;
  if (resolve(dirname(entry.bearer_file)) !== resolve(secrets)) return null;
  if (name !== `host-${entry.id}.token` && !(name.startsWith(beside) && /^[0-9a-f]{8}\.token$/.test(name.slice(beside.length)))) return null;
  const own = join(secrets, name);
  try {
    const recorded = readFileSync(`${own}.paired`, "utf8").trim();
    if (!/^[0-9a-f]{64}$/.test(recorded) || createHash("sha256").update(readFileSync(own)).digest("hex") !== recorded) return null;
  } catch { return null; }
  try { rmSync(own, { force: true }); rmSync(`${own}.paired`, { force: true }); return { path: own, removed: true }; } catch { return { path: own, removed: false }; }
}

export function removeHostEntry(id: string, path: string = defaultHostRegistryPath()): RemoveHostResult {
  const loaded = loadExistingForWrite(path);
  if (!loaded.ok) return loaded;
  const idx = loaded.existing.findIndex(h => h.id === id);
  if (idx === -1) return { ok: false, error: unknownHostIdError(loaded.existing, id) };
  const entry = loaded.existing[idx]!;
  const remaining = loaded.existing.filter((_, i) => i !== idx);
  const validated = validateHostRegistry({ hosts: remaining }, path);
  if (!validated.ok) return { ok: false, error: validated.error };
  const writeError = writeRegistryFile(path, allRegistryEntries(validated.registry));
  if (writeError) return { ok: false, error: writeError };
  return { ok: true, path, entry };
}
