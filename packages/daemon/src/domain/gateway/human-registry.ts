// OPR gateway M1 A3 — human specs: file-per-human FRAGMENTS + a GENERATED registry
// projection. Schema sealed in GATEWAY-M1-A3-ENTITY-SCHEMA (b2a2594b, supersedes
// e499dab6): prefs are PER-ENTITY (loudness once per human) and `role` is PER-BINDING
// (routing / default delivery channel) — two DISTINCT axes.
//
// TRUTH MODEL (design-record §7 / plan §1): each human is one YAML fragment at
// <home>/gateway/humans/<entityId>.yaml. The registry is a GENERATED PROJECTION of
// the fragments (humans.generated.yaml) — NEVER hand-edited; the fragment is truth.
// The projection carries a DO-NOT-EDIT header and a drift pin (mirrors the
// attestation-lineage.generated codegen convention). Admission/resolution is the
// A1/A4 gateway's job — this module only owns the fragment + projection contract.
//
// Validation is add-time == load-time (the hosts-registry entry pattern): the SAME
// validateHumanFragment runs on `add` and on load, so a present-but-invalid fragment
// is a loud error, never silently projected.

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, dirname, isAbsolute } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { getOpenRigHome } from "../../openrig-compat.js";
import { DispatchBuffer } from "./dispatch-buffer.js";
import { parseSessionName } from "../session-name.js";
import { getSelfHostId } from "../hosts/fanout-contract.js";
import { canonicalSenderSession } from "../../routes/require-sender-identity.js";

// ── Schema (closed enums; extend only additively behind the contract) ──
export const HUMAN_ENTITY_CLASSES = new Set(["human"]);          // M1's only class
export const HUMAN_CONNECTOR_KINDS = new Set(["slack", "relay"]);
export type HumanConnectorKind = "slack" | "relay";
export const HUMAN_BINDING_ROLES = new Set(["primary", "secondary"]);
export const HUMAN_DELIVERY_CLASSES = new Set(["A", "B", "C", "D"]);
// entityId is the fragment key + filename: a stable slug that survives platform
// renames. Lowercase alnum + separators, no path chars (it is spliced into a path).
export const ENTITY_ID_PATTERN = /^[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?$/;
// The registered @external ref shape (the section2 registered mode). A registry
// fragment's address is <entityId>@external by convention; literal-scheme addresses
// (slack:U...@external) are one-off ADDRESSES, never registry entries.
export const ADDRESS_DOMAIN = "external";

// Closed key sets — a typo'd field must fail LOUD, never silently degrade behavior.
const ALLOWED_FRAGMENT_KEYS = new Set(["entityId", "class", "displayName", "address", "connectorBindings", "prefs", "subscriptions"]);
const ALLOWED_BINDING_KEYS = new Set(["kind", "connectorRef", "secretsRef", "role", "handle"]);
// A connector handle (M1 A6 v3 schema 9e468b2f): the platform-native id of the human ON that
// connector (e.g. a Slack user id). Constrained so it can never forge a session ref (no ':' / '@'
// / whitespace) — it is compared to an inbound sender id and spliced into teaching text.
export const HANDLE_PATTERN = /^[A-Za-z0-9._-]+$/;
const ALLOWED_PREFS_KEYS = new Set(["deliveryClass", "away", "availability", "permissionAlertDelayMinutes"]);
/** A person's delay before a permission-prompt alert posts to them (#5234): whole minutes, 1 or more. */
function isPermissionAlertDelay(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1;
}

/** Attention subscriptions: where a person's items go besides Steering and the TUI, each a saved filter plus a
 *  destination. The first is Slack's, with two preset filters. Field filters and channel destinations extend these
 *  objects later without a migration. */
export const SUBSCRIPTION_PRESETS = ["every-ask", "urgent-only"] as const;
export type SubscriptionPreset = (typeof SUBSCRIPTION_PRESETS)[number];
/** With no Slack subscription authored, every ask posts, as before subscriptions existed, so nothing changes on upgrade. */
export const DEFAULT_SLACK_PRESET: SubscriptionPreset = "every-ask";
export interface AttentionSubscription {
  /** Where matching items go: the person's Slack binding. */
  destination: { connector: "slack" };
  /** Which items: `every-ask` (every ask to them) or `urgent-only` (asks marked --alert, which carry HUMAN_ALERT_TAG). */
  filter: { preset: SubscriptionPreset };
}
const ALLOWED_SUBSCRIPTION_KEYS = new Set(["destination", "filter"]);

/** The person's Slack subscription preset, and whether they authored it. */
export function slackSubscriptionFor(human: Pick<HumanFragment, "subscriptions"> | undefined): { preset: SubscriptionPreset; source: "authored" | "default" } {
  const authored = human?.subscriptions?.find((sub) => sub.destination.connector === "slack");
  return authored ? { preset: authored.filter.preset, source: "authored" } : { preset: DEFAULT_SLACK_PRESET, source: "default" };
}

function validateSubscriptions(value: unknown): { ok: true; subscriptions: AttentionSubscription[] } | { ok: false; error: string } {
  if (!Array.isArray(value)) return { ok: false, error: "subscriptions must be a list of { destination, filter }" };
  const subscriptions: AttentionSubscription[] = [];
  for (const [i, sub] of value.entries()) {
    const where = `subscriptions[${i}]`;
    if (!isObj(sub)) return { ok: false, error: `${where} must be a mapping { destination, filter }` };
    const uk = unknownKey(sub, ALLOWED_SUBSCRIPTION_KEYS);
    if (uk) return { ok: false, error: `${where} has unknown key "${uk}" — allowed: destination, filter` };
    const { destination, filter } = sub;
    if (!isObj(destination) || unknownKey(destination, new Set(["connector"])) || destination.connector !== "slack") {
      return { ok: false, error: `${where}.destination must be { connector: slack } (the person's Slack binding)` };
    }
    if (!isObj(filter) || unknownKey(filter, new Set(["preset"])) || typeof filter.preset !== "string"
      || !(SUBSCRIPTION_PRESETS as readonly string[]).includes(filter.preset)) {
      return { ok: false, error: `${where}.filter must be { preset: ${SUBSCRIPTION_PRESETS.join("|")} }` };
    }
    if (subscriptions.some((s) => s.destination.connector === "slack")) return { ok: false, error: `${where}: one Slack subscription per person` };
    subscriptions.push({ destination: { connector: "slack" }, filter: { preset: filter.preset as SubscriptionPreset } });
  }
  return { ok: true, subscriptions };
}

/** The tag an ask created or handed off with humanAlert (`--alert`) carries: it stands out in Slack, as an interrupt,
 *  under every setting. */
export const HUMAN_ALERT_TAG = "human-alert";

/** The ask's tags, with HUMAN_ALERT_TAG exactly when this create or handoff is marked alert-worthy: an inherited one is
 *  dropped, so `--alert` decides per item. */
export function withHumanAlertTag(tags: string[] | null | undefined, humanAlert: boolean | undefined): string[] | null {
  const rest = (tags ?? []).filter((tag) => tag !== HUMAN_ALERT_TAG);
  if (humanAlert === true) return [...rest, HUMAN_ALERT_TAG];
  return tags ? rest : null;
}
// OPR.0.5.6.1 — the availability enum the delivery rules engine consumes.
// Legacy `away: true` reads as availability=away ONLY when availability is
// whole-field-absent (the D1 convention); a present-but-conflicting pair is
// refused at validation, never silently resolved.
export const HUMAN_AVAILABILITY_MODES = new Set(["available", "focus", "away", "off"]);
function unknownKey(obj: Record<string, unknown>, allowed: Set<string>): string | undefined {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) return k;
  return undefined;
}

export interface HumanConnectorBinding {
  kind: HumanConnectorKind;
  connectorRef: string;
  /** POINTER at the connector's vault (secrets-on-connector) — NEVER the secret. */
  secretsRef: string;
  /** Per-BINDING routing: EXACTLY ONE primary per entity = the default channel. */
  role: "primary" | "secondary";
  /** A6 v3: the platform-native id of this human on the connector (e.g. Slack user id).
   *  OPTIONAL — a handle-less binding is OUTBOUND-ONLY (delivery works; it is NOT
   *  inbound-resolvable, so an inbound event on it fails admission LOUDLY). REQUIRED to be
   *  inbound-resolvable. UNIQUE per kind (Slack) or per connectorRef (relay) across ALL
   *  bindings of ALL humans (one platform id = one human; a duplicate is a registration
   *  conflict, REFUSED). */
  handle?: string;
}

