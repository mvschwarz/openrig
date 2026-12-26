// `rig mcp serve --http`: the same MCP tools over Streamable HTTP, for an assistant that can't start a local process.
//
// Auth is configured by the token file's existence. With no token file, the listener stays on loopback and serves the
// local owner as the env's seat, declared and not authenticated (what stdio does). With one, every request needs a bearer
// credential that matches a grant, even on loopback: a tunnel or proxy delivers remote traffic to loopback, so loopback
// proves nothing about the caller. A missing, invalid or revoked credential is refused and never falls back to the env
// seat, and so is every request once the file is gone or malformed, until a restart. Each request gets its own
// DaemonClient, carrying its grant's seat, so concurrent callers never share an identity.
//
// With --grant-service, grants come from an external grant service instead and the token file is never read: each
// request's key is checked with that service (openrig.grant/v1) for this daemon's instance, every answer but active is
// refused, and an external caller reaches only what its grant names (externalScope in mcp-server.ts). An active answer's
// fair-use throttle holds back only that caller's new work (rig_queue_create), never the request.
//
// The endpoint serves both protocol revisions: 2026-07-28 per request, and 2025's initialize and exchanges statelessly.
import http from "node:http";
import fs from "node:fs";
import nodePath from "node:path";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createMcpHandler, type AuthInfo } from "@modelcontextprotocol/server";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { z } from "zod";
import { DaemonClient } from "./client.js";
import { createMcpServer, mintUnknownSender, type McpAccess, type UnfilledSeat, type McpInstructionExtension } from "./mcp-server.js";
import { getOpenRigHome } from "./openrig-compat.js";
import { MCP_PRESENCE_FILE, presenceRecorder } from "./mcp-presence.js";
import { resolveRigHandle } from "./rig-handle.js";
import { localCallerProfile, normalizeCallerResolution, type CallerResolver } from "./mcp-caller-resolver.js";
import { resolveStartupProofEndpoint } from "./commands/startup-proof.js";

/** One caller's grant. Only the token's sha256 is stored. */
export type McpGrant = {
  name: string;
  tokenSha256: string;
  seat: string;
  rigs: string[];
  roots: string[];
  workspace: boolean;
  owner: boolean;
  /** #3512: the registered person this connection may answer the team's questions for (`--person <entity_id>`), their
   *  address being <id>@external. Absent: no person tools, as before. */
  person?: string;
  /** Optional scoped work capabilities; omitted keeps this grant's existing rig/workspace/owner behavior. */
  objects?: Record<string, string[]>;
  peerSeats?: string[];
  readOnly?: boolean;
  newWorkRetryAfterSeconds?: number;
  /** Further seats beside `seat` this caller may choose to act as, one conversation at a time (rig_join). Absent: one seat,
   *  exactly as before. */
  seats?: string[];
  /** Local seat references pinned before a rename. The strings remain the grant's authored scope; the node decides
   * their current names. A later holder of an old string never acquires this grant. */
  seatNodes?: Record<string, string>;
  createdAt: string;
};

type StoredMcpGrant = Omit<McpGrant, "person"> & { person?: unknown };
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export function mcpTokenFilePath(home: string = getOpenRigHome()): string {
  return nodePath.join(home, "mcp-http-tokens.json");
}

/** An entry as token add writes it. A blank seat would act as the env's seat, and a string would become a set of its
 *  characters, so any other shape makes the file unreadable. */
function isGrant(entry: unknown): entry is StoredMcpGrant {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
  const grant: Partial<Record<keyof StoredMcpGrant, unknown>> = entry;
  const text = (value: unknown) => typeof value === "string" && value.trim() !== "";
  const list = (value: unknown) => Array.isArray(value) && value.every((item) => typeof item === "string");
  const flag = (value: unknown) => typeof value === "boolean";
  return text(grant.name) && typeof grant.tokenSha256 === "string" && text(grant.seat)
    && list(grant.rigs) && list(grant.roots) && flag(grant.workspace) && flag(grant.owner)
    && (grant.seatNodes === undefined || (grant.seatNodes !== null && typeof grant.seatNodes === "object"
      && !Array.isArray(grant.seatNodes) && Object.entries(grant.seatNodes).every(([name, node]) => text(name) && text(node))));
}

/** The configured grants, or null when there is no token file (auth not configured). A file that can't be read or parsed,
 *  or holds a grant with malformed required fields, throws so it cannot be mistaken for "no auth". */
function readStoredGrants(file: string): StoredMcpGrant[] | null {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || !("principals" in parsed) || !Array.isArray(parsed.principals)) {
    throw new Error(`${file} must hold { "principals": [...] }`);
  }
  return parsed.principals.map((entry: unknown, index: number) => {
    if (!isGrant(entry)) {
      throw new Error(`${file}: grant ${index + 1} is malformed; each needs a name, a tokenSha256, a non-blank seat, and lists of rigs and roots`);
    }
    return entry;
  });
}

/** Only a valid optional person binding reaches consumers. Grant edits retain the stored fields. */
export function readGrants(file: string, onUnusablePerson?: (grantName: string) => void): McpGrant[] | null {
  return readStoredGrants(file)?.map(({ person, seats, ...stored }) => {
    // Only the usable further seats: non-blank strings. A grant with none acts as its one seat, as before.
    const usable = Array.isArray(seats) ? [...new Set((seats as unknown[]).flatMap((s) => typeof s === "string" && s.trim() ? [s.trim()] : []))] : [];
    const grant = usable.length > 0 ? { ...stored, seats: usable } : stored;
    if (typeof person === "string" && PERSON_ENTITY_ID.test(person)) return { ...grant, person };
    if (person !== undefined) onUnusablePerson?.(grant.name);
    return grant;
  }) ?? null;
}

/** Holds the token file's lock for one read, modify and publish, so a concurrent add and revoke can't each publish a copy
 *  that drops the other's change. A lock left by a crashed command names itself after the wait. */
