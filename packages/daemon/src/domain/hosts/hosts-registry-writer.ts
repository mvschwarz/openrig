// OPR.0.4.6.MH1 FR-5/FR-6 — the daemon-side hosts-registry WRITE twin
// (arch B1 ruling, pins P1–P4).
//
// The browser surface cannot reach the CLI's fs code, so the dashboard
// add/pair path writes through THIS module — a deliberate VERBATIM MIRROR
// of packages/cli/src/host-registry.ts addHostEntry, byte-parity-pinned
// by packages/daemon/test/hosts-add-pair-routes.test.ts (same entries in
// → identical yaml bytes out; P3) and sharing the reader twin's
// validateHostRegistry (identical validation: at-most-one-bearer — bearer
// optional for a tokenless daemon, never both — reserved ids, duplicate ids
// — P3). The reader module stays READ-ONLY
// FOREVER; writes flow ONLY through the single parity-pinned write
// contract (CLI addHostEntry + this twin), reachable daemon-side solely
// via the narrow named add/pair routes (P1 — no generic registry-write
// route exists).
//
// Concurrency (P4): atomic tmp+rename, whole-file LAST-WRITE-WINS on a
// concurrent add — the ceiling is one operator-scale registry file; NO
// locking machinery by design. Two simultaneous adds may drop one entry;
// re-running the add re-converges (add-time validation = load-time
// validation, verbatim).

import { existsSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { createPrivateTextFile } from "../private-text-file.js";
import { dirname, join } from "node:path";
import { stringify as stringifyYaml } from "yaml";
import {
  allRegistryEntries,
  defaultHostRegistryPath,
  isPullReceiverEntry,
  isReverseEntry,
  loadHostRegistry,
  validateHostRegistry,
  type RegistryEntry,
} from "./hosts-registry-reader.js";

export type AddHostResult =
  | { ok: true; path: string; entry: RegistryEntry }
  | { ok: false; error: string };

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
      const content = stringifyYaml({ hosts: allRegistryEntries(validated.registry) });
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
// edit/remove write paths, a VERBATIM MIRROR of the CLI twins in
// packages/cli/src/host-registry.ts (byte-parity-pinned by
// packages/daemon/test/hosts-registry-parity.test.ts). Same ONE write
// contract as add: load-validate (a present-but-invalid registry is NEVER
// overwritten), candidate through validateHostRegistry, atomic tmp+rename.
//
// Boundary pinned here: an edit keeps the host's id and transport FIXED;
// unknown fields fail loud with the allowed set; an empty string clears an
// OPTIONAL field (user, notes, hostId, and the #3269 queue_delivery / queue_pull /
// queue_pull_as) while required fields (target, url) keep the validator's
// non-empty rule; remove deletes ONLY the registry entry. A pull receiver
// (#3269) edits its hostId and notes, and every rewrite keeps the pull receivers.
// ---------------------------------------------------------------------------

/** Fields an edit may touch, per transport (`pull`: an address-less pull receiver, #3269). id/transport never appear here. */
const EDITABLE_FIELDS: Record<"ssh" | "http" | "pull" | "reverse", readonly string[]> = {
  ssh: ["target", "user", "remoteShell", "rigPath", "notes", "queue_delivery", "queue_pull", "queue_pull_as"],
  http: ["url", "notes", "queue_delivery", "headers_file"],
  pull: ["hostId", "notes"],
  // A machine that dials in: its notes and its extra request headers (a door's pass); its credential changes by pairing again.
  reverse: ["notes", "headers_file"],
};

/** Optional editable fields an empty string CLEARS (drops the key). */
const CLEARABLE_FIELDS = new Set(["user", "remoteShell", "rigPath", "notes", "hostId", "queue_delivery", "queue_pull", "queue_pull_as", "headers_file"]);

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
    writeFileSync(tmp, stringifyYaml({ hosts }), { mode: 0o600 });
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

/** Pairing again selects its newly approved grant, without changing a manually supplied credential file or environment. */
export function replaceReversePairingCredential(id: string, file: string, path: string = defaultHostRegistryPath()): UpdateHostResult {
  const loaded = loadExistingForWrite(path);
  if (!loaded.ok) return loaded;
  const previous = loaded.existing.find(h => h.id === id);
  if (!previous || !isReverseEntry(previous)) return { ok: false, error: `host '${id}' is not a machine that dials in` };
  const { bearer_env: _oldEnv, ...rest } = previous;
  const updated = { ...rest, bearer_file: file };
  const validated = validateHostRegistry({ hosts: loaded.existing.map(h => h.id === id ? updated : h) }, path);
  if (!validated.ok) return { ok: false, error: validated.error };
  const writeError = writeRegistryFile(path, allRegistryEntries(validated.registry));
  if (writeError) return { ok: false, error: writeError };
  return { ok: true, path, entry: allRegistryEntries(validated.registry).find(h => h.id === id)!, previous };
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