function handleScopeKey(binding: Pick<HumanConnectorBinding, "kind" | "connectorRef"> & { handle: string }): string {
  return binding.kind === "relay"
    ? JSON.stringify(["relay", binding.connectorRef, binding.handle])
    : `${binding.kind}:${binding.handle}`;
}

function handleScopeLabel(binding: Pick<HumanConnectorBinding, "kind" | "connectorRef"> & { handle: string }): string {
  return binding.kind === "relay"
    ? `relay (${binding.connectorRef}) handle "${binding.handle}"`
    : `${binding.kind} handle "${binding.handle}"`;
}

export interface HumanPrefs {
  /** Per-ENTITY loudness — a SELECTION from the notifications register (spec §6);
   *  A3 carries it, never redefines it. Forward-compatible if the register grows. */
  deliveryClass: "A" | "B" | "C" | "D";
  /** The AWAY preset (optional; LEGACY spelling — availability=away supersedes).
   *  Read via the engine's resolveAvailability: consulted only when
   *  `availability` is whole-field-absent. */
  away?: boolean;
  /** OPR.0.5.6.1 — availability mode (available | focus | away | off). */
  availability?: "available" | "focus" | "away" | "off";
  /** #5234 — whole minutes (1 or more) to wait before OpenRig's automatic alert that a seat is at
   *  a permission prompt posts to this person. Nothing posts if the prompt is answered during the wait. Absent: the alert
   *  posts at once, as before. */
  permissionAlertDelayMinutes?: number;
}

export interface HumanFragment {
  entityId: string;
  class: "human";
  displayName: string;
  /** The registered @external ref, = <entityId>@external by convention. */
  address: string;
  connectorBindings: HumanConnectorBinding[];
  prefs: HumanPrefs;
  /** Attention subscriptions (one per connector for now); none means the default Slack subscription. */
  subscriptions?: AttentionSubscription[];
}

export type ValidateResult =
  | { ok: true; fragment: HumanFragment }
  | { ok: false; error: string };

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** add-time == load-time validation. Returns the typed fragment or a loud error.
 *  Structural + closed-enum + the two cross-field invariants (>=1 binding,
 *  exactly-one-primary-per-entity). Does NOT touch the filesystem. */
export function validateHumanFragment(raw: unknown): ValidateResult {
  if (!isObj(raw)) return { ok: false, error: "human fragment must be a mapping" };
  const uk = unknownKey(raw, ALLOWED_FRAGMENT_KEYS);
  if (uk) return { ok: false, error: `unknown fragment key "${uk}" — allowed: ${[...ALLOWED_FRAGMENT_KEYS].join(", ")} (a typo must not silently degrade)` };
  const { entityId, class: cls, displayName, address, connectorBindings, prefs, subscriptions: rawSubscriptions } = raw;

  if (typeof entityId !== "string" || !ENTITY_ID_PATTERN.test(entityId)) {
    return { ok: false, error: `entityId "${String(entityId)}" must be a lowercase slug (a-z0-9._- , no leading/trailing separator)` };
  }
  if (cls !== "human") {
    return { ok: false, error: `class "${String(cls)}" is not a known entity class (M1: ${[...HUMAN_ENTITY_CLASSES].join(", ")})` };
  }
  if (typeof displayName !== "string" || displayName.length === 0) {
    return { ok: false, error: "displayName must be a non-empty string" };
  }
  if (typeof address !== "string" || address.length === 0) {
    return { ok: false, error: "address must be a non-empty string (the registered @external ref)" };
  }
  // Registered-mode pin: the address is <entityId>@external (collision-free, ties the
  // ref to the fragment key). Not a loose @external match — mike@externalx is NOT a ref.
  if (address !== `${entityId}@${ADDRESS_DOMAIN}`) {
    return { ok: false, error: `address "${address}" must be the registered ref "${entityId}@${ADDRESS_DOMAIN}" (the <entityId>@external convention)` };
  }
  // A person may have no connector binding (left out, or an empty list): they're reached in the Feed and Steering only.
  if (connectorBindings !== undefined && !Array.isArray(connectorBindings)) {
    return { ok: false, error: "connectorBindings must be a list (empty, or left out, for a person with no connector)" };
  }
  const listed: unknown[] = Array.isArray(connectorBindings) ? connectorBindings : [];

  const bindings: HumanConnectorBinding[] = [];
  let primaryCount = 0;
  for (let i = 0; i < listed.length; i++) {
    const b = listed[i];
    if (!isObj(b)) return { ok: false, error: `connectorBindings[${i}] must be a mapping` };
    const ubk = unknownKey(b, ALLOWED_BINDING_KEYS);
    if (ubk) return { ok: false, error: `connectorBindings[${i}] has unknown key "${ubk}" — allowed: ${[...ALLOWED_BINDING_KEYS].join(", ")}` };
    if (!HUMAN_CONNECTOR_KINDS.has(String(b.kind))) {
      return { ok: false, error: `connectorBindings[${i}].kind "${String(b.kind)}" is not a known connector kind (M1: ${[...HUMAN_CONNECTOR_KINDS].join(", ")})` };
    }
    if (typeof b.connectorRef !== "string" || b.connectorRef.length === 0) {
      return { ok: false, error: `connectorBindings[${i}].connectorRef must be a non-empty string` };
    }
    if (typeof b.secretsRef !== "string" || b.secretsRef.length === 0) {
      return { ok: false, error: `connectorBindings[${i}].secretsRef must be a non-empty vault POINTER (never the secret)` };
    }
    if (!HUMAN_BINDING_ROLES.has(String(b.role))) {
      return { ok: false, error: `connectorBindings[${i}].role "${String(b.role)}" must be primary|secondary` };
    }
    if (b.role === "primary") primaryCount++;
    // A6 v3: handle is OPTIONAL; when present it must be a clean platform id (ref-forgery-safe).
    let handle: string | undefined;
    if (b.handle !== undefined) {
      if (typeof b.handle !== "string" || !HANDLE_PATTERN.test(b.handle)) {
        return { ok: false, error: `connectorBindings[${i}].handle "${String(b.handle)}" must match ${HANDLE_PATTERN} (a platform id — no ':' '@' or whitespace, which could forge a ref)` };
      }
    }
    const binding: HumanConnectorBinding = { kind: b.kind as HumanConnectorKind, connectorRef: b.connectorRef, secretsRef: b.secretsRef, role: b.role as "primary" | "secondary" };
    if (b.handle !== undefined) { handle = b.handle as string; binding.handle = handle; }
    bindings.push(binding);
  }
  // EXACTLY ONE primary binding per entity with any binding = the default delivery channel.
  if (bindings.length > 0 && primaryCount !== 1) {
    return { ok: false, error: `exactly one connectorBinding must have role "primary" (found ${primaryCount}) — it is the default delivery channel` };
  }
  // A6 v3 pin-1 (within-fragment): a handle is UNIQUE per kind (Slack) or per connectorRef
  // (relay) across this human's bindings — one human must not claim the same platform id twice.
  // (Cross-fragment uniqueness is enforced in projectHumans, which sees every human at once.)
  const seenHandles = new Set<string>();
  for (const b of bindings) {
    if (b.handle === undefined) continue;
    const key = handleScopeKey({ kind: b.kind, connectorRef: b.connectorRef, handle: b.handle });
    if (seenHandles.has(key)) {
      return {
        ok: false,
        error: b.kind === "relay"
          ? `duplicate relay (${b.connectorRef}) handle "${b.handle}" across this human's bindings — a relay handle is unique per connectorRef`
          : `duplicate ${b.kind} handle "${b.handle}" across this human's bindings — a handle is unique per kind (one platform id = one human)`,
      };
    }
    seenHandles.add(key);
  }

  if (!isObj(prefs)) return { ok: false, error: "prefs must be a mapping { deliveryClass, away? }" };
  const upk = unknownKey(prefs, ALLOWED_PREFS_KEYS);
  if (upk) return { ok: false, error: `prefs has unknown key "${upk}" — allowed: ${[...ALLOWED_PREFS_KEYS].join(", ")} (the notifications register selection)` };
  if (!HUMAN_DELIVERY_CLASSES.has(String(prefs.deliveryClass))) {
    return { ok: false, error: `prefs.deliveryClass "${String(prefs.deliveryClass)}" must be one of A|B|C|D (the notifications register)` };
  }
  if (prefs.away !== undefined && typeof prefs.away !== "boolean") {
    return { ok: false, error: "prefs.away must be a boolean when present" };
  }
  if (prefs.availability !== undefined && !HUMAN_AVAILABILITY_MODES.has(String(prefs.availability))) {
    return { ok: false, error: `prefs.availability "${String(prefs.availability)}" must be one of available|focus|away|off` };
  }
  // Two spellings of one truth are refused: a present availability is the
  // authority; legacy away may only AGREE with it (away:true + availability=away).
  if (prefs.availability !== undefined && prefs.away === true && prefs.availability !== "away") {
    return { ok: false, error: `prefs.away=true conflicts with prefs.availability "${String(prefs.availability)}" — set availability alone (away is the legacy spelling)` };
  }
  if (prefs.permissionAlertDelayMinutes !== undefined && !isPermissionAlertDelay(prefs.permissionAlertDelayMinutes)) {
    return { ok: false, error: `prefs.permissionAlertDelayMinutes must be a whole number of minutes, 1 or more, when present (got ${JSON.stringify(prefs.permissionAlertDelayMinutes)})` };
  }
  const validatedPrefs: HumanPrefs = { deliveryClass: prefs.deliveryClass as HumanPrefs["deliveryClass"] };
  if (prefs.away !== undefined) validatedPrefs.away = prefs.away;
  if (prefs.availability !== undefined) validatedPrefs.availability = prefs.availability as HumanPrefs["availability"];
  if (prefs.permissionAlertDelayMinutes !== undefined) validatedPrefs.permissionAlertDelayMinutes = prefs.permissionAlertDelayMinutes as number;
  let subscriptions: AttentionSubscription[] | undefined;
  if (rawSubscriptions !== undefined) {
    const v = validateSubscriptions(rawSubscriptions);
    if (!v.ok) return v;
    subscriptions = v.subscriptions;
  }

  return {
    ok: true,
    fragment: { entityId, class: "human", displayName, address, connectorBindings: bindings, prefs: validatedPrefs, ...(subscriptions ? { subscriptions } : {}) },
  };
}