export async function withGrantsLock<T>(file: string, update: () => T, waitMs = 5_000): Promise<T> {
  const lock = `${file}.lock`;
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx", 0o600));
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() >= deadline) throw new Error(`Another rig mcp token command holds ${lock}. If none is running, remove that file and try again.`);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  try {
    return update();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

function writeGrants(file: string, grants: StoredMcpGrant[]): void {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ principals: grants }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

/** Pin a preview's local names before its database cutover, under the normal grant writer lock. This changes no
 * credential or capability. If the later cutover fails, the pins still name the same seats and are safe to retry.
 * Only explicit seat fields are considered; roots, rigs, object ids and arbitrary text are never rewritten. */
export function pinGrantSeatIdentities(file: string, identities: Readonly<Record<string, string>>, expectedCheck?: string): Promise<void> {
  return withGrantsLock(file, () => {
    const grants = readStoredGrants(file);
    if (expectedCheck !== undefined && grantSeatPinCheck(grants, identities) !== expectedCheck) throw new Error("The token grants changed since preview");
    if (!grants) return;
    let changed = false;
    for (const grant of grants) {
      const references = [grant.seat, ...(grant.seats ?? []), ...(grant.peerSeats ?? [])];
      for (const name of references) {
        if (!Object.hasOwn(identities, name)) continue;
        const node = identities[name]!;
        if (!node) throw new Error("A grant's seat identity must not be empty");
        const known = grant.seatNodes?.[name];
        // A spelling can belong to a later seat; an earlier holder's token stays pinned to its own identity.
        if (known !== undefined) continue;
        grant.seatNodes = { ...grant.seatNodes, [name]: node };
        changed = true;
      }
    }
    if (changed) writeGrants(file, grants);
  });
}

/** Read-only rename inventory, with no credential hashes or grant secrets in the returned view. */
export function previewGrantSeatIdentities(file: string, identities: Readonly<Record<string, string>>): {
  check: string; grants: Array<{ name: string; references: Array<{ address: string; nodeId: string }> }>;
} {
  const grants = readStoredGrants(file);
  return { check: grantSeatPinCheck(grants, identities), grants: (grants ?? []).flatMap(grant => {
    const references = [...new Set([grant.seat, ...(grant.seats ?? []), ...(grant.peerSeats ?? [])])]
      .filter(name => Object.hasOwn(identities, name)
        && (grant.seatNodes?.[name] === undefined || grant.seatNodes[name] === identities[name]))
      .map(address => ({ address, nodeId: identities[address]! }));
    return references.length ? [{ name: grant.name, references }] : [];
  }) };
}

/** The requested pins are a convergent effect, so their already-written form has the same check. A crash after the
 * file publish but before its caller records progress can retry. Every other stored grant field stays in the check. */
function grantSeatPinCheck(grants: StoredMcpGrant[] | null, identities: Readonly<Record<string, string>>): string {
  const facts = grants?.map(({ seatNodes, ...grant }) => {
    const kept = Object.fromEntries(Object.entries(seatNodes ?? {}).filter(([name, node]) => !Object.hasOwn(identities, name) || identities[name] !== node));
    return { ...grant, ...(Object.keys(kept).length ? { seatNodes: kept } : {}) };
  }) ?? null;
  return sha256(JSON.stringify(facts));
}

/** Resolve every pinned acting/peer seat together. A missing node refuses the request; it cannot fall back to its
 * former address or silently drop a restriction. Used on every HTTP request, including an initialized conversation. */
export async function resolveGrantSeatIdentities(grant: McpGrant, resolve: (nodeId: string) => Promise<string | null>): Promise<McpGrant> {
  if (!grant.seatNodes) return grant;
  const references = [...new Set([grant.seat, ...(grant.seats ?? []), ...(grant.peerSeats ?? [])])];
  const resolved = new Map<string, string>();
  const nodes = new Map<string, string>();
  for (const name of references) {
    const nodeId = Object.hasOwn(grant.seatNodes, name) ? grant.seatNodes[name] : undefined;
    if (nodeId === undefined) { resolved.set(name, name); continue; }
    const address = nodes.get(nodeId) ?? await resolve(nodeId);
    if (!address) throw new Error(`Grant ${JSON.stringify(grant.name)} names an unavailable seat identity`);
    nodes.set(nodeId, address);
    resolved.set(name, address);
  }
  return { ...grant, seat: resolved.get(grant.seat)!,
    ...(grant.seats ? { seats: grant.seats.map(s => resolved.get(s)!) } : {}),
    ...(grant.peerSeats ? { peerSeats: grant.peerSeats.map(s => resolved.get(s)!) } : {}) };
}

const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Adds a grant and returns its token, which is shown once and never stored. */
export function addGrant(file: string, grant: Omit<McpGrant, "tokenSha256" | "createdAt">): Promise<string> {
  if (!grant.name.trim() || !grant.seat.trim()) {
    return Promise.reject(new Error("A grant needs a name and a seat: --seat <session>, the seat this caller acts as."));
  }
  if (grant.person !== undefined && !PERSON_ENTITY_ID.test(grant.person)) {
    return Promise.reject(new Error(`--person needs a registered person's entity id (as rig gateway human list shows it), not '${grant.person}'.`));
  }
  const profile = localCallerProfile(grant, (field, repair) =>
    console.error(`rig mcp token add: grant ${JSON.stringify(grant.name)}, field ${JSON.stringify(field)}: ${repair}`));
  return withGrantsLock(file, () => {
    const grants = readStoredGrants(file) ?? [];
    if (grants.some((existing) => existing.name === grant.name)) {
      throw new Error(`'${grant.name}' already has a grant; revoke it first to issue a new token`);
    }
    const token = `orm_${randomBytes(32).toString("base64url")}`;
    const { person, seats, ...scope } = { ...grant, ...profile };
    const further = [...new Set((seats ?? []).map((s) => s.trim()).filter((s) => s && s !== grant.seat.trim()))];
    grants.push({ ...scope, seat: grant.seat.trim(), ...(further.length > 0 ? { seats: further } : {}), ...(person !== undefined ? { person } : {}), tokenSha256: sha256(token),
      createdAt: new Date().toISOString() });
    writeGrants(file, grants);
    return token;
  });
}

/** Removes a grant; its next request is refused. The file stays, so auth stays configured. */
export function revokeGrant(file: string, name: string): Promise<boolean> {
  return withGrantsLock(file, () => {
    const grants = readStoredGrants(file);
    if (!grants?.some((grant) => grant.name === name)) return false;
    writeGrants(file, grants.filter((grant) => grant.name !== name));
    return true;
  });
}

/** Issues a new token for an existing grant, keeping its scope; the previous token stops
 *  matching the moment this publishes. The token is shown once and never stored. */
export function rotateGrant(file: string, name: string): Promise<string> {
  return withGrantsLock(file, () => {
    const grants = readStoredGrants(file);
    const existing = grants?.find((grant) => grant.name === name);
    if (!grants || !existing) throw new Error(`No grant named ${name}.`);
    const token = `orm_${randomBytes(32).toString("base64url")}`;
    writeGrants(file, grants.map((grant) => (grant.name === name ? { ...grant, tokenSha256: sha256(token) } : grant)));
    return token;
  });
}

/** The grant a bearer token matches, compared in constant time. */
export function grantFor(grants: readonly McpGrant[], token: string): McpGrant | null {
  const digest = Buffer.from(sha256(token), "hex");
  let found: McpGrant | null = null;
  for (const grant of grants) {
    const stored = Buffer.from(typeof grant.tokenSha256 === "string" ? grant.tokenSha256 : "", "hex");
    if (stored.length === digest.length && timingSafeEqual(stored, digest)) found = grant;
  }
  return found;
}

export function isLoopbackHost(host: string): boolean {
  return host === "localhost" || host === "::1" || host === "[::1]" || /^127\.\d+\.\d+\.\d+$/.test(host);
}

export class McpHttpConfigError extends Error {}

/** The caller whose grant this server checked, as the daemon records it beside the rows it writes (principal:v1). */
export type McpPrincipal = { source: string; id: string; grant?: string; version?: number | string; label?: string };
/** One request's caller as this server decided it: no seat, access or principal for the loopback local owner. */
type RequestCaller = { seat?: string; access?: McpAccess; principal?: McpPrincipal; signal: AbortSignal;
  /** An authenticated caller's further seats (rig_join), and the digest of its credential, which signs their handles. */
  seats?: readonly string[]; credential?: string };

const queueWaitCall = z.object({ method: z.literal("tools/call"), id: z.union([z.string(), z.number()]),
  params: z.union([
    z.object({ name: z.literal("rig_queue_show"), arguments: z.object({ waitSeconds: z.number().positive() }) }),
    // rig_queue_wait waits by default, so every call is an open wait a later cancel may name.
    z.object({ name: z.literal("rig_queue_wait") }),
  ]) });
const cancelCall = z.object({ method: z.literal("notifications/cancelled"),
  params: z.object({ requestId: z.union([z.string(), z.number()]) }) });

/** An external grant service's contract. Core asks on every request with the caller's raw key and its own instance id;
 *  nothing is cached, and every answer but `active` is refused. */
export const GRANT_SCHEMA = "openrig.grant/v1";
/** A grant key as the issuing service formats it, `<connection id>.<principal>.<secret>`.
 *  The principal is an opaque, prefixed id; connection and secret formats stay the same. */
const GRANT_KEY = /^[a-f0-9]{24}\.[a-z]{2,8}_[A-Za-z0-9]{8,64}\.[a-f0-9]{48}$/;
/** An instance id as the grant service takes it. */
const INSTANCE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
/** A person's gateway entity id, as the daemon's registry takes it (ENTITY_ID_PATTERN): their address is <id>@external. */
const PERSON_ENTITY_ID = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;

export type GrantServiceOptions = {
  /** The grant endpoint. It must be https, except on loopback. */
  url: string;
  /** One header sent with every grant request and nowhere else, such as a protected deployment's bypass. */
  header?: { name: string; value: string };
  timeoutMs?: number;
};

/** Reads a `Name: value` header line from a secret file. */
export function readGrantServiceHeader(file: string): { name: string; value: string } {
  const line = fs.readFileSync(file, "utf8").trim();
  const match = /^([A-Za-z0-9-]+):[ \t]*(\S(?:.*\S)?)$/.exec(line);
  if (!match || line.includes("\n")) throw new McpHttpConfigError(`${file} must hold one line, Name: value`);
  // The request's own headers carry the key and the body; this one can't replace them.
  if (["authorization", "content-type", "content-length", "host"].includes(match[1]!.toLowerCase())) {
    throw new McpHttpConfigError(`${file} can't set ${match[1]}: the grant request sets it`);
  }
  return { name: match[1]!, value: match[2]! };
}

function grantServiceUrl(url: string): URL {
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new McpHttpConfigError(`--grant-service takes the grant endpoint's URL, not ${url}`); }
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopbackHost(parsed.hostname))) {
    throw new McpHttpConfigError(`The grant endpoint must be https: ${url}`);
  }
  return parsed;
}

