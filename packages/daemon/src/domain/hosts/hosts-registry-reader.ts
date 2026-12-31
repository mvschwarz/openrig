// OPR.0.4.4.11 — the SHARED daemon-side hosts-registry read module (the P3/P4
// interface cell, pm-lead ruling c): P3 uses it for topology placement
// resolution + validation messages; P4's fan-out aggregation consumes the
// SAME module. Land once, here; P4 must not re-implement it.
//
// READ-ONLY FOREVER (arch ruling 3): the registry is operator-managed YAML at
// ~/.openrig/hosts.yaml; nothing in the daemon ever writes it. This module is
// a deliberate SEPARATE TWIN of the CLI's packages/cli/src/host-registry.ts
// schema + validation (incl. the at-most-one-bearer rule — bearer optional
// for a tokenless daemon, never both): the two copies are NOT unified, and
// any schema/validation change must land in BOTH twins together. They are
// held verdict-for-verdict in sync by
// packages/daemon/test/hosts-registry-parity.test.ts, the same discipline as
// the scope-audit CLI/daemon twins.

import { existsSync, lstatSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { getDefaultOpenRigPath } from "../../openrig-compat.js";
import { VIRTUAL_DOMAIN_TOKENS } from "../session-name.js";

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
  /** #5755: the installation on that machine its commands use (home, CLI, daemon address). MIRRORS the CLI twin. */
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
  /** Not a hosts.yaml field: a reverse host projected as http (registryVia) names the only headers its channel carries from
   *  headers_file, so another name in that file is left out with a warning when read, rather than dropped on the way unsaid
   *  (readHostHeaders). */
  headers_carried?: readonly string[];
  /** #3269: this host's queue rows are staged on this side for it to pull, never pushed to `url`. */
  queue_delivery?: "pull";
  /** #3269: `rig queue pull` fetches this side's rows from that host over `url`, with this entry's bearer (a paired
   *  machine's operator token) and headers. MIRRORS the CLI twin (host-registry.ts). */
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

/** Any entry hosts.yaml holds: a transport entry or an address-less pull receiver. */
export type RegistryEntry = HostEntry | PullReceiverEntry | ReverseHostEntry;

/** A machine with no route in that dials THIS daemon and holds a channel (reverse-channel.ts). Never called, so no address. Its
 *  bearer is the pairing token: what the machine presents when it dials, and what this daemon sends with each request over the
 *  channel. Kept out of `hosts`, as pull receivers are, so no transport consumer ever sees an entry it cannot call; reverse-channel.ts
 *  projects them in at their reserved address. The CLI's twin (packages/cli/src/host-registry.ts) holds the same shape. */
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

export interface HostRegistry {
  hosts: HostEntry[];
  /** `transport: reverse` entries, in file order. */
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

// OPR.0.4.6.MH1 FR-7 — reserved host ids, MIRRORED verbatim from the
// CLI twin (packages/cli/src/host-registry.ts RESERVED_HOST_IDS; the
// parity test pins both). See the CLI twin for the collision rationale.
// M1 A1: the virtual-domain tokens (VIRTUAL_DOMAIN_TOKENS, the A2 closed set) are
// reserved too — a host named `external` would collide with the @external classifier.
export const RESERVED_HOST_IDS = new Set(["kernel", "host", "local", ...VIRTUAL_DOMAIN_TOKENS]);

const KNOWN_TRANSPORTS = new Set(["ssh", "http"]);

/** #3269: the address keys a pull receiver refuses: it is never called, so an address belongs on an ssh or http entry. */
const PULL_RECEIVER_ADDRESS_FIELDS = ["target", "url", "user", "bearer_env", "bearer_file"] as const;

/** #3269: the pull runs over ssh, or over http with the entry's bearer (a paired machine's operator token), so only an
 *  ssh or http entry may opt into pulling from its host. MIRRORS the CLI twin (host-registry.ts). */
const PULL_SOURCE_QUEUE_FIELDS = ["queue_pull", "queue_pull_as"] as const;

/** #5755: the settings that name the installation an ssh entry's commands use. MIRRORS the CLI twin (host-registry.ts). */
const REMOTE_INSTALLATION_FIELDS = ["remote_home", "remote_cli", "remote_url"] as const;

/** #5755: whether `url` is a daemon origin the CLI there reaches unchanged: an http origin with a port other than 80, or an
 *  https origin with or without a port, with at most one root slash; never a path, query, fragment, credentials, port 0 or
 *  backslash. MIRRORS the CLI twin (host-registry.ts), which says why. */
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

/** #5755: an ssh entry's remote installation settings, as data: absolute paths and a daemon origin, with no control
 *  characters. MIRRORS the CLI twin (host-registry.ts), refusal text included. */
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

/** #3269: an ssh or http entry's queue_pull and queue_pull_as, checked alike. MIRRORS the CLI twin (host-registry.ts). */
function queuePullFields(entry: Record<string, unknown>, prefix: string):
  { ok: true; fields: { queue_pull?: true; queue_pull_as?: string } } | { ok: false; error: string } {
  // `queue_pull: false` says the same as no key, so it is dropped rather than written back.
  const queuePull = entry["queue_pull"];
  if (queuePull !== undefined && typeof queuePull !== "boolean") {
    return { ok: false, error: `${prefix}.queue_pull: optional, but if present must be true or false` };
  }
  // queue_pull_as names this host on the sender, so it earns the same rules as a host id.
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

/** Load + validate the operator's hosts registry (read-only). Mirrors the CLI
 *  loader's error surfaces so operators see one vocabulary everywhere. */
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
    parsed = parseYaml(raw);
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
      // Never called, so no address; exactly one bearer, the pairing token it presents when it dials in.
      for (const key of ["target", "url", "user", "queue_delivery", "queue_pull", "queue_pull_as"] as const) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: a reverse host dials this daemon and is never called, so it takes no ${key}` };
        }
      }
      const bearerEnv = entry["bearer_env"];
      const bearerFile = entry["bearer_file"];
      if ((bearerEnv === undefined) === (bearerFile === undefined)) {
        return { ok: false, error: `${prefix}: a reverse host needs exactly one of bearer_env or bearer_file (the credential it presents when it dials in)` };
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
      // be set — never both. MIRRORS the CLI twin (host-registry.ts).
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

/** Resolve a host id for placement. Unknown id names the requested id and
 *  lists up to 10 known ids — the FR-4 per-entry validation message rides
 *  this (what/why/fix, before any launch attempt). */
export function resolveHost(
  registry: HostRegistry,
  id: string,
  learnedBindings?: Record<string, { hostId: string }>,
): HostResolution {
  if (id.startsWith(DIRECTORY_HOST_PREFIX)) return { ok: false, error: directoryHostRefusal(id) };
  // alias -> id -> transport. The human alias is the intentional handle, so an `id` match is tried
  // across the WHOLE registry before any join key — that tiebreak is defined rather than accidental,
  // even though a collision with a random self-id is near-impossible. A registry-declared `hostId`
  // outranks a learned binding: the operator wrote it down.
  //
  // `learnedBindings` takes the CLI twin's shape. Placement and every other caller pass none: they
  // resolve operator-authored aliases. Queue forwards pass the bindings from this daemon's own home
  // that `eligibleQueueBindings` admits (#1642), because the CLI edge strips a `member@rig@<self-id>`
  // target into exactly such a `hostId` token.
  const match = registry.hosts.find((h) => h.id === id)
    ?? registry.hosts.find((h) => h.hostId === id)
    ?? (learnedBindings ? registry.hosts.find((h) => learnedBindings[h.id]?.hostId === id) : undefined);
  if (match) return { ok: true, host: match };
  const knownIds = registry.hosts.map((h) => h.id).slice(0, 10);
  const idsHint = knownIds.length > 0
    ? ` Known host ids: ${knownIds.join(", ")}${registry.hosts.length > knownIds.length ? ` (+${registry.hosts.length - knownIds.length} more)` : ""}.`
    : " (registry is empty)";
  return {
    ok: false,
    error: `unknown host id '${id}'.${idsHint}`,
  };
}

/** #3269: true for an address-less pull receiver, false for an ssh or http entry. */
export function isPullReceiverEntry(entry: RegistryEntry): entry is PullReceiverEntry {
  return !("transport" in entry);
}

/** True for a `transport: reverse` entry. */
export function isReverseEntry(entry: RegistryEntry): entry is ReverseHostEntry {
  return "transport" in entry && entry.transport === "reverse";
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

/** FR-4: placement requires a transport that can carry remote-up. v0 that is
 *  the http transport (the shipped remote single-rig leaf is POST /api/up
 *  over runRemoteHttpOp); ssh-transport hosts are reachable for send/capture
 *  but cannot carry remote-up — a structured per-entry error, not a launch
 *  attempt. */
export function resolvePlacementHost(registry: HostRegistry, id: string): HostResolution {
  const res = resolveHost(registry, id);
  if (!res.ok) return res;
  if (res.host.transport !== "http") {
    return {
      ok: false,
      error: `host '${id}' uses transport '${res.host.transport}', which cannot carry remote rig-up. Placement requires an http-transport host (url; optional bearer_env or bearer_file) — update the registry entry or launch that rig locally.`,
    };
  }
  return res;
}