// ── Paths (under getOpenRigHome(); `home` injectable for hermetic tests) ──
export function humansDir(home: string = getOpenRigHome()): string {
  return join(home, "gateway", "humans");
}
export function projectionPath(home: string = getOpenRigHome()): string {
  return join(home, "gateway", "humans.generated.yaml");
}
/** The participant side file (participants.ts owns its contents). Older daemons never read it. */
export function participantsPath(home: string = getOpenRigHome()): string {
  return join(home, "gateway", "participants.yaml");
}

/** People and shared channels share one address space (<id>@external): the shared channel registered under `entityId`,
 *  if the participant file names one. A file that doesn't parse names none here — it never blocks registering a person,
 *  and its own error is reported where it's read. */
function sharedChannelWithId(entityId: string, home: string): string | null {
  const path = participantsPath(home);
  if (!existsSync(path)) return null;
  let raw: unknown;
  try { raw = parseYaml(readFileSync(path, "utf8")); } catch { return null; }
  const entry = isObj(raw) && isObj(raw.participants) ? raw.participants[entityId] : undefined;
  if (!isObj(entry) || entry.kind !== "shared-channel") return null;
  return typeof entry.displayName === "string" ? entry.displayName : entityId;
}

/** @deprecated Historical spelling retained for readers of old records only.
 * Never a routing default: an address must resolve to an actual registry entity. */
export const OPERATOR_HUMAN_DEFAULT_SLOT = "human-operator@kernel";

const PROJECTION_HEADER =
  "# GENERATED FILE — DO NOT EDIT.\n" +
  "# Projection of the human fragments under gateway/humans/<entityId>.yaml.\n" +
  "# The fragment is truth: add/edit a human via its fragment (or `rig gateway human\n" +
  "# add`), then re-project. A hand-edit here is REFUSED at load.\n";
const PROJECTION_V2_HEADER = PROJECTION_HEADER + "# Projection format: v2 content-addressed\n";
const PROJECTION_DIGEST_PREFIX = "# projection-body-sha256: ";

function projectionBody(entities: readonly HumanFragment[]): string {
  const entityBody = stringifyYaml({ entities });
  const digest = createHash("sha256").update(entityBody).digest("hex");
  return `${PROJECTION_V2_HEADER}${PROJECTION_DIGEST_PREFIX}${digest}\n${entityBody}`;
}

function validateEntityCollection(entities: readonly HumanFragment[]): string | undefined {
  const entityIds = new Set<string>();
  const handleOwner = new Map<string, string>();
  for (const entity of entities) {
    if (entityIds.has(entity.entityId)) {
      return `duplicate human entityId "${entity.entityId}" — one fragment owns one identity`;
    }
    entityIds.add(entity.entityId);
    for (const binding of entity.connectorBindings) {
      if (binding.handle === undefined) continue;
      const key = handleScopeKey({ kind: binding.kind, connectorRef: binding.connectorRef, handle: binding.handle });
      const prior = handleOwner.get(key);
      if (prior !== undefined && prior !== entity.entityId) {
        return `${handleScopeLabel({ kind: binding.kind, connectorRef: binding.connectorRef, handle: binding.handle })} is claimed by both "${prior}" and "${entity.entityId}" — a handle maps to exactly one human (registration conflict)`;
      }
      handleOwner.set(key, entity.entityId);
    }
  }
  return undefined;
}

export type ProjectResult =
  | { ok: true; body: string; entities: HumanFragment[] }
  | { ok: false; error: string };

/** Why the person registry can't be read (an error from reading `path`): unknown, never nobody registered, with the fix. */
export function cantReadRegistry(err: unknown, path: string | undefined = (err as NodeJS.ErrnoException).path): string {
  const e = err as NodeJS.ErrnoException;
  return `can't read the person registry${path ? ` at ${path}` : ""} (${e.code ?? e.message}), so whether anyone is registered `
    + "isn't known: give the daemon's user access to it and the folders above it";
}

/** Generate the canonical registry projection from the fragments (the ONE generator
 *  used by both the write path and the drift/load check). Load-time validation is the
 *  SAME validateHumanFragment as add-time; the filename must equal <entityId>.yaml
 *  (collision-free key). Entities are sorted by entityId for a stable, diffable body. */
export function projectHumans(home: string = getOpenRigHome()): ProjectResult {
  const dir = humansDir(home);
  const entities: HumanFragment[] = [];
  // A folder that's there but can't be listed throws, as any failed read of the registry does (a caller that writes,
  // such as the queue, refuses then rather than record work it can't classify).
  if (existsSync(dir)) {
    const files = readdirSync(dir).filter((f) => f.endsWith(".yaml") && !f.startsWith(".")).sort();
    for (const f of files) {
      let raw: unknown;
      try {
        raw = parseYaml(readFileSync(join(dir, f), "utf8"));
      } catch (err) {
        return { ok: false, error: `failed to parse human fragment ${f}: ${(err as Error).message}` };
      }
      const v = validateHumanFragment(raw);
      if (!v.ok) return { ok: false, error: `invalid human fragment ${f}: ${v.error}` };
      if (`${v.fragment.entityId}.yaml` !== f) {
        return { ok: false, error: `human fragment ${f} declares entityId "${v.fragment.entityId}" — the filename must be <entityId>.yaml` };
      }
      entities.push(v.fragment);
    }
  } else {
    // existsSync also says false for a folder it can't reach (no search permission on one above it), so only a confirmed
    // absence (ENOENT) is no fragments: a registry that can't be reached is unknown, and says why.
    try { statSync(dir); } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, error: cantReadRegistry(err, dir) };
    }
  }
  entities.sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
  // A6 v3 pin-1 (cross-fragment): a handle is UNIQUE per kind across ALL humans — one platform
  // id maps to exactly one human, so the inbound resolver is unambiguous. A collision between two
  // fragments is a registration conflict, REFUSED at projection (so add/load/drift all catch it).
  const collectionError = validateEntityCollection(entities);
  if (collectionError) return { ok: false, error: collectionError };
  return { ok: true, body: projectionBody(entities), entities };
}