/** OAuth discovery (RFC 9728) for a server whose keys a grant service checks: the one metadata document, where it's
 *  served, and the 401 challenge that points at it. */
type OAuthDiscovery = { path: string; document: Record<string, unknown>; challenge: string };

/** The resource clients reach this server as and the authorization server that issues its keys, served exactly as
 *  configured. Each must be https with no userinfo, query or fragment, written as a URL writes it (a lowercase host, no
 *  default port), so nothing is normalized on the way out; the resource's path ends in /mcp. Its metadata is at the
 *  path-inserted address, and nowhere else. */
function oauthDiscovery(oauth: { resource: string; issuer: string }): OAuthDiscovery {
  const exact = (flag: string, value: string): URL => {
    let url: URL | undefined;
    try { url = new URL(value); } catch { /* refused below */ }
    // A bare origin is written without the slash a URL adds. An empty query or fragment shows only in the text.
    const written = url !== undefined && (url.href === value || (url.pathname === "/" && url.href === `${value}/`));
    if (!url || !written || url.protocol !== "https:" || url.username || url.password || /[?#]/.test(value)) {
      throw new McpHttpConfigError(`${flag} takes an https URL with no userinfo, query or fragment, written as a URL writes it (a lowercase host, no default port), not ${value}`);
    }
    return url;
  };
  const resource = exact("--oauth-resource", oauth.resource);
  exact("--oauth-issuer", oauth.issuer);
  if (!resource.pathname.endsWith("/mcp")) throw new McpHttpConfigError(`--oauth-resource's path must end in /mcp, not ${oauth.resource}`);
  const path = `/.well-known/oauth-protected-resource${resource.pathname}`;
  return {
    path,
    document: { resource: oauth.resource, authorization_servers: [oauth.issuer], scopes_supported: ["openrig.work"], bearer_methods_supported: ["header"] },
    challenge: `Bearer realm="openrig", resource_metadata="${resource.origin}${path}"`,
  };
}

type Refusal = { status: number; error: string; message: string; log?: string };
const unauthenticated = (message: string): Refusal => ({ status: 401, error: "unauthenticated", message });
const NOT_VALID_HERE = "This credential isn't valid here: it's unknown or was revoked.";
const unavailable = (log: string): Refusal => ({
  status: 503, error: "grant_authority_unavailable", message: "The grant authority can't answer now, so this request isn't served. Try again later.", log,
});
/** The grant authority answered a grant this server can't act on as it is, in words: what's wrong with it. Never read as
 *  "try again later", since asking again gets the same answer. */
const unusableGrant = (message: string, log?: string): Refusal => ({ status: 502, error: "grant_unusable", message, ...(log ? { log } : {}) });

/** An agent's address in a grant: exactly three non-empty parts, `pod-seat@rig@location`, compared byte for byte. */
const grantAddress = (value: unknown): string[] | null => {
  const parts = typeof value === "string" ? value.split("@") : [];
  return parts.length === 3 && parts.every((part) => part !== "" && !/\s/.test(part)) ? parts : null;
};

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((item) => typeof item === "string" && item !== "");

/** An active answer's optional fair-use limit on new work (`throttle`): the seconds until new work is accepted again,
 *  rounded up and kept within 1..600, undefined when there is none, or "unusable" when it can't be read. */
function fairUseThrottle(value: unknown): number | undefined | "unusable" {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "object" || Array.isArray(value)) return "unusable";
  const { new_work: newWork, retry_after_seconds: seconds } = value as Record<string, unknown>;
  if (typeof newWork !== "boolean") return "unusable";
  if (!newWork) return undefined;
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "unusable";
  return Math.min(600, Math.max(1, Math.ceil(seconds)));
}

/** A member grant (`connection: "member"`) before its room is read from this daemon: the participant's address on the
 *  network (`seat`, `pod-seat@rig@location`), its connection (`grant.connection`, the `con_…` id its binding here is
 *  found by, which names it alone), and the member's person. */
type MemberGrant = { hubSeat: string; connection: string; person?: string };

/** One request's caller from the grant service's answer for its key. A refusal never falls back to the token file or
 *  the env's seat. */
