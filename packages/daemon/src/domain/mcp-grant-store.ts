import fs from "node:fs";
import nodePath from "node:path";
import { createHash } from "node:crypto";
import { getOpenRigHome } from "../openrig-compat.js";

/** A person's gateway entity id, as the daemon's registry takes it (ENTITY_ID_PATTERN): their address is <id>@external. */
export const MCP_PERSON_ENTITY_ID = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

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

export type StoredMcpGrant = Omit<McpGrant, "person"> & { person?: unknown };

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
export function readStoredGrants(file: string, onMalformedSeatNodes?: (name: string) => void): StoredMcpGrant[] | null {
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
  return parsed.principals.flatMap((entry: unknown, index: number) => {
    if (!isGrant(entry)) {
      const base = entry && typeof entry === "object" ? { ...entry, seatNodes: undefined } : entry;
      if (onMalformedSeatNodes && isGrant(base)) { onMalformedSeatNodes(base.name); return []; }
      throw new Error(`${file}: grant ${index + 1} is malformed; each needs a name, a tokenSha256, a non-blank seat, and lists of rigs and roots`);
    }
    return [entry];
  });
}

/** Authentication omits a malformed identity map without disabling other callers or treating an empty list as no auth.
 * Writers keep their strict read, so editing a grant never discards another malformed entry. */
export function readGrants(file: string, onUnusablePerson?: (grantName: string) => void): McpGrant[] | null {
  return readStoredGrants(file, name => console.error(`rig mcp serve --http: grant ${JSON.stringify(name)} has malformed seatNodes and is refused.`))?.map(({ person, seats, ...stored }) => {
    // Only the usable further seats: non-blank strings. A grant with none acts as its one seat, as before.
    const usable = Array.isArray(seats) ? [...new Set((seats as unknown[]).flatMap((s) => typeof s === "string" && s.trim() ? [s.trim()] : []))] : [];
    const grant = usable.length > 0 ? { ...stored, seats: usable } : stored;
    if (typeof person === "string" && MCP_PERSON_ENTITY_ID.test(person)) return { ...grant, person };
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

export function writeGrants(file: string, grants: StoredMcpGrant[]): void {
  fs.mkdirSync(nodePath.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, `${JSON.stringify({ principals: grants }, null, 2)}\n`, { mode: 0o600 });
  fs.renameSync(temp, file);
  fs.chmodSync(file, 0o600);
}

/** Pin a preview's local names before its database cutover, under the normal grant writer lock. This changes no
 * credential or capability. If the later cutover fails, the pins still name the same seats and are safe to retry.
 * Only explicit seat fields are considered; roots, rigs, object ids and arbitrary text are never rewritten. */
export function pinGrantSeatIdentities(file: string, identities: Readonly<Record<string, string>>, expectedCheck?: string,
  afterPin?: () => void): Promise<void> {
  return withGrantsLock(file, () => {
    const grants = readStoredGrants(file);
    if (expectedCheck !== undefined && grantSeatPinCheck(grants, identities) !== expectedCheck) throw new Error("The token grants changed since preview");
    if (!grants) { afterPin?.(); return; }
    let changed = false;
    for (const grant of grants) {
      for (const { address: name, nodeId: node } of renameGrantReferences(grant, identities)) {
        if (!node) throw new Error("A grant's seat identity must not be empty");
        const known = grant.seatNodes?.[name];
        // A spelling can belong to a later seat; an earlier holder's token stays pinned to its own identity.
        if (known !== undefined) continue;
        grant.seatNodes = { ...grant.seatNodes, [name]: node };
        changed = true;
      }
    }
    if (changed) writeGrants(file, grants);
    afterPin?.();
  });
}

/** Read-only rename inventory, with no credential hashes or grant secrets in the returned view. */
export function previewGrantSeatIdentities(file: string, identities: Readonly<Record<string, string>>): {
  check: string; grants: Array<{ name: string; references: Array<{ address: string; nodeId: string }> }>;
} {
  const grants = readStoredGrants(file);
  return { check: grantSeatPinCheck(grants, identities), grants: (grants ?? []).flatMap(grant => {
    const references = renameGrantReferences(grant, identities);
    return references.length ? [{ name: grant.name, references }] : [];
  }) };
}

/** Pin and preview share identity selection, including a pin filed under a name freed by an earlier rename. */
function renameGrantReferences(grant: StoredMcpGrant, identities: Readonly<Record<string, string>>): Array<{ address: string; nodeId: string }> {
  const nodes = new Set(Object.values(identities));
  return [...new Set([grant.seat, ...(Array.isArray(grant.seats) ? grant.seats : []), ...(Array.isArray(grant.peerSeats) ? grant.peerSeats : [])])].flatMap(address => {
    const pinned = grant.seatNodes?.[address];
    const nodeId = pinned ?? identities[address];
    return nodeId !== undefined && (pinned !== undefined ? nodes.has(pinned) : Object.hasOwn(identities, address)) ? [{ address, nodeId }] : [];
  });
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