export type SlackHandleResolution =
  | { kind: "registered"; entityId: string; address: string }
  | { kind: "unregistered"; handle: string; error: string };

/** A6 v3 pins 2+3 — resolve an INBOUND connector handle to its registered human. Walks every
 *  human's bindings of `connectorKind` for one whose `handle` equals `handle`:
 *   - a match          -> registered (admit as that entity; its address is the human-class source)
 *   - no match         -> unregistered LOUD teaching (admit-iff-registered — never fabricate a
 *                         human seat from a raw platform id; a handle-LESS binding is outbound-only
 *                         and simply never matches, so it fails inbound here, loudly).
 *  Cross-fragment uniqueness (projectHumans) guarantees at most one match. */
export function resolveSlackHandle(
  handle: string,
  entities: readonly HumanFragment[],
  connectorKind: "slack" = "slack",
): SlackHandleResolution {
  for (const e of entities) {
    for (const b of e.connectorBindings) {
      if (b.kind === connectorKind && b.handle !== undefined && b.handle === handle) {
        return { kind: "registered", entityId: e.entityId, address: e.address };
      }
    }
  }
  return {
    kind: "unregistered",
    handle,
    error:
      `inbound ${connectorKind} sender "${handle}" is not a registered human (no binding with handle "${handle}"). ` +
      `Register the human + their handle first: rig gateway human add <entityId> --display-name … ` +
      `--binding ${connectorKind}:<connectorRef>:<secretsRef>:primary:handle=${handle} --delivery-class …; ` +
      `until then this message is REFUSED (it was NOT landed as a fabricated human seat).`,
  };
}

export type RelayHandleResolution =
  | { kind: "registered"; entityId: string; address: string; connectorRef: string; handle: string }
  | { kind: "unregistered"; connectorRef: string; handle: string; error: string };

/** Resolve an INBOUND relay handle scoped to the authenticated relay `connectorRef`.
 *  Unlike Slack (where user IDs are globally unique across kind=slack), relay aliases are
 *  scoped to `(kind="relay", connectorRef, handle)` so an authenticated relay can assert
 *  only its own bindings while allowing multiple registered people on the same relay to
 *  answer with their own entity address. Handle-less relay bindings remain outbound-only. */
export function resolveRelayHandle(
  connectorRef: string,
  handle: string,
  entities: readonly HumanFragment[],
): RelayHandleResolution {
  if (connectorRef.length > 0 && handle.length > 0) {
    for (const e of entities) {
      for (const b of e.connectorBindings) {
        if (b.kind === "relay" && b.connectorRef === connectorRef && b.handle !== undefined && b.handle === handle) {
          return { kind: "registered", entityId: e.entityId, address: e.address, connectorRef, handle };
        }
      }
    }
  }
  return {
    kind: "unregistered",
    connectorRef,
    handle,
    error:
      `inbound relay (${connectorRef}) sender "${handle}" is not a registered human (no relay binding for "${connectorRef}" with handle "${handle}"). ` +
      `Register the human + their handle first: rig gateway human add <entityId> --display-name … ` +
      `--binding relay:${connectorRef}:file:<absolute-env-file>:primary:handle=${handle} --delivery-class …; ` +
      `until then this message is REFUSED (it was NOT landed as a fabricated human seat).`,
  };
}

export function atomicWrite(path: string, body: string): { ok: true } | { ok: false; error: string } {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, body, { mode: 0o600 });
    renameSync(tmp, path);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: `failed to write ${path}: ${(err as Error).message}` };
  }
}

/** (Re)write the generated projection from the current fragments. Atomic. */
export function writeProjection(home: string = getOpenRigHome()): { ok: true; path: string } | { ok: false; error: string } {
  const proj = projectHumans(home);
  if (!proj.ok) return { ok: false, error: proj.error };
  const path = projectionPath(home);
  const w = atomicWrite(path, proj.body);
  return w.ok ? { ok: true, path } : w;
}

export type AddHumanResult =
  | { ok: true; path: string; fragment: HumanFragment }
  | { ok: false; error: string };

/** An earlier person's Needs you notes still under their id, moved into the archive as removal moves them (`<id>.<stamp>.notes`, a
 *  collision-safe name), so a re-add never reads them and they stay recoverable. -> the archived path, or why it couldn't move */
function archiveLeftNotes(entityId: string, notesDir: string, home: string): { ok: true; path: string } | { ok: false; error: string } {
  const archiveDir = join(humansDir(home), ".archive");
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let to = join(archiveDir, `${entityId}.${stamp}.notes`);
  for (let n = 1; existsSync(to); n++) to = join(archiveDir, `${entityId}.${stamp}-${n}.notes`);
  try { mkdirSync(archiveDir, { recursive: true }); renameSync(notesDir, to); }
  catch (err) { return { ok: false, error: (err as Error).message }; }
  return { ok: true, path: to };
}

/** The verb-add writer: validate (add-time) -> atomic write the ONE fragment file ->
 *  re-project. Operators never hand-create the fragment YAML; the verb owns it.
 *  NO SILENT CLOBBER (mirrors hosts-registry addHostEntry): an existing entityId is
 *  REFUSED unless `replace` is passed explicitly — a re-run must not silently replace
 *  a human's data (managed-config data-safety class). */
export function addHumanFragment(
  raw: unknown,
  home: string = getOpenRigHome(),
  opts: { replace?: boolean } = {},
): AddHumanResult {
  const v = validateHumanFragment(raw);
  if (!v.ok) return { ok: false, error: v.error };
  const file = join(humansDir(home), `${v.fragment.entityId}.yaml`);
  if (!opts.replace && existsSync(file)) {
    return { ok: false, error: `human "${v.fragment.entityId}" already exists at ${file} — pass an explicit replace to update it (no silent overwrite)` };
  }
  // A person can't take a shared channel's id: they'd share <id>@external, and the participant file would stop reading.
  const channel = sharedChannelWithId(v.fragment.entityId, home);
  if (channel !== null) {
    return { ok: false, error: `"${v.fragment.entityId}" is already the shared channel "${channel}" (${v.fragment.entityId}@${ADDRESS_DOMAIN}); choose another id for the person, or remove the channel first with rig gateway channel remove ${v.fragment.entityId}` };
  }
  // A6 v3 pin-1: reject a handle already claimed by a DIFFERENT human BEFORE writing (never leave a
  // conflicting fragment on disk with a failed re-projection). projectHumans is the load-time backstop.
  const conflict = handleConflict(v.fragment, home);
  if (conflict) return { ok: false, error: conflict };
  // A new person with an id whose earlier person's Needs you notes are still live (their removal couldn't move them) would read them
  // as their own. They go to the archive first, beside the earlier person's record, where they stay; the add
  // stops, with the folder to move, only when that move fails.
  const leftNotes = join(home, "gateway", "notes", v.fragment.entityId);
  if (!existsSync(file) && existsSync(leftNotes)) {
    const moved = archiveLeftNotes(v.fragment.entityId, leftNotes, home);
    if (!moved.ok) return { ok: false, error: `"${v.fragment.entityId}" was someone's id before, and their Needs you notes are still at ${leftNotes} (they couldn't be moved to the archive: ${moved.error}). Move that folder aside (for example into ${join(humansDir(home), ".archive")}), then add the person again, so they don't start with someone else's notes.` };
  }
  const w = atomicWrite(file, stringifyYaml(v.fragment));
  if (!w.ok) return { ok: false, error: w.error };
  // A new or replaced record may author any availability: it's a change of its own.
  const change = recordAvailabilityChange(v.fragment.entityId, home);
  if (!change.ok) return { ok: false, error: `fragment written but ${change.error}` };
  const proj = writeProjection(home);
  if (!proj.ok) return { ok: false, error: `fragment written but re-projection failed: ${proj.error}` };
  return { ok: true, path: file, fragment: v.fragment };
}

// ── S12 lifecycle beyond add: list / show / set / remove (OPR.0.5.5.12) ──
// RED commit: surfaces declared UNWIRED so the pins run and fail at the behavior
// layer (never module-not-found). GREEN implements them through the same
// fragment->validate->atomic-write->re-project spine as add.