async function grantServiceCaller(service: GrantServiceOptions, url: URL, key: string, instance: string): Promise<{ seat: string; seats?: string[]; access: McpAccess; principal: McpPrincipal; member?: MemberGrant } | Refusal> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      // A redirect would carry the key and the header to another origin.
      redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${key}`, ...(service.header ? { [service.header.name]: service.header.value } : {}) },
      body: JSON.stringify({ instance }),
      signal: AbortSignal.timeout(service.timeoutMs ?? 5_000),
    });
  } catch (err) {
    return unavailable(`the grant request failed: ${(err as Error).message}`);
  }
  let body: Record<string, any>;
  try { body = await res.json() as Record<string, any>; } catch { return unavailable(`HTTP ${res.status} answered with a body that isn't JSON`); }
  if (body?.schema !== GRANT_SCHEMA) return unavailable(`HTTP ${res.status} answered schema ${JSON.stringify(body?.schema)}`);
  if (body.status === "unknown" || body.status === "wrong_instance") return unauthenticated(NOT_VALID_HERE);
  if (body.status === "revoked") return unauthenticated("This connection was disconnected. Reconnect it where it was made.");
  if (body.status === "expired") return unauthenticated("This credential has expired.");
  // malformed (this server's request), unavailable, or anything else.
  if (body.status !== "active" || res.status !== 200) return unavailable(`HTTP ${res.status} answered status ${JSON.stringify(body.status)}`);
  const { principal, grant, environment, seat: address, rigs, artifact_roots: roots, access_class: accessClass, objects, person } = body;
  const seatParts = grantAddress(address);
  const problem = typeof principal?.id !== "string" || principal.id === "" ? "principal.id"
    : typeof grant?.id !== "string" || grant.id === "" ? "grant.id"
    : environment?.core_instance !== instance ? "environment.core_instance"
    : !strings(roots) ? "artifact_roots"
    : accessClass !== "work" ? "access_class"
    : !objects || typeof objects !== "object" || Array.isArray(objects) || !Object.values(objects).every(strings) ? "objects"
    : grant.expires_at !== null && grant.expires_at !== undefined && !(Date.parse(grant.expires_at) > Date.now()) ? "expired" : null;
  if (problem === "expired") return unauthenticated("This credential has expired.");
  if (problem) return unavailable(`an active answer with an unusable ${problem}`);
  // The seat is the caller's agent address on the network, pod-seat@rig@location, and its rig (part 2) is one of `rigs`.
  // A grant of another shape is refused in words naming the shape: asking again gets the same answer.
  if (!seatParts) {
    return unusableGrant(`This connection's grant names its seat as ${JSON.stringify(address)}, which isn't an agent address: pod-seat@rig@location, three parts. The network's grant service and this OpenRig need versions that agree on addresses.`,
      `grant ${grant.id} names an unusable seat ${JSON.stringify(address)}`);
  }
  if (!strings(rigs) || !rigs.includes(seatParts[1]!)) {
    return unusableGrant(`This connection's grant names its seat ${address}, but its rigs don't include that seat's rig (${seatParts[1]}).`,
      `grant ${grant.id}'s rigs don't include ${seatParts[1]}`);
  }
  const seat = address as string;
  // The person who owns this connection, when the service vouches for one. It's optional, and an unusable one withholds
  // only the person tools: every other tool the grant names is served as before.
  const personId = typeof person?.entity_id === "string" && PERSON_ENTITY_ID.test(person.entity_id) ? person.entity_id : undefined;
  if (person !== undefined && person !== null && !personId) {
    console.error(`rig mcp serve --http: grant ${grant.id} names an unusable person.entity_id, so this connection isn't offered the person tools (rig_question_*)`);
  }
  // The service's fair-use limit, when it sets one, holds back only new work (rig_queue_create). One that can't be read is
  // ignored: it never refuses the request or reads as a credential problem.
  const throttle = fairUseThrottle(body.throttle);
  if (throttle === "unusable") console.error(`rig mcp serve --http: grant ${grant.id} answered an unusable throttle, so it's ignored`);
  // The principal the daemon records beside this caller's rows. A version that isn't a finite number is left out (a v1
  // answer sends a number).
  const version = Number.isFinite(grant.version) ? { version: grant.version as number } : {};
  // Further seats this connection may choose between, one conversation at a time (rig_join), each named as `seat` is: an
  // unusable list is ignored, and the connection acts as its one seat, as before.
  const seatList = body.seats;
  const further = Array.isArray(seatList) && seatList.every((s) => { const parts = grantAddress(s); return !!parts && rigs.includes(parts[1]!); })
    ? [...new Set(seatList as string[])].filter((s) => s !== seat) : [];
  if (seatList !== undefined && seatList !== null && further.length === 0 && !(Array.isArray(seatList) && seatList.every((s) => s === seat))) {
    console.error(`rig mcp serve --http: grant ${grant.id} names unusable seats, so this connection acts as its one seat`);
  }
  // The same-room discriminator: exactly "member" puts the caller inside its network's room on this instance, as one of
  // the room's seats. Absent, "conversation", or any other value keeps the external profile below, so it never widens
  // access. For a member, `objects` isn't its tool list; only the service's narrowing to reads (no queue create, as for
  // an account that isn't working) carries over.
  if (body.connection === "member") {
    const reads = !(objects.queue ?? []).includes("create");
    // The member's binding here is found by its connection (`grant.connection`, the con_ id), never by its address, and
    // the room is that binding's network (memberRoom). A grant without one is refused in words, never widened.
    const connection = grant.connection;
    if (typeof connection !== "string" || connection === "") {
      return unusableGrant("This member grant doesn't name its connection (grant.connection), which this version of OpenRig finds the member's seat by, so it isn't served.",
        `member grant ${grant.id} names no connection`);
    }
    return { seat, member: { hubSeat: seat, connection, ...(personId ? { person: personId } : {}) },
      access: { principal: principal.id, owner: false, rigs: [], roots: [], workspace: false, ...(reads ? { readOnly: true } : {}),
        ...(typeof throttle === "number" ? { newWorkRetryAfterMs: throttle * 1_000 } : {}) },
      principal: { source: "grant-service", id: principal.id, grant: grant.id, ...version } };
  }
  // Any other caller acts as a seat on this instance: its address names this machine, and the seat is its first two parts.
  const local = (parts: string[]) => `${parts[0]}@${parts[1]}`;
  const elsewhere = [seat, ...further].find((s) => grantAddress(s)![2] !== instance);
  if (elsewhere) {
    return unusableGrant(`This connection's grant names the seat ${elsewhere}, at ${grantAddress(elsewhere)![2]}, not at this machine (${instance}), so it isn't served here.`,
      `grant ${grant.id} names ${elsewhere}, not a seat at ${instance}`);
  }
  return { seat: local(seatParts), ...(further.length > 0 ? { seats: further.map((s) => local(grantAddress(s)!)) } : {}), access: { principal: principal.id, owner: false, rigs, roots, workspace: false,
      external: { objects, grant: { id: grant.id, ...version }, ...(personId ? { person: personId } : {}),
        ...(typeof throttle === "number" ? { throttle: { retryAfterSeconds: throttle } } : {}) } },
    principal: { source: "grant-service", id: principal.id, grant: grant.id, ...version } };
}

/** A node's seat name as the daemon derives it (deriveCanonicalFromEntry): {pod}-{member}@{rig}, the logical id split at
 *  its first dot. */
function canonicalSeat(logicalId: string, rigName: string): string | null {
  const dot = logicalId.indexOf(".");
  return dot > 0 && dot < logicalId.length - 1 ? `${logicalId.slice(0, dot)}-${logicalId.slice(dot + 1)}@${rigName}` : null;
}

/** Whether a seat whoami doesn't know is one of this daemon's nodes: a seat created without a launch (rig import
 *  --materialize-only) has no session yet. The rig resolves by name as rig commands resolve one (resolveRigHandle: only
 *  active rigs, and two active rigs of that name are ambiguous), and the seat must be exactly one of its nodes' names.
 *  Read only: nothing is created, launched or bound. A rig list or node list that can't be read, or has a malformed
 *  entry, and a name two nodes share, never count as the seat. */
async function nodeSeat(client: DaemonClient, seat: string): Promise<"found" | "absent" | Refusal> {
  const rig = await resolveRigHandle(client, seat.slice(seat.indexOf("@") + 1), { strict: true });
  if (rig.kind === "not_found") return "absent";
  if (rig.kind === "passthrough") return unavailable(`the rig list couldn't be read, or has a malformed entry, to look for seat ${seat}`);
  if (rig.kind === "ambiguous") return unavailable(`seat ${seat}'s rig name matches ${rig.ids.length} rigs (${rig.ids.join(", ")})`);
  const nodes = await client.get(`/api/rigs/${encodeURIComponent(rig.id)}/nodes`);
  if (nodes.status !== 200 || !Array.isArray(nodes.data)) return unavailable(`the node list for seat ${seat} answered HTTP ${nodes.status}`);
  let matches = 0;
  for (const node of nodes.data as unknown[]) {
    const { logicalId, rigName } = (node ?? {}) as Record<string, unknown>;
    if (typeof logicalId !== "string" || typeof rigName !== "string") return unavailable(`the node list for seat ${seat} has a malformed entry`);
    if (canonicalSeat(logicalId, rigName) === seat) matches += 1;
  }
  return matches === 1 ? "found" : matches === 0 ? "absent" : unavailable(`${matches} nodes are named ${seat}`);
}

/** How many room seats memberRoom reads at once: a large room is read a few seats at a time, not all at once. */
const ROOM_SEAT_READS = 8;

/** A member grant's room on this instance, read from the daemon's network bindings within the request's budget
 *  (`signal`, which every read here takes).
 *  - Its own seat is the seat of the one active binding whose connection is the grant's (`grant.connection`): the hub's id
 *    for that participant, which names it alone, never its address, which a rename moves. None is refused in words naming
 *    the connection (seat_unavailable), never widened.
 *  - The room is the seats with an active binding in the same room as its own. A binding made through an enrollment is
 *    in that enrollment's room: the hub URL it stores is the account's front for the network's handle, which a rename
 *    changes, so it doesn't name the room. A binding made with a hub URL is in the room of the network the hub said it's
 *    on (its network id), on that hub. The two kinds never share a room, and a seat that only shares a rig or a host
 *    with a bound seat isn't in it. The room's network is its own binding's network id, never read from an address.
 *  - A binding follows its node, so each seat is that node's current names, from whoami: its session, the queue address
 *    it's known by (senderAddress, which whoami checks resolves back to the node), and its rig. A bound node with no
 *    session isn't in the room until it has one.
 *  The own seat must be read. Another seat that can't be read in the budget is left out, never put in on a guess, and
 *  counted. */
