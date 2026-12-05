import { existsSync, lstatSync, readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createPrivateTextFile } from "./lib/private-text-file.js";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { getDefaultOpenRigPath } from "./openrig-compat.js";
import { VIRTUAL_DOMAIN_TOKENS } from "./session-name.js";
import type { FailedStep } from "./cross-host-types.js";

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

export function classifyHttpFailedStep(status: number, body?: { error?: string }): FailedStep {
  if (status >= 200 && status < 300) return "none";
  if (status === 401 || status === 403) return "permission-gate";
  if (status >= 400 && status < 600) return "remote-command-failed";
  return "remote-daemon-unreachable";
}

export function classifyHttpError(_err: unknown): FailedStep {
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
  remoteShell?: "posix" | "powershell";
  /** Absolute remote JavaScript entry, required for native PowerShell rig calls. */
  rigPath?: string;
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
  /** #3269: this host's queue rows are staged on this side for it to pull, never pushed to `url`. */
  queue_delivery?: "pull";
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
export type RegistryEntry = HostEntry | PullReceiverEntry;

export interface HostRegistry {
  hosts: HostEntry[];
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

/** #3269: the pull runs over ssh, so only an ssh entry may opt into pulling from its host. */
const SSH_ONLY_QUEUE_FIELDS = ["queue_pull", "queue_pull_as"] as const;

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
    if (!isPullReceiver && (typeof transport !== "string" || !KNOWN_TRANSPORTS.has(transport))) {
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

    if (isPullReceiver) {
      for (const key of PULL_RECEIVER_ADDRESS_FIELDS) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: a pull receiver (queue_delivery: pull, no transport) has no address, because it is never called. An address belongs on an ssh or http entry.` };
        }
      }
    }
    if (transport !== "ssh") {
      for (const key of SSH_ONLY_QUEUE_FIELDS) {
        if (entry[key] !== undefined) {
          return { ok: false, error: `${prefix}.${key}: only an ssh entry can pull queue rows from its host (the pull runs over ssh)` };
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
      const remoteShell = entry["remoteShell"], rigPath = entry["rigPath"];
      if (remoteShell !== undefined && remoteShell !== "posix" && remoteShell !== "powershell") return { ok: false, error: `${prefix}.remoteShell: expected posix or powershell` };
      if (rigPath !== undefined && (typeof rigPath !== "string" || !/^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+[\\/])/.test(rigPath) || /[\x00-\x1f]/.test(rigPath) || !/\.(?:cjs|mjs|js)$/i.test(rigPath))) return { ok: false, error: `${prefix}.rigPath: expected an absolute Windows JavaScript entry` };
      if (remoteShell === "powershell" && rigPath === undefined) return { ok: false, error: `${prefix}.rigPath: required for powershell remote execution` };
      validated.push({
        id,
        ...(hostId !== undefined ? { hostId: hostId as string } : {}),
        transport: "ssh",
        target,
        ...(user !== undefined ? { user: user as string } : {}),
        ...(queueDelivery !== undefined ? { queue_delivery: "pull" as const } : {}),
        ...(queuePull === true ? { queue_pull: true as const } : {}),
        ...(queuePullAs !== undefined ? { queue_pull_as: queuePullAs as string } : {}),
        ...(remoteShell !== undefined ? { remoteShell } : {}),
        ...(rigPath !== undefined ? { rigPath: rigPath as string } : {}),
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
      validated.push({
        id,
        ...(hostId !== undefined ? { hostId: hostId as string } : {}),
        transport: "http",
        url: url as string,
        ...(hasEnv ? { bearer_env: bearerEnv as string } : {}),
        ...(hasFile ? { bearer_file: bearerFile as string } : {}),
        ...(queueDelivery !== undefined ? { queue_delivery: "pull" as const } : {}),
        ...(notes !== undefined ? { notes: notes as string } : {}),
      });
    }
  }
  return { ok: true, registry: { hosts: validated, pullReceivers } };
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
  // alias -> id -> transport. The human alias is the intentional handle, so an `id` match is tried
  // across the WHOLE registry before any join key — that tiebreak is defined rather than accidental,
  // even though a collision with a random self-id is near-impossible. A registry-declared `hostId`
  // outranks a sidecar-learned binding for the same reason: the operator wrote it down.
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

/** #3269: every entry in the order a rewrite writes it back: transport entries, then pull receivers. */
export function allRegistryEntries(registry: HostRegistry): RegistryEntry[] {
  return [...registry.hosts, ...(registry.pullReceivers ?? [])];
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
  if (!match || match.queue_delivery !== "pull") return null;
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
    const tmp = join(dirname(path), `.hosts.yaml.tmp-${process.pid}${process.platform === "win32" ? `-${randomUUID()}` : ""}`);
    let created = false;
    try {
      const content = yaml().stringify({ hosts: allRegistryEntries(validated.registry) });
      if (process.platform === "win32") createPrivateTextFile(tmp, content);
      else writeFileSync(tmp, content, { mode: 0o600 });
      created = true;
      renameSync(tmp, path);
    } finally {
      if (process.platform === "win32" && created) {
        try { unlinkSync(tmp); } catch { /* published, or retain owned private staging on cleanup failure */ }
      }
    }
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
// pull receiver edits its notes only; every rewrite keeps the pull receivers
// (written after the transport entries).
//
// The daemon twin (packages/daemon/src/domain/hosts/hosts-registry-writer.ts)
// mirrors updateHostEntry/removeHostEntry verbatim; byte parity is pinned by
// packages/daemon/test/hosts-registry-parity.test.ts.
// ---------------------------------------------------------------------------

/** Fields an edit may touch, per transport (`pull`: an address-less pull receiver, #3269). id/transport never appear here. */
const EDITABLE_FIELDS: Record<"ssh" | "http" | "pull", readonly string[]> = {
  ssh: ["target", "user", "remoteShell", "rigPath", "notes", "queue_delivery", "queue_pull", "queue_pull_as"],
  http: ["url", "notes", "queue_delivery"],
  pull: ["notes"],
};

/** Optional editable fields an empty string CLEARS (drops the key). */
const CLEARABLE_FIELDS = new Set(["user", "remoteShell", "rigPath", "notes", "queue_delivery", "queue_pull", "queue_pull_as"]);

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

/** Remove ONE entry — only the registry entry; nothing else is touched. */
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