/** One in-flight item standing between a human and a clean remove. The registry does not
 *  own the sources (queue rows live behind the daemon; conversations in the dispatch
 *  buffer) — callers assemble the list; `pendingConversationsFor` covers the buffer half. */
export interface InflightItem {
  kind: "open-conversation" | "queue-row";
  id: string;
  detail: string;
}

export interface HumanBindingsSummary {
  count: number;
  /** Null for a person with no connector binding: they're reached in the Feed and Steering only. */
  primary: { kind: string; connectorRef: string } | null;
  /** true iff any binding carries a handle (outbound-only otherwise). */
  inboundResolvable: boolean;
}

export interface HumanSummary {
  entityId: string;
  displayName: string;
  address: string;
  deliveryClass: HumanPrefs["deliveryClass"];
  /** EFFECTIVE availability preset (default false when unauthored). */
  away: boolean;
  /** The availability delivery acts on: the authored value, else legacy `away`, else available (the engine's
   *  resolveAvailability rule). */
  availability: NonNullable<HumanPrefs["availability"]>;
  bindings: HumanBindingsSummary;
  fragmentPath: string;
}

export type ListHumansResult =
  | { ok: true; humans: HumanSummary[] }
  | { ok: false; error: string };

/** A field value with its provenance: authored in the fragment, or filled by a default. */
export interface ProvenancedValue<T> {
  value: T;
  source: "authored" | "default";
}

export interface EffectiveHumanRecord {
  entityId: string;
  address: string;
  displayName: string;
  fragmentPath: string;
  prefs: {
    deliveryClass: ProvenancedValue<HumanPrefs["deliveryClass"]>;
    away: ProvenancedValue<boolean>;
    /** Minutes before a permission-prompt alert posts; null (the default) posts it at once. */
    permissionAlertDelayMinutes: ProvenancedValue<number | null>;
  };
  /** The Slack subscription's preset filter (`every-ask` unless authored). */
  slackSubscription: ProvenancedValue<SubscriptionPreset>;
  connectorBindings: Array<HumanConnectorBinding & { inboundResolvable: boolean }>;
}

export type ShowHumanResult =
  | { ok: true; record: EffectiveHumanRecord }
  | { ok: false; error: string };

export interface RemainingHumanBindingSummary {
  slot: string;
  kind: HumanConnectorKind;
  connectorRef: string;
  role: "primary" | "secondary";
  handle?: string;
  inboundResolvable: boolean;
}

export type SetHumanFieldResult =
  /** changeId: the availability change record this write left, when it left one. */
  | {
      ok: true;
      path: string;
      fragment: HumanFragment;
      changeId?: string;
      remainingBindings?: RemainingHumanBindingSummary[];
      note?: string;
    }
  /** changeId: set when the fragment and its change record were written but something after them failed. */
  | { ok: false; error: string; changeId?: string };

export type RemoveHumanResult =
  | { ok: true; removed: string; archivedPath: string; orphanRecordPath?: string;
      /** Their Needs you notes couldn't be moved with the record: where they still are, and what to do. A re-add of the id moves them
       *  to the archive first, and is refused only if that move fails too (it would hand the new person the old one's notes). */
      notesLeft?: { path: string; error: string } }
  | { ok: false; error: string; inflight?: InflightItem[] };

/** --binding / set-binding spec: kind:connectorRef:secretsRef:role[:handle=<id>]. secretsRef is
 *  a vault POINTER and may itself contain ':', so kind/connectorRef are the first two fields,
 *  role is the LAST positional, secretsRef is everything between. An optional handle= token may
 *  appear anywhere. ONE source for add (CLI) and set (here) — the same parse both paths. */
export function parseBindingSpec(spec: string):
  | { ok: true; binding: { kind: string; connectorRef: string; secretsRef: string; role: string; handle?: string } }
  | { ok: false; error: string } {
  const all = spec.split(":");
  const handleTokens = all.filter((p) => p.startsWith("handle="));
  if (handleTokens.length > 1) return { ok: false, error: `binding spec must carry at most one handle= token (got "${spec}")` };
  const handle = handleTokens.length === 1 ? handleTokens[0]!.slice("handle=".length) : undefined;
  if (handle !== undefined && handle.length === 0) return { ok: false, error: `binding handle= must be non-empty (got "${spec}")` };
  const parts = all.filter((p) => !p.startsWith("handle="));
  if (parts.length < 4) return { ok: false, error: `binding spec must be kind:connectorRef:secretsRef:role[:handle=<id>] (got "${spec}")` };
  const kind = parts[0]!;
  const connectorRef = parts[1]!;
  const role = parts[parts.length - 1]!;
  const secretsRef = parts.slice(2, -1).join(":");
  if (!kind || !connectorRef || !secretsRef || !role) {
    return { ok: false, error: `binding spec fields must be non-empty: kind:connectorRef:secretsRef:role[:handle=<id>] (got "${spec}")` };
  }
  if (kind === "relay" && secretsRef.startsWith("file:")) {
    const filePath = secretsRef.slice("file:".length);
    if (!filePath || filePath.startsWith("//") || !isAbsolute(filePath)) {
      return { ok: false, error: `binding file secretsRef must be file:<absolute-path> (got "${spec}")` };
    }
  }
  return { ok: true, binding: handle !== undefined ? { kind, connectorRef, secretsRef, role, handle } : { kind, connectorRef, secretsRef, role } };
}

function fragmentPathFor(entityId: string, home: string): string {
  return join(humansDir(home), `${entityId}.yaml`);
}

function knownEntityIds(home: string): string[] {
  const dir = humansDir(home);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".yaml") && !f.startsWith("."))
    .map((f) => f.slice(0, -".yaml".length))
    .sort();
}

function unknownHumanError(entityId: string, home: string): string {
  const known = knownEntityIds(home);
  return `no human "${entityId}" is registered — known humans: ${known.length ? known.join(", ") : "(none)"}`;
}

export function listHumans(home: string = getOpenRigHome()): ListHumansResult {
  const proj = projectHumans(home);
  if (!proj.ok) return { ok: false, error: proj.error };
  const humans: HumanSummary[] = proj.entities.map((e) => {
    const primary = e.connectorBindings.find((b) => b.role === "primary");
    return {
      entityId: e.entityId,
      displayName: e.displayName,
      address: e.address,
      deliveryClass: e.prefs.deliveryClass,
      away: e.prefs.away === true,
      availability: e.prefs.availability ?? (e.prefs.away === true ? "away" : "available"),
      bindings: {
        count: e.connectorBindings.length,
        primary: primary ? { kind: primary.kind, connectorRef: primary.connectorRef } : null,
        inboundResolvable: e.connectorBindings.some((b) => b.handle !== undefined),
      },
      fragmentPath: fragmentPathFor(e.entityId, home),
    };
  });
  // Several people are a supported registry (0.7.3): the default and their placement live in gateway/participants.yaml.
  return { ok: true, humans };
}

/** Read one fragment RAW (for authored-vs-default provenance) + validated. */
function readFragment(entityId: string, home: string):
  | { ok: true; raw: Record<string, unknown>; fragment: HumanFragment; path: string }
  | { ok: false; error: string } {
  const path = fragmentPathFor(entityId, home);
  if (!existsSync(path)) return { ok: false, error: unknownHumanError(entityId, home) };
  let raw: unknown;
  try {
    raw = parseYaml(readFileSync(path, "utf8"));
  } catch (err) {
    return { ok: false, error: `failed to parse human fragment ${entityId}.yaml: ${(err as Error).message}` };
  }
  const v = validateHumanFragment(raw);
  if (!v.ok) return { ok: false, error: `invalid human fragment ${entityId}.yaml: ${v.error}` };
  return { ok: true, raw: raw as Record<string, unknown>, fragment: v.fragment, path };
}