async function memberRoom(daemonUrl: string, member: MemberGrant, signal: AbortSignal): Promise<{ seat: string; seats: string[]; rigs: string[]; unread: number;
  networks: string[]; binding: NonNullable<McpAccess["room"]>["binding"] } | Refusal> {
  const base = daemonUrl.replace(/\/+$/, "");
  const get = (path: string) => fetch(`${base}${path}`, { signal });
  let listed: unknown;
  try {
    const res = await get("/api/network/bindings");
    if (!res.ok) return unavailable(`the network bindings answered HTTP ${res.status}`);
    ({ bindings: listed } = (await res.json()) as { bindings?: unknown });
  } catch (err) {
    return unavailable(`the network bindings couldn't be read: ${(err as Error).message}`);
  }
  if (!Array.isArray(listed)) return unavailable("the network bindings answered without a list");
  const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
  type Bound = { id: string; nodeId: string; hubUrl: string; connection: string | null; network: string | null; enrollment: string | null };
  const active = listed.flatMap((binding): Bound[] => {
    const { id, state, hubUrl, nodeId, installationId, connectionId, networkId } = (binding ?? {}) as Record<string, unknown>;
    return state === "active" && typeof id === "string" && typeof nodeId === "string" && typeof hubUrl === "string"
      // `installationId` is the enrollment here a binding was made through (null for one made with a hub URL).
      ? [{ id, nodeId, hubUrl, connection: text(connectionId), network: text(networkId), enrollment: text(installationId) }] : [];
  });
  const named = active.filter((binding) => binding.connection === member.connection);
  const notHere = { status: 503, error: "seat_unavailable", message: `This connection (${member.connection}) has no active binding on this instance, so its seat isn't served here.`,
    log: `The member grant named the connection ${member.connection} (${member.hubSeat}), which no active network binding here has` };
  if (named.length === 0) return notHere;
  if (named.length > 1) {
    return { status: 503, error: "seat_ambiguous", message: `This connection (${member.connection}) is held by more than one binding here, so it isn't served.`,
      log: `The member grant named the connection ${member.connection}, which ${named.length} active network bindings here have` };
  }
  const own = named[0]!;
  const room = own.enrollment !== null
    ? active.filter((binding) => binding.enrollment === own.enrollment)
    : active.filter((binding) => binding.enrollment === null && binding.hubUrl === own.hubUrl && own.network !== null && binding.network === own.network);
  type RoomSeat = { sessionName: string; senderAddress: string | null; rigName: string | null };
  const seatOf = async (nodeId: string): Promise<RoomSeat | null | Refusal> => {
    try {
      const res = await get(`/api/whoami?${new URLSearchParams({ nodeId, compact: "1" }).toString()}`);
      if (res.status === 404) return null;
      if (!res.ok) return unavailable(`the seat of node ${nodeId} answered HTTP ${res.status}`);
      const identity: Record<string, unknown> = ((await res.json()) as { identity?: Record<string, unknown> }).identity ?? {};
      const { sessionName, senderAddress, rigName } = identity;
      if (typeof sessionName !== "string" || sessionName === "") return null;
      return { sessionName, senderAddress: typeof senderAddress === "string" && senderAddress !== "" ? senderAddress : null,
        rigName: typeof rigName === "string" && rigName !== "" ? rigName : null };
    } catch (err) {
      return unavailable(`the seat of node ${nodeId} couldn't be read: ${(err as Error).message}`);
    }
  };
  const seats = new Set<string>();
  const rigs = new Set<string>();
  const add = (seat: RoomSeat) => {
    seats.add(seat.sessionName);
    if (seat.senderAddress) seats.add(seat.senderAddress);
    if (seat.rigName) rigs.add(seat.rigName);
  };
  const mine = await seatOf(own.nodeId);
  if (mine === null) return notHere;
  if ("status" in mine) return mine;
  add(mine);
  let unread = 0;
  const others = [...new Set(room.map((binding) => binding.nodeId))].filter((nodeId) => nodeId !== own.nodeId);
  for (let at = 0; at < others.length; at += ROOM_SEAT_READS) {
    for (const other of await Promise.all(others.slice(at, at + ROOM_SEAT_READS).map(seatOf))) {
      if (other === null) continue;
      if ("status" in other) unread += 1;
      else add(other);
    }
  }
  return { seat: mine.sessionName, seats: [...seats], rigs: [...rigs].sort(), unread, networks: own.network ? [own.network] : [],
    binding: { id: own.id, basis: "connection", ...(own.enrollment !== null ? { enrollment: own.enrollment } : { hubUrl: own.hubUrl }) } };
}

/** Provider-owned removal, separate from ordinary MCP work grants. Core treats every reference/token as opaque. */
export interface BindingLeaveRequest {
  bindingId: string;
  hubSeat: string;
  provider: { id: string; installation: string; participant: string; remoteInstallation?: string };
  removalRevision: string;
  token: string;
}
export type BindingLeaveResult =
  | ({ removalRevision: string } & ({ removedAt: string } | { alreadyRemoved: true } | { superseded: true }))
  | { refused: true; code: string };

export type McpHttpOptions = {
  daemonUrl: string;
  host: string;
  port: number;
  tokenFile: string;
  /** Builds the daemon client for one request; sessionName is the grant's seat (absent: the env's), and principal the
   *  caller whose grant was checked. */
  clientFactory?: (daemonUrl: string, sessionName?: string, principal?: McpPrincipal, fileRoots?: readonly string[] | null) => DaemonClient;
  /** Grants come from an external grant service instead of the token file, which is then never read. */
  grantService?: GrantServiceOptions;
  /** Resolve opaque credentials per request, instead of a grant service or token file. No fallback on failure. */
  resolver?: CallerResolver;
  /** One budget for body reading, instance lookup, resolver and seat check (default 5000 ms); with a grant service, the
   *  same budget for reading a member grant's room. */
  resolverTimeoutMs?: number;
  /** Endpoint-owned introduction and static resources, beside Core's caller-scoped guidance. */
  instructions?: McpInstructionExtension;
  /** Handles POST /mcp/bindings/leave with its separate removal capability. No work-grant resolver/fallback is used.
   *  The provider authenticates/removes idempotently; Core bounds the body+hook by resolverTimeoutMs and echoes context. */
  onBindingLeave?: (request: BindingLeaveRequest, signal: AbortSignal) => Promise<BindingLeaveResult>;
  /** Operator-configured receiver for external callers omitting a task destination; never an authority grant. */
  taskDestination?: string;
  /** rig mcp serve --front-door: a caller that isn't external gets the front-door instructions, not the member workflow. */
  frontDoor?: boolean;
  /** The seat value rig mcp serve dropped as empty or unfilled, which rig_whoami names to a caller with no seat. */
  unfilledSeat?: UnfilledSeat;
  /** With grantService: OAuth discovery for clients that sign in with OAuth. The public resource this server is reached
   *  as and the authorization server that issues its keys, both served exactly as given. */
  oauth?: { resource: string; issuer: string };
  /** How often one seat's call is recorded (default 60 s). */
  presenceIntervalMs?: number;
  /** rig mcp serve --wait-ceiling: the longest one rig_queue_wait call may wait, in seconds. */
  queueWaitCeilingSeconds?: number;
};

function reply(res: http.ServerResponse, status: number, body: Record<string, unknown>, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "Content-Type": "application/json", ...headers }).end(JSON.stringify(body));
}

function readBody(req: http.IncomingMessage, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    let size = 0;
    let done = false;
    const chunks: Buffer[] = [];
    const finish = (error?: Error) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", aborted);
      if (error) { chunks.length = 0; reject(error); }
      else resolve(Buffer.concat(chunks).toString("utf8"));
    };
    const aborted = () => finish(new Error("request_cancelled"));
    req.on("data", (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) { finish(new Error("body_too_large")); return; }
      chunks.push(chunk);
    });
    req.once("end", () => finish());
    req.once("error", finish);
    signal?.addEventListener("abort", aborted, { once: true });
    if (signal?.aborted) aborted();
  });
}