export function showHuman(entityId: string, home: string = getOpenRigHome()): ShowHumanResult {
  const f = readFragment(entityId, home);
  if (!f.ok) return f;
  const rawPrefs = isObj(f.raw.prefs) ? (f.raw.prefs as Record<string, unknown>) : {};
  return {
    ok: true,
    record: {
      entityId: f.fragment.entityId,
      address: f.fragment.address,
      displayName: f.fragment.displayName,
      fragmentPath: f.path,
      prefs: {
        deliveryClass: { value: f.fragment.prefs.deliveryClass, source: "authored" },
        away: {
          value: f.fragment.prefs.away === true,
          source: rawPrefs.away !== undefined ? "authored" : "default",
        },
        permissionAlertDelayMinutes: {
          value: f.fragment.prefs.permissionAlertDelayMinutes ?? null,
          source: f.fragment.prefs.permissionAlertDelayMinutes !== undefined ? "authored" : "default",
        },
      },
      slackSubscription: (({ preset, source }) => ({ value: preset, source }))(slackSubscriptionFor(f.fragment)),
      connectorBindings: f.fragment.connectorBindings.map((b) => ({ ...b, inboundResolvable: b.handle !== undefined })),
    },
  };
}

const SETTABLE_FIELDS_TEACHING =
  "settable fields: display-name, delivery-class, away, availability (available|focus|away|off, or unset), slack-subscription (every-ask|urgent-only, or unset for every-ask), permission-alert-delay (whole minutes, 1 or more, or unset to post at once), binding.<n> (binding.<n> takes a full kind:connectorRef:secretsRef:role[:handle=<id>] spec, or unset to remove that binding)";

function formatRemainingBindingSlot(b: RemainingHumanBindingSummary): string {
  return `${b.slot}: ${b.kind}:${b.connectorRef} role=${b.role}${b.handle ? ` handle=${b.handle}` : " [outbound-only]"}`;
}

export function describeBindingUnsetNote(
  entityId: string,
  removedSlot: string,
  removed: HumanConnectorBinding | undefined,
  remainingBindings: RemainingHumanBindingSummary[],
): string {
  const removedLabel = removed ? `${removedSlot} (${removed.kind}:${removed.connectorRef} role=${removed.role})` : removedSlot;
  const remainingText =
    remainingBindings.length > 0
      ? `Remaining binding(s): ${remainingBindings.map(formatRemainingBindingSlot).join(", ")}.`
      : "Remaining bindings: none (this person now has no connector binding and is reached in the Feed and Steering only).";
  return (
    `Removed ${removedLabel}. ${remainingText} ` +
    `Binding slot indexes shift after removal, so do not blindly retry ${removedSlot} unset; check remainingBindings, the operation receipt, or rig gateway human show ${entityId} before retrying. ` +
    `Removing a binding keeps the person, their preferences, their other bindings and their open questions. ` +
    `Removing the last binding makes the current delivery episode inactive, so new missing-post findings stop (an already-open recovery item for an undelivered notice may remain); the current delivery-outcome display may disappear too, while historical receipt notes remain. ` +
    `It does not answer, close or cancel open questions, cancel or reroute already-prepared deliveries, or retract anything a bridge has already accepted.`
  );
}

/** Cross-fragment handle-uniqueness: the same pre-write check add runs (one platform id =
 *  one human), extracted so set enforces it identically. */
function handleConflict(fragment: HumanFragment, home: string): string | undefined {
  const existing = projectHumans(home);
  // The registry's own error says what's wrong: a fragment that's invalid, or a registry that can't be read.
  if (!existing.ok) return `cannot validate handle uniqueness against the existing registry: ${existing.error}`;
  const claimed = new Map<string, string>();
  for (const e of existing.entities) {
    if (e.entityId === fragment.entityId) continue;
    for (const b of e.connectorBindings) {
      if (b.handle !== undefined) {
        claimed.set(handleScopeKey({ kind: b.kind, connectorRef: b.connectorRef, handle: b.handle }), e.entityId);
      }
    }
  }
  for (const b of fragment.connectorBindings) {
    if (b.handle === undefined) continue;
    const owner = claimed.get(handleScopeKey({ kind: b.kind, connectorRef: b.connectorRef, handle: b.handle }));
    if (owner !== undefined) {
      return `${handleScopeLabel({ kind: b.kind, connectorRef: b.connectorRef, handle: b.handle })} is already registered to human "${owner}" — a handle maps to exactly one human (registration conflict)`;
    }
  }
  return undefined;
}

// A person's availability change record: a sidecar beside the fragments (gateway/humans/.availability/<id>.json),
// rewritten with a fresh change id by every write through these writers that can change availability (set availability
// or away, add or replace). It lets a mode tell its own change from a later one that happens to have the same value. It
// lives outside the fragment because the fragment's keys are a closed set every reader validates, and the fragment
// loaders skip dot-entries, so older readers never see it.
function availabilityChangePath(entityId: string, home: string): string {
  return join(humansDir(home), ".availability", `${entityId}.json`);
}
function recordAvailabilityChange(entityId: string, home: string): { ok: true; changeId: string } | { ok: false; error: string } {
  const changeId = randomUUID();
  const w = atomicWrite(availabilityChangePath(entityId, home), JSON.stringify({ changeId, at: new Date().toISOString() }));
  return w.ok ? { ok: true, changeId } : { ok: false, error: `availability change record not written: ${w.error}` };
}

/** The availability a person's fragment authors (undefined when it authors none), and the id of the latest change
 *  recorded through the writers (null when none has been): what a mode records as the prior value and checks is still
 *  its own. */
export function readHumanAvailability(entityId: string, home: string = getOpenRigHome()):
  { ok: true; availability: string | undefined; changeId: string | null; away: boolean } | { ok: false; error: string } {
  const f = readFragment(entityId, home);
  if (!f.ok) return f;
  const prefs = isObj(f.raw.prefs) ? (f.raw.prefs as Record<string, unknown>) : {};
  let changeId: string | null = null;
  const path = availabilityChangePath(entityId, home);
  if (existsSync(path)) {
    try {
      const record = JSON.parse(readFileSync(path, "utf8")) as { changeId?: unknown };
      if (typeof record.changeId !== "string") throw new Error("it has no change id");
      changeId = record.changeId;
    } catch (err) {
      return { ok: false, error: `availability change record for ${entityId} is unreadable: ${(err as Error).message}` };
    }
  }
  return { ok: true, availability: typeof prefs.availability === "string" ? prefs.availability : undefined, changeId, away: prefs.away === true };
}

export function setHumanField(
  entityId: string,
  field: string,
  value: string,
  home: string = getOpenRigHome(),
): SetHumanFieldResult {
  const f = readFragment(entityId, home);
  if (!f.ok) return f;
  // Edit the RAW mapping (not the normalized fragment) so an unauthored optional field
  // stays unauthored — show's provenance depends on the authored shape surviving edits.
  const raw = f.raw;
  const rawPrefs = isObj(raw.prefs) ? (raw.prefs as Record<string, unknown>) : {};

  const priorBindings = f.fragment.connectorBindings;
  if (field === "display-name") {
    if (value.length === 0) return { ok: false, error: "display-name must be a non-empty string" };
    raw.displayName = value;
  } else if (field === "delivery-class") {
    rawPrefs.deliveryClass = value; // enum validated below by the SAME add-time validator
    raw.prefs = rawPrefs;
  } else if (field === "away") {
    if (value !== "true" && value !== "false") {
      return { ok: false, error: `away must be true|false (got "${value}")` };
    }
    rawPrefs.away = value === "true";
    raw.prefs = rawPrefs;
  } else if (field === "availability") {
    // `unset` removes the authored field, so it reads as never authored (what restoring an absent value needs). Any
    // other value goes through the add-time validator below: the closed enum, and agreement with legacy `away`.
    if (value === "unset") delete rawPrefs.availability;
    else rawPrefs.availability = value;
    raw.prefs = rawPrefs;
  } else if (field === "slack-subscription") {
    // The preset of the person's Slack subscription. `unset` removes it, so the default (DEFAULT_SLACK_PRESET) applies;
    // the add-time validator checks any other value.
    const others = (Array.isArray(raw.subscriptions) ? raw.subscriptions : [])
      .filter((sub) => !(isObj(sub) && isObj(sub.destination) && sub.destination.connector === "slack"));
    const next = value === "unset" ? others : [...others, { destination: { connector: "slack" }, filter: { preset: value } }];
    if (next.length) raw.subscriptions = next;
    else delete raw.subscriptions;
  } else if (field === "permission-alert-delay") {
    // #5234: minutes to wait before a permission-prompt alert posts. `unset` removes it, so the alert posts at once; the
    // add-time validator refuses 0.
    if (value === "unset") delete rawPrefs.permissionAlertDelayMinutes;
    else if (/^\d+$/.test(value)) rawPrefs.permissionAlertDelayMinutes = Number(value);
    else return { ok: false, error: `permission-alert-delay must be a whole number of minutes, 1 or more, or unset (got "${value}")` };
    raw.prefs = rawPrefs;
  } else if (field.startsWith("binding.")) {
    const idxRaw = field.slice("binding.".length);
    const idx = /^\d+$/.test(idxRaw) ? Number.parseInt(idxRaw, 10) : NaN;
    const bindings = Array.isArray(raw.connectorBindings) ? [...(raw.connectorBindings as unknown[])] : [];
    // The next free slot adds a binding beside the person's existing ones (an urgent text route's relay, say), so their
    // other settings stay as they are. A person with no binding yet gets one through add --replace, as before.
    const adds = idx === bindings.length && bindings.length > 0 && value !== "unset";
    if (!Number.isInteger(idx) || idx < 0 || (idx >= bindings.length && !adds)) {
      const valid = bindings.map((_, i) => `binding.${i}`).join(", ");
      const next = bindings.length > 0 ? `; binding.${bindings.length} adds one beside them` : "";
      return { ok: false, error: `"${field}" is out of range — this human has ${bindings.length} binding(s): ${valid || "(none)"}${next}` };
    }
    if (value === "unset") {
      const remaining = bindings.filter((_, i) => i !== idx);
      if (remaining.length > 0 && !remaining.some((b) => isObj(b) && b.role === "primary")) {
        const otherSlots = bindings
          .map((_, i) => i)
          .filter((i) => i !== idx)
          .map((i) => `binding.${i}`)
          .join(", ");
        return {
          ok: false,
          error:
            `cannot unset ${field} (role "primary") while ${remaining.length} other binding(s) remain (${otherSlots}): ` +
            `exactly one connectorBinding must have role "primary" (found 0), and no replacement is chosen silently. ` +
            `To replace the primary, set ${field} to the new primary spec: rig gateway human set ${entityId} ${field} "<kind:connectorRef:secretsRef:primary[:handle=<id>]>". ` +
            `To promote one of the other bindings (${otherSlots}), first save that binding's full spec (kind:connectorRef:secretsRef:role[:handle=<id>]) from rig gateway human show ${entityId} --json, then unset that secondary slot, then find the primary's current slot in remainingBindings (or rig gateway human show ${entityId} --json, since unsetting a lower slot shifts the primary down) and set it to the saved spec with role primary (promotion replaces the former primary binding; its connector reference and inbound handle are not retained as a secondary). ` +
            `To remove every binding, unset the secondary bindings first using their current slot indexes from remainingBindings or rig gateway human show ${entityId}, then finish at binding.0 (once all secondaries are gone, the primary is at binding.0).`,
        };
      }
      raw.connectorBindings = remaining;
    } else {
      const parsed = parseBindingSpec(value);
      if (!parsed.ok) return parsed;
      bindings[idx] = parsed.binding;
      raw.connectorBindings = bindings;
    }
  } else {
    return { ok: false, error: `unknown field "${field}" — ${SETTABLE_FIELDS_TEACHING}` };
  }

  // Full add-time parity: structural + closed enums + cross-field invariants...
  const v = validateHumanFragment(raw);
  if (!v.ok) return { ok: false, error: v.error };
  if (v.fragment.entityId !== entityId) {
    return { ok: false, error: `set must not change entityId (fragment key)` };
  }
  // ...plus the cross-fragment handle-uniqueness pre-write check add runs.
  const conflict = handleConflict(v.fragment, home);
  if (conflict) return { ok: false, error: conflict };

  const w = atomicWrite(f.path, stringifyYaml(raw));
  if (!w.ok) return { ok: false, error: w.error };
  // A change to availability rotates the change record. Legacy `away` changes availability only while the fragment
  // authors none: with availability authored, `away` must agree with it (true only when it's already away) or it's
  // false, and either way availability is unchanged, so the record stays the latest real change's.
  let changeId: string | undefined;
  if (field === "availability" || (field === "away" && rawPrefs.availability === undefined)) {
    const change = recordAvailabilityChange(entityId, home);
    if (!change.ok) return { ok: false, error: `fragment written but ${change.error}` };
    changeId = change.changeId;
  }
  const proj = writeProjection(home);
  if (!proj.ok) return { ok: false, error: `fragment written but re-projection failed: ${proj.error}`, ...(changeId ? { changeId } : {}) };
  if (field.startsWith("binding.") && value === "unset") {
    const removedIdx = Number.parseInt(field.slice("binding.".length), 10);
    const remainingBindings: RemainingHumanBindingSummary[] = v.fragment.connectorBindings.map((b, i) => ({
      slot: `binding.${i}`,
      kind: b.kind,
      connectorRef: b.connectorRef,
      role: b.role,
      ...(b.handle !== undefined ? { handle: b.handle } : {}),
      inboundResolvable: b.handle !== undefined,
    }));
    const note = describeBindingUnsetNote(entityId, field, priorBindings[removedIdx], remainingBindings);
    return {
      ok: true,
      path: f.path,
      fragment: v.fragment,
      ...(changeId ? { changeId } : {}),
      remainingBindings,
      note,
    };
  }
  return { ok: true, path: f.path, fragment: v.fragment, ...(changeId ? { changeId } : {}) };
}