export async function startMcpHttpServer(opts: McpHttpOptions): Promise<{ url: string; authenticated: boolean; close(): Promise<void> }> {
  const loopback = isLoopbackHost(opts.host);
  const service = opts.grantService;
  const resolver = opts.resolver;
  if (resolver && service) throw new McpHttpConfigError("Choose one caller resolver or grant service.");
  const resolverTimeout = opts.resolverTimeoutMs ?? 5_000;
  if (!Number.isFinite(resolverTimeout) || resolverTimeout <= 0 || resolverTimeout > 2_147_483_647) {
    throw new McpHttpConfigError("resolverTimeoutMs needs a positive timer duration in milliseconds.");
  }
  if (opts.taskDestination !== undefined) {
    if (!service && !resolver) throw new McpHttpConfigError("--task-destination needs --grant-service or a caller resolver");
    if (!/^[^\s@]+@[^\s@]+$/.test(opts.taskDestination) || opts.taskDestination.endsWith("@external")) {
      throw new McpHttpConfigError("--task-destination takes one local team seat, member@rig");
    }
  }
  const serviceUrl = service ? grantServiceUrl(service.url) : undefined;
  // The metadata describes the keys a grant service checks, so it's served only with one.
  if (opts.oauth && !service && !resolver) throw new McpHttpConfigError("--oauth-resource and --oauth-issuer need --grant-service or a caller resolver");
  const discovery = opts.oauth ? oauthDiscovery(opts.oauth) : undefined;
  const warnedBindings = new Set<string>();
  const warnedProfiles = new Set<string>();
  const loadGrants = () => readGrants(opts.tokenFile, grantName => {
    if (warnedBindings.has(grantName)) return;
    warnedBindings.add(grantName);
    console.error(`rig mcp serve --http: token-file grant ${JSON.stringify(grantName)} names an unusable person, so it has no person tools (rig_question_*)`);
  });
  const configured = resolver !== undefined || service !== undefined || loadGrants() !== null;
  if (!loopback && !configured) {
    throw new McpHttpConfigError(`Serving on ${opts.host} needs authentication: add a grant with rig mcp token add, then start again. With no grants, the server stays on loopback.`);
  }
  const makeClient = opts.clientFactory ?? ((url: string, sessionName?: string, principal?: McpPrincipal, fileRoots?: readonly string[] | null) =>
    new DaemonClient(url, sessionName === undefined ? undefined : { sessionName, ...(principal ? { principal } : {}), ...(fileRoots !== undefined ? { fileRoots } : {}) }));
  /** The shared roots a scoped caller's evidence may be attached from: its grant's, for every caller that isn't the owner.
   *  An owner, or a loopback caller with no grant, has no root grant and attaches as a local seat does. */
  const evidenceRoots = (access: McpAccess | undefined): readonly string[] | null | undefined => access ? (access.owner ? null : access.roots) : undefined;
  let boundPort = opts.port;
  // A token-file grant's last call, for rig_team's presence. An external caller isn't a team member, so none is kept.
  const presenceFile = nodePath.join(nodePath.dirname(opts.tokenFile), MCP_PRESENCE_FILE);
  const recordCall = presenceRecorder(presenceFile, opts.presenceIntervalMs);
  // Once auth has been configured here, a missing token file is a broken configuration, not a return to local-owner
  // mode: that takes a restart with no file. A beyond-loopback listener always starts with auth.
  let authSeen = configured;
  // The instance a grant key must be bound to: the self id of the daemon whose seats this server acts on, read from that
  // daemon, never from a caller. Kept once known.
  let instance: string | undefined;
  const instanceId = async (signal?: AbortSignal): Promise<string | undefined> => {
    if (instance) return instance;
    try {
      const res = await fetch(`${opts.daemonUrl.replace(/\/+$/, "")}/healthz`, {
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(2_000)]) : AbortSignal.timeout(2_000),
      });
      const self = res.ok ? ((await res.json()) as { selfHostId?: unknown }).selfHostId : undefined;
      if (typeof self === "string" && INSTANCE_ID.test(self)) instance = self;
    } catch { /* Unknown: refused below, and asked again on the next request. */ }
    return instance;
  };
  // A 401 names the realm. With OAuth discovery it also points at the metadata, and says invalid_token when a bearer
  // credential was presented and refused (RFC 6750 §3); a request with none gets no error.
  const refuse = (res: http.ServerResponse, refusal: Refusal, presented = false): void => {
    // The detail stays in this server's log: the reply goes to a caller not yet authenticated.
    if (refusal.log) console.error(`rig mcp serve --http: ${refusal.log}`);
    const challenge = !discovery ? 'Bearer realm="openrig"' : `${discovery.challenge}${presented ? ', error="invalid_token"' : ""}`;
    reply(res, refusal.status, { error: refusal.error, message: refusal.message }, refusal.status === 401 ? { "WWW-Authenticate": challenge } : {});
  };
  // One handler for both protocol revisions: a request carrying 2026-07-28's per-request envelope is served as that
  // revision, anything else (initialize and the rest of 2025) statelessly as before. Each request gets a fresh server for
  // the caller decided below, handed over as the request's authInfo. A caller with no seat writes as this process's one
  // unknown sender, so its later requests carry the label rig_whoami named and a same-id create retry matches.
  const unknownSender = mintUnknownSender();
  // Legacy HTTP is stateless: cancellation arrives on a separate request/server instance.
  // Bind only active queue waits to the authenticated credential and RPC id, never another caller's wait.
  const queueWaits = new Map<string, Set<AbortController>>();
  const mcpHandler = createMcpHandler(({ authInfo }) => {
    const caller = (authInfo?.extra as { caller?: RequestCaller } | undefined)?.caller;
    // Never a default seat: a request reaches the handler only with its caller decided.
    if (!caller) throw new Error("a request reached the MCP handler without its caller");
    // A grant that names its person gets a client acting as them, which records only their answers to the team.
    const person = caller.access?.external ? caller.access.external.person : caller.access?.room ? caller.access.room.person : caller.access?.person;
    const client = makeClient(opts.daemonUrl, caller.seat, caller.principal, evidenceRoots(caller.access));
    const proofSeat = caller.credential && caller.access?.external ? caller.seat : undefined;
    return createMcpServer(client, { seat: caller.seat, access: caller.access, principalSource: caller.principal?.source,
      requestSignal: caller.signal, instructions: opts.instructions,
      taskDestination: opts.taskDestination, presenceFile: () => presenceFile, frontDoor: opts.frontDoor === true,
      unknownSender, ...(opts.unfilledSeat ? { unfilledSeat: opts.unfilledSeat } : {}),
      ...(opts.queueWaitCeilingSeconds !== undefined ? { queueWaitCeilingSeconds: opts.queueWaitCeilingSeconds } : {}),
      ...(caller.seats ? { seats: caller.seats } : {}), ...(caller.credential ? { handleKey: caller.credential } : {}),
      ...(proofSeat ? { submitStartupProof: async ({ challengeId, answer }) => {
        // Use the daemon's private endpoint record, never the incoming grant key or a seat's inherited hook credential.
        const endpoint = resolveStartupProofEndpoint({ env: { OPENRIG_HOME: getOpenRigHome() } });
        if (!endpoint || new URL(endpoint.baseUrl).origin !== new URL(client.baseUrl).origin) {
          return { status: 503, data: { ok: false, code: "startup_proof_unconfigured", error: "This MCP server has no activity endpoint for its daemon." } };
        }
        return client.post("/api/activity/hooks", { eventFamily: "startup_proof", sessionName: proofSeat, challengeId, answer }, {
          headers: { Authorization: `Bearer ${endpoint.token}` }, signal: caller.signal, redirect: "error",
        });
      } } : {}),
      ...(person ? { personClient: makeClient(opts.daemonUrl, `${person}@external`, caller.principal, evidenceRoots(caller.access)) } : {}) });
  });
  const serveMcp = toNodeHandler(mcpHandler);
  const bearer = (req: http.IncomingMessage): string | undefined => /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? "")?.[1];
  const NO_BEARER = "This server needs a bearer credential: Authorization: Bearer <token>.";

  type AuthenticatedCaller = { seat: string; seats?: readonly string[]; access: McpAccess; principal: McpPrincipal };
  /** An authority names an existing seat, including a materialized node with no session. Never create or launch it. */
  const checkedSeat = async (caller: AuthenticatedCaller, signal?: AbortSignal): Promise<AuthenticatedCaller | Refusal> => {
    try {
      const res = await fetch(`${opts.daemonUrl.replace(/\/+$/, "")}/api/whoami?${new URLSearchParams({ sessionName: caller.seat, compact: "1" }).toString()}`,
        { signal: signal ?? AbortSignal.timeout(5_000) });
      if (signal?.aborted) return unavailable("the caller seat check was cancelled");
      if (res.status === 404) {
        // whoami knows a seat by its sessions, and a seat created without a launch has none yet: it's then this daemon's
        // node of exactly that name, or it isn't here.
        const node = await nodeSeat(makeClient(opts.daemonUrl), caller.seat);
        if (node === "absent") return { status: 503, error: "seat_unavailable", message: "This connection's seat isn't on this instance yet.", log: `The caller authority named seat ${caller.seat}, which this daemon doesn't have` };
        if (node !== "found") return node;
      } else if (!res.ok) return unavailable(`the seat check for ${caller.seat} answered HTTP ${res.status}`);
    } catch (err) {
      return unavailable(`the seat check for ${caller.seat} failed: ${(err as Error).message}`);
    }
    return caller;
  };

  const serviceRequestCaller = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<AuthenticatedCaller | Refusal> => {
    const key = bearer(req);
    if (!key) return unauthenticated(NO_BEARER);
    if (!GRANT_KEY.test(key)) return unauthenticated(NOT_VALID_HERE);
    const self = await instanceId();
    if (!self) return unavailable("this daemon reports no self id, so a grant key can't be checked against this instance");
    const caller = await grantServiceCaller(service!, serviceUrl!, key, self);
    if (!("seat" in caller)) return caller;
    if (!caller.member) return checkedSeat(caller);
    // A member acts as its own bound seat here, inside its room: the seat check is the binding's. The room is read within
    // one budget, as a caller resolver's answer is: it ends when the request does, or after resolverTimeout, and every
    // read in it stops then.
    const budget = new AbortController();
    const disconnect = () => { if (!res.writableFinished) budget.abort(); };
    res.once("close", disconnect);
    const timer = setTimeout(() => budget.abort(), resolverTimeout);
    timer.unref();
    let room: Awaited<ReturnType<typeof memberRoom>>;
    try {
      room = await memberRoom(opts.daemonUrl, caller.member, budget.signal);
    } finally {
      clearTimeout(timer);
      res.off("close", disconnect);
    }
    if ("status" in room) return room;
    return { seat: room.seat, principal: caller.principal, access: { ...caller.access,
      room: { seats: room.seats, rigs: room.rigs, hubSeat: caller.member.hubSeat, connection: caller.member.connection, networks: room.networks, binding: room.binding,
        ...(caller.member.person ? { person: caller.member.person } : {}), ...(room.unread > 0 ? { unreadSeats: room.unread } : {}) } } };
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const { pathname } = new URL(req.url ?? "/", "http://localhost");
    // The OAuth metadata is static and public: served before any credential or grant-service call, whatever the Host.
    if (discovery && req.method === "GET" && pathname === discovery.path) {
      reply(res, 200, discovery.document);
      return;
    }
    if (pathname === "/mcp/bindings/leave" && opts.onBindingLeave) {
      if (req.method !== "POST") { reply(res, 405, { error: "method_not_allowed" }, { Allow: "POST" }); return; }
      const token = req.headers.authorization?.match(/^Bearer ([^\s]+)$/i)?.[1];
      if (!token) { reply(res, 401, { error: "removal_credential_required" }); return; }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), resolverTimeout); timer.unref?.();
      const stop = () => controller.abort();
      req.once("aborted", stop); res.once("close", stop);
      const bounded = <T>(operation: Promise<T>): Promise<T> => Promise.race([operation, new Promise<T>((_resolve, reject) => {
        controller.signal.addEventListener("abort", () => reject(new Error("removal_unavailable")), { once: true });
        if (controller.signal.aborted) reject(new Error("removal_unavailable"));
      })]);
      try {
        let body: Record<string, unknown>;
        try { body = JSON.parse(await readBody(req, controller.signal)) as Record<string, unknown>; }
        catch (error) {
          reply(res, controller.signal.aborted ? 503 : (error as Error).message === "body_too_large" ? 413 : 400, { error: "invalid_removal_request" }); return;
        }
        const provider = body?.provider as Record<string, unknown> | undefined;
        if (!body || ["bindingId", "hubSeat", "removalRevision"].some((k) => typeof body[k] !== "string" || !(body[k] as string).trim())
          || !provider || ["id", "installation", "participant"].some((k) => typeof provider[k] !== "string" || !(provider[k] as string).trim())
          || (provider.remoteInstallation !== undefined && (typeof provider.remoteInstallation !== "string" || !provider.remoteInstallation.trim()))) {
          reply(res, 400, { error: "invalid_removal_request" }); return;
        }
        const context = { bindingId: body.bindingId as string, hubSeat: body.hubSeat as string, removalRevision: body.removalRevision as string,
          provider: { id: provider.id as string, installation: provider.installation as string, participant: provider.participant as string,
            ...(provider.remoteInstallation === undefined ? {} : { remoteInstallation: provider.remoteInstallation as string }) } };
        const outcome = await bounded(Promise.resolve().then(() => opts.onBindingLeave!({ ...context, token }, controller.signal)));
        if ("refused" in outcome && outcome.refused) {
          reply(res, 403, { ...context, refused: true, code: /^[a-zA-Z0-9_-]{1,80}$/.test(outcome.code) ? outcome.code : "provider_refused" }); return;
        }
        const receipt = outcome as { removalRevision?: unknown; removedAt?: unknown; alreadyRemoved?: unknown; superseded?: unknown };
        const outcomes = [typeof receipt.removedAt === "string" && receipt.removedAt.length > 0, receipt.alreadyRemoved === true, receipt.superseded === true].filter(Boolean).length;
        if (receipt.removalRevision !== context.removalRevision || outcomes !== 1) { reply(res, 503, { error: "invalid_removal_receipt" }); return; }
        reply(res, 200, { ...context, ...(typeof receipt.removedAt === "string" ? { removedAt: receipt.removedAt } : receipt.alreadyRemoved === true ? { alreadyRemoved: true } : { superseded: true }) });
      } catch { if (!res.destroyed && !res.writableEnded) reply(res, 503, { error: "removal_unavailable" }); }
      finally { clearTimeout(timer); req.off("aborted", stop); res.off("close", stop); }
      return;
    }
    if (pathname !== "/mcp") {
      reply(res, 404, { error: "not_found", message: "The MCP endpoint is /mcp." });
      return;
    }
    const controller = new AbortController();
    const disconnect = () => { if (!res.writableFinished) controller.abort(); };
    res.once("close", disconnect);
    res.once("finish", () => res.off("close", disconnect));
    let access: McpAccess | undefined;
    let seat: string | undefined;
    let seats: readonly string[] | undefined;
    let principal: McpPrincipal | undefined;
    let authenticated = false;
    let body: unknown;
    let bodyError: "body_too_large" | "parse_error" | undefined;
    const readRequestBody = async (signal?: AbortSignal) => {
      if (req.method !== "POST") return;
      try { body = JSON.parse(await readBody(req, signal)); }
      catch (err) { bodyError = (err as Error).message === "body_too_large" ? "body_too_large" : "parse_error"; }
    };
    if (resolver) {
      const key = bearer(req);
      if (!key) { refuse(res, unauthenticated(NO_BEARER)); return; }
      const resolution = new AbortController();
      const disconnect = () => { if (!res.writableFinished) resolution.abort(); };
      res.once("close", disconnect);
      const timer = setTimeout(() => resolution.abort(), resolverTimeout);
      timer.unref();
      const cancelled = () => unavailable("the caller resolver failed or exceeded its request budget");
      let abort!: () => void;
      const interrupted = new Promise<Refusal>(resolve => {
        abort = () => resolve(cancelled());
        resolution.signal.addEventListener("abort", abort, { once: true });
      });
      let caller: AuthenticatedCaller | Refusal;
      try {
        // The race also bounds a resolver or injected client that ignores its AbortSignal. Late answers are unused.
        caller = await Promise.race([interrupted, (async (): Promise<AuthenticatedCaller | Refusal> => {
          await readRequestBody(resolution.signal);
          if (resolution.signal.aborted) return cancelled();
          const self = await instanceId(resolution.signal);
          if (!self) return unavailable("this daemon reports no instance id for caller resolution");
          if (resolution.signal.aborted) return cancelled();
          const messages = Array.isArray(body) ? body : [body];
          const methods = messages.flatMap(message => message && typeof message === "object" && typeof message.method === "string" ? [message.method] : []);
          const value = await resolver({ bearer: key, instance: self, methods, signal: resolution.signal });
          if (resolution.signal.aborted) return cancelled();
          const answer = normalizeCallerResolution(value);
          if (!answer) return unavailable("the caller resolver returned an unusable answer");
          if (!answer.ok) return ["unknown", "revoked", "expired", "wrong_instance"].includes(answer.refusal)
            ? unauthenticated(answer.message ?? NOT_VALID_HERE)
            : unavailable("the caller resolver cannot answer this request");
          return checkedSeat(answer, resolution.signal);
        })().catch(cancelled)]);
      } finally {
        clearTimeout(timer);
        resolution.signal.removeEventListener("abort", abort);
        res.off("close", disconnect);
      }
      if (res.destroyed) return;
      if (!("seat" in caller)) { refuse(res, caller, true); return; }
      ({ access, seat, seats, principal } = caller);
      authenticated = true;
    } else if (service) {
      const caller = await serviceRequestCaller(req, res);
      if (res.destroyed) return;
      if (!("seat" in caller)) { refuse(res, caller, bearer(req) !== undefined); return; }
      ({ access, seat, seats, principal } = caller);
      authenticated = true;
    } else {
      let grants: McpGrant[] | null;
      try {
        grants = loadGrants();
        if (grants === null && authSeen) throw new Error(`${opts.tokenFile} is gone after auth was configured; restore it, or restart with no token file to serve loopback unauthenticated`);
      } catch (err) {
        // The detail stays in this server's log: the reply goes to a caller not yet authenticated.
        console.error(`rig mcp serve --http: the token file can't be read: ${(err as Error).message}`);
        reply(res, 500, { error: "auth_config_unreadable", message: "The token file can't be read." });
        return;
      }
      if (grants !== null) authSeen = true;
      if (grants !== null) {
        const token = bearer(req);
        const heldGrant = token ? grantFor(grants, token) : null;
        if (!heldGrant) {
          refuse(res, unauthenticated(token ? NOT_VALID_HERE : NO_BEARER));
          return;
        }
        let grant: McpGrant;
        const lookupTimer = setTimeout(() => controller.abort(), resolverTimeout);
        lookupTimer.unref?.();
        try {
          grant = await resolveGrantSeatIdentities(heldGrant, async (nodeId) => {
            const response = await fetch(`${opts.daemonUrl.replace(/\/+$/, "")}/api/whoami?${new URLSearchParams({ nodeId, compact: "1" })}`,
              { signal: controller.signal });
            if (!response.ok) return null;
            const value: unknown = await response.json();
            if (!value || typeof value !== "object" || !("identity" in value) || !value.identity || typeof value.identity !== "object") return null;
            const identity = value.identity;
            if (!("nodeId" in identity) || identity.nodeId !== nodeId || !("sessionName" in identity)
              || typeof identity.sessionName !== "string" || !identity.sessionName) return null;
            // A removed/archived node may still have a saved name. It must not borrow that name's later holder.
            const named = await fetch(`${opts.daemonUrl.replace(/\/+$/, "")}/api/whoami?${new URLSearchParams({ sessionName: identity.sessionName, compact: "1" })}`,
              { signal: controller.signal });
            if (!named.ok) return null;
            const current: unknown = await named.json();
            return current && typeof current === "object" && "identity" in current && current.identity && typeof current.identity === "object"
              && "nodeId" in current.identity && current.identity.nodeId === nodeId ? identity.sessionName : null;
          });
        } catch {
          refuse(res, { status: 503, error: "seat_unavailable", message: "This grant's seat identity is unavailable.", log: "A pinned token-file seat could not be resolved" });
          return;
        } finally { clearTimeout(lookupTimer); }
        access = { principal: grant.name, owner: grant.owner === true, rigs: grant.rigs ?? [], roots: grant.roots ?? [], workspace: grant.workspace === true,
          ...(grant.person !== undefined ? { person: grant.person } : {}) };
        const profile = localCallerProfile(grant, (field, repair) => {
          const key = `${grant.name}\u0000${field}\u0000${repair}`;
          if (warnedProfiles.has(key)) return;
          warnedProfiles.add(key);
          console.error(`rig mcp serve --http: token-file grant ${JSON.stringify(grant.name)}, field ${JSON.stringify(field)}: ${repair}`);
        });
        if (profile.objects !== undefined) access = { ...access, owner: false, workspace: false,
          external: { objects: profile.objects, ...(profile.peerSeats !== undefined ? { peerSeats: profile.peerSeats } : {}),
            ...(grant.person !== undefined ? { person: grant.person } : {}) } };
        if (profile.readOnly) access.readOnly = true;
        if (profile.newWorkRetryAfterSeconds !== undefined) access.newWorkRetryAfterMs = profile.newWorkRetryAfterSeconds * 1000;
        seat = grant.seat;
        seats = grant.seats;
        // A token-file grant has a name and nothing more: no grant id or version is invented for it.
        principal = { source: "file", id: grant.name };
        authenticated = true;
        recordCall(grant.seat, grant.name);
      }
    }
    if (!resolver) await readRequestBody();
    if (bodyError) {
      const tooLarge = bodyError === "body_too_large";
      reply(res, tooLarge ? 413 : 400, { jsonrpc: "2.0", error: { code: -32700, message: tooLarge ? "Request body too large" : "Parse error" }, id: null });
      return;
    }
    // With no auth (loopback only), refuse a Host that isn't loopback, as a page reaching localhost through DNS rebinding
    // or a forward from elsewhere would send. With auth, the credential is the check, so a tunnel's Host is fine. The SDK's
    // handler checks no Host, so this is the refusal its 1.x transport gave.
    if (!authenticated && ![`127.0.0.1:${boundPort}`, `localhost:${boundPort}`, `[::1]:${boundPort}`].includes(req.headers.host ?? "")) {
      reply(res, 403, { jsonrpc: "2.0", error: { code: -32000, message: `Invalid Host header: ${req.headers.host}` }, id: null });
      return;
    }
    const credential = createHash("sha256").update(bearer(req) ?? "local-owner").digest("hex");
    const keyFor = (id: string | number) => JSON.stringify([credential, id]);
    const cancel = cancelCall.safeParse(body);
    if (cancel.success) for (const wait of queueWaits.get(keyFor(cancel.data.params.requestId)) ?? []) wait.abort();
    const call = queueWaitCall.safeParse(body);
    const key = call.success ? keyFor(call.data.id) : undefined;
    if (key !== undefined) {
      const active = queueWaits.get(key) ?? new Set<AbortController>();
      active.add(controller);
      queueWaits.set(key, active);
    }
    const caller: RequestCaller = { seat, access, principal, signal: controller.signal,
      ...(authenticated ? { credential } : {}), ...(seats && seats.length > 0 ? { seats } : {}) };
    (req as http.IncomingMessage & { auth?: AuthInfo }).auth = { token: "", clientId: principal?.id ?? "local-owner", scopes: [], extra: { caller } };
    try { await serveMcp(req, res, body); }
    finally {
      if (key !== undefined) {
        const active = queueWaits.get(key);
        active?.delete(controller);
        if (active?.size === 0) queueWaits.delete(key);
      }
    }
  };

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) reply(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: (err as Error).message }, id: null });
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host, () => { server.off("error", reject); resolve(); });
  });
  boundPort = (server.address() as { port: number }).port;
  const shownHost = opts.host.includes(":") && !opts.host.startsWith("[") ? `[${opts.host}]` : opts.host;
  return {
    url: `http://${shownHost}:${boundPort}/mcp`,
    authenticated: configured,
    close: async () => {
      await new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); });
      await mcpHandler.close();
    },
  };
}