export function removeHumanFragment(
  entityId: string,
  opts: { force?: boolean; inflight: InflightItem[] },
  home: string = getOpenRigHome(),
): RemoveHumanResult {
  const path = fragmentPathFor(entityId, home);
  if (!existsSync(path)) return { ok: false, error: unknownHumanError(entityId, home) };

  if (!opts.force && opts.inflight.length > 0) {
    const lines = opts.inflight.map((i) => `  - ${i.kind} ${i.id} — ${i.detail}`).join("\n");
    return {
      ok: false,
      inflight: opts.inflight,
      error:
        `refusing to remove "${entityId}" — ${opts.inflight.length} in-flight item(s) would be orphaned:\n${lines}\n` +
        `Resolve them first, or pass --force to archive anyway (every in-flight item above will be recorded as orphaned, never silently dropped).`,
    };
  }

  // Archive, never delete bytes. Collision-safe name (ms timestamp + counter fallback).
  const archiveDir = join(humansDir(home), ".archive");
  try {
    mkdirSync(archiveDir, { recursive: true });
  } catch (err) {
    return { ok: false, error: `failed to create archive dir ${archiveDir}: ${(err as Error).message}` };
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let archivedPath = join(archiveDir, `${entityId}.${stamp}.yaml`);
  for (let n = 1; existsSync(archivedPath); n++) archivedPath = join(archiveDir, `${entityId}.${stamp}-${n}.yaml`);
  let notesLeft: { path: string; error: string } | undefined;
  try {
    renameSync(path, archivedPath);
    // A later re-add of the same id starts a fresh change record, never inheriting this one.
    rmSync(availabilityChangePath(entityId, home), { force: true });
    // Their Needs you notes (person-notes.ts, gateway/notes/<id>/) go with the archived fragment: kept, never inherited by a re-add.
    const notesDir = join(home, "gateway", "notes", entityId);
    // The person is removed either way. A folder that can't move stays where it is, and the result says so; a re-add of the id
    // moves it to the archive first, and stops only if that fails too (addHumanFragment).
    if (existsSync(notesDir)) {
      try { renameSync(notesDir, archivedPath.replace(/\.yaml$/, ".notes")); }
      catch (err) { notesLeft = { path: notesDir, error: `their Needs you notes couldn't be moved (${(err as Error).message}); move ${notesDir} aside before anyone else gets the id "${entityId}"` }; }
    }
  } catch (err) {
    return { ok: false, error: `failed to archive ${path}: ${(err as Error).message}` };
  }

  let orphanRecordPath: string | undefined;
  if (opts.inflight.length > 0) {
    orphanRecordPath = archivedPath.replace(/\.yaml$/, ".orphans.json");
    const record = { entityId, archivedFragment: archivedPath, orphaned: opts.inflight };
    const w = atomicWrite(orphanRecordPath, JSON.stringify(record, null, 2));
    if (!w.ok) return { ok: false, error: `fragment archived to ${archivedPath} but the orphan record failed: ${w.error}` };
  }

  const proj = writeProjection(home);
  if (!proj.ok) return { ok: false, error: `fragment archived to ${archivedPath} but re-projection failed: ${proj.error}` };
  const base = { ok: true as const, removed: entityId, archivedPath, ...(notesLeft ? { notesLeft } : {}) };
  return orphanRecordPath !== undefined ? { ...base, orphanRecordPath } : base;
}

/** The dispatch-buffer half of the remove guard: un-Acked outbound decisions bound to this
 *  entity are open conversations. Match rule (documented, not guessed): entityBindingRef equal
 *  to the entityId, equal to its registered address, or prefixed "<entityId>:". */
export function pendingConversationsFor(entityId: string, home: string = getOpenRigHome()): InflightItem[] {
  const address = `${entityId}@${ADDRESS_DOMAIN}`;
  return new DispatchBuffer(home)
    .pending()
    .filter((d) => d.entityBindingRef === entityId || d.entityBindingRef === address || d.entityBindingRef.startsWith(`${entityId}:`))
    .map((d) => ({
      kind: "open-conversation" as const,
      id: d.decisionId,
      detail: `undelivered outbound decision ${d.decisionId} (op ${d.op}, binding ${d.entityBindingRef})`,
    }));
}

/** The refusal when nobody is registered yet; the wording `rig gateway human list` uses for an empty registry. */
export const NO_HUMAN_CONFIGURED =
  "no human configured yet — register one: rig gateway human add <entityId> --display-name … --delivery-class B [--default] (a connector --binding is optional)";

export type LoadResult =
  | { ok: true; entities: HumanFragment[] }
  /** `noHumans`: refused because nobody is registered yet (no fragments, nothing projected), not a broken registry. */
  | { ok: false; error: string; noHumans?: true };

/** The people a load names, for paths that don't need a person: none when nobody is registered yet, so a registered
 *  shared channel still converses in a channel-only setup (0.7.3); null when the registry is broken (fail-closed). */
export function registeredPeople(loaded: LoadResult): HumanFragment[] | null {
  return loaded.ok ? loaded.entities : loaded.noHumans ? [] : null;
}

/** Recognize only projection bytes an adopted generator could have emitted. The
 * parsed snapshot is validation evidence, never identity input; current fragments
 * remain the registry truth and are re-projected after a compatible old format. */
function canonicalProjectionSnapshot(body: string, expectedEntityBody: string): { ok: true; format: "v2" | "legacy" } | { ok: false; error: string } {
  let entityBody: string;
  let expectedDigest: string | undefined;
  let format: "v2" | "legacy";
  if (body.startsWith(PROJECTION_V2_HEADER)) {
    format = "v2";
    const remainder = body.slice(PROJECTION_V2_HEADER.length);
    const digestLineEnd = remainder.indexOf("\n");
    if (digestLineEnd < 0 || !remainder.startsWith(PROJECTION_DIGEST_PREFIX)) {
      return { ok: false, error: "the v2 projection digest line is missing or changed" };
    }
    expectedDigest = remainder.slice(PROJECTION_DIGEST_PREFIX.length, digestLineEnd);
    if (!/^[a-f0-9]{64}$/.test(expectedDigest)) {
      return { ok: false, error: "the v2 projection digest is malformed" };
    }
    entityBody = remainder.slice(digestLineEnd + 1);
  } else if (body.startsWith(PROJECTION_HEADER)) {
    format = "legacy";
    entityBody = body.slice(PROJECTION_HEADER.length);
  } else {
    return { ok: false, error: "the generated header is missing or changed" };
  }

  let raw: unknown;
  try {
    raw = parseYaml(entityBody);
  } catch (err) {
    return { ok: false, error: `the generated YAML does not parse: ${(err as Error).message}` };
  }
  if (!isObj(raw) || Object.keys(raw).length !== 1 || !Array.isArray(raw.entities)) {
    return { ok: false, error: "the generated body must contain exactly one entities list" };
  }

  const entities: HumanFragment[] = [];
  for (let i = 0; i < raw.entities.length; i++) {
    const validated = validateHumanFragment(raw.entities[i]);
    if (!validated.ok) {
      return { ok: false, error: `generated entities[${i}] is invalid: ${validated.error}` };
    }
    entities.push(validated.fragment);
  }
  entities.sort((a, b) => (a.entityId < b.entityId ? -1 : a.entityId > b.entityId ? 1 : 0));
  const collectionError = validateEntityCollection(entities);
  if (collectionError) return { ok: false, error: collectionError };

  const canonicalEntityBody = stringifyYaml({ entities });
  if (entityBody !== canonicalEntityBody) {
    return { ok: false, error: "the generated bytes are not canonical (manual edits or extra content are present)" };
  }
  if (expectedDigest !== undefined) {
    const actualDigest = createHash("sha256").update(canonicalEntityBody).digest("hex");
    if (actualDigest !== expectedDigest) {
      return { ok: false, error: "the v2 projection digest does not match its generated body (manual edit detected)" };
    }
  }
  if (canonicalEntityBody !== expectedEntityBody) {
    return { ok: false, error: "the generated body does not match the current fragment truth (manual edit detected)" };
  }
  return { ok: true, format };
}

/** Load the registry via the projection, but REFUSE a hand-edited/drifted projection:
 *  the fragments are truth, so identities always come from a fresh fragment projection.
 *  A canonical snapshot from an adopted projection format is compatible and is
 *  rewritten atomically; malformed/non-canonical bytes remain a loud error. */
export function loadHumanRegistry(home: string = getOpenRigHome(), opts: { readOnly?: boolean } = {}): LoadResult {
  const proj = projectHumans(home);
  if (!proj.ok) return { ok: false, error: proj.error };
  const path = projectionPath(home);
  if (!existsSync(path)) {
    // Nobody registered yet (no fragments, so nothing was ever projected) is not a broken registry: still refused,
    // but the message says so and names the registration verb, not a projection repair. It's a confirmed absence:
    // projectHumans has already refused a registry it can't reach, and the projection sits beside the fragments' folder.
    if (proj.entities.length === 0) {
      return { ok: false, error: NO_HUMAN_CONFIGURED, noHumans: true };
    }
    return { ok: false, error: `registry projection missing at ${path} — re-project from the fragments` };
  }
  const stored = readFileSync(path, "utf8");
  if (stored !== proj.body) {
    const snapshot = canonicalProjectionSnapshot(stored, stringifyYaml({ entities: proj.entities }));
    if (!snapshot.ok) {
      return {
        ok: false,
        error: `registry projection HAND-EDITED or drifted at ${path}: ${snapshot.error}. The fragment files remain identity truth; repair by re-projecting them, never by re-adding an existing human or editing the generated file`,
      };
    }
    if (opts.readOnly) return { ok: true, entities: proj.entities };
    const repaired = atomicWrite(path, proj.body);
    if (!repaired.ok) {
      return { ok: false, error: `registry projection drift at ${path}: fragment truth was valid, but atomic re-projection failed: ${repaired.error}` };
    }
  }
  return { ok: true, entities: proj.entities };
}

/** Resolve every registered spelling of a human to its canonical external address.
 * Identity comes from the registry entity, never from a domain/suffix allow-list. A name qualified by another machine (an
 * agent's pod-seat@rig@location, or a person's address there) names someone on that machine, so it never resolves to a person
 * registered here under the same spelling. One qualified by this machine's own id reads as its local name
 * (canonicalSenderSession). */
export function resolveRegisteredHumanAddress(
  sessionRef: string | null | undefined,
  entities: readonly HumanFragment[],
  selfId: string | null = getSelfHostId(),
): string | null {
  if (!sessionRef) return null;
  const parsed = parseSessionName(canonicalSenderSession(sessionRef, selfId));
  const identity = parsed.kind === "external"
    ? parsed.local
    : parsed.kind === "canonical" && !parsed.rig.includes("@")
      ? parsed.member
      : null;
  if (!identity) return null;
  return entities.find((entity) => entity.entityId === identity)?.address ?? null;
}
