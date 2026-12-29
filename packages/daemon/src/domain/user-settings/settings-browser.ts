import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, isAbsolute } from "node:path";
import { getOpenRigHome } from "../../openrig-compat.js";
import { SETTINGS_VALID_KEYS, describeSettingKey, type SettingKeyDescription, type SettingsStore, type ResolvedSetting } from "./settings-store.js";
import { connectionsProjection, readConnectionConfiguration } from "../gateway/connections-projection.js";
import { DEFAULT_CONFIG, INHERIT_INBOUND_DESTINATION, LEGACY_INBOUND_DESTINATION } from "../gateway/slack/config.js";
import { projectionPath } from "../gateway/human-registry.js";
import { loadHostRegistry } from "../hosts/hosts-registry-reader.js";
import { DEFAULT_HEALTH_POLICY, validateHealthPolicy } from "../health-policy.js";
import { describeDefaultReceiver, type DefaultReceiver } from "../default-receiver.js";

type Value = string | number | boolean | null;
type State = "available" | "missing" | "malformed" | "unavailable";
type Kind = "scalar" | "text" | "path" | "identity" | "url" | "names" | "paths" | "hosts" | "origins" | "withheld";
/** Each is optional and separate: the rules a value must meet, whether a write route exists for the key, when a change is
 * known to take effect, and (above, on the entry) whether this caller is shown the value. None implies another. */
export interface BrowserEntryMetadata extends SettingKeyDescription {
  /** "daemon_restart" when the application guidance says so; otherwise "unknown": OpenRig does not guess. */
  appliesAt: "daemon_restart" | "unknown";
}
export interface BrowserEntry extends BrowserEntryMetadata {
  key: string;
  group: "general" | "slack" | "people" | "hosts" | "health";
  value: Value;
  defaultValue: Value;
  defaultKnown: boolean;
  subject?: string;
  source: "env" | "file" | "default" | "unreported" | "unavailable";
  visibility: "shown" | "withheld" | "unavailable";
  reason: string | null;
  scope: string;
  application: string;
  /** Set by a profile that manages this machine (profile-managed.json): its name and why, each withheld (null) when unsafe. */
  managed?: { profile: string | null; reason: string | null };
}
interface BrowserSource { id: string; state: State; path: string | null; detail: string; }

/** Names are presentation policy, never a second setting registry or resolver. */
const PATHS = new Set(["db.path", "transcripts.path", "workspace.root", "workspace.slices_root",
  "workspace.steering_path", "workspace.specs_root", "workspace.projects_root", "workspace.catalog_path",
  "topology.root", "context.root", "skills.root", "policies.claude_compaction.message_file_path", "policies.claude_compaction.preparation_root",
  "files.studio_socket"]);
const IDENTITIES = new Set(["daemon.host", "host.name", "host.selected", "context.system_world",
  "ui.timezone", "agents.advisor_session", "agents.operator_session", "workspace.operator_seat_name",
  "workflow.exception_routing", "policies.idle_gate_qitem.auto_register", "terminal.tmux_server",
  "terminal.macos_app"]);
const INSTRUCTIONS = new Set(["policies.claude_compaction.pre_compact_instruction",
  "policies.claude_compaction.compact_instruction", "policies.claude_compaction.message_inline",
  "policies.claude_compaction.post_restore_audit_instruction"]);
function kindFor(key: string): Kind {
  if (PATHS.has(key)) return "path";
  if (IDENTITIES.has(key)) return "identity";
  if (INSTRUCTIONS.has(key)) return "withheld";
  if (key === "files.allowlist" || key === "progress.scan_roots") return "paths";
  // Who can reach this computer: shown when the list is one Core itself would use, so a person can see and change what they set.
  if (key === "daemon.allowed_hosts") return "hosts";
  if (key === "daemon.allowed_origins") return "origins";
  if (key === "recovery.provider_auth_env_allowlist" || key === "policies.idle_gate_qitem.opt_in_sessions" || key === "provider.selected") return "names";
  return "scalar";
}

/** What the settings view shows in place of a password in an allowlist entry's user part. */
export const ALLOWLIST_MASK = "•••";
// An entry's scheme and the rest of the entry, up to its ",". Its user part ends at that text's LAST "@", so a password holding an "@", a
// space, "/", "?" or "#" (a malformed entry an environment value can carry unchecked) is masked whole. A later "@" masks more, never less.
// Found by a scan linear in the text's length: each "://", then its scheme back over the run of scheme characters before it. (An unanchored
// scheme pattern retried at every letter of a long value with no "://", and a rejected save quotes the caller's whole value.) Any "://"
// masks its user part, whatever its scheme: Core's origin check accepts an entry by its "://", so one whose scheme doesn't start with a
// letter, or has none, still hides its password.
const SCHEME_CHAR = /[a-z0-9+.-]/i;
const userAndHost = (auth: string) => {
  const at = auth.lastIndexOf("@");
  if (at < 0) return null;
  const user = auth.slice(0, at), colon = user.indexOf(":");
  return colon < 0 ? null : { name: user.slice(0, colon), password: user.slice(colon + 1), host: auth.slice(at + 1) };
};
/** An allowlist's text with each entry's password masked (display only; everything else as configured). @param text the configured list */
export function maskAllowlist(text: string): string {
  let out = "", from = 0;
  for (let i = text.indexOf("://"); i >= 0; i = text.indexOf("://", i + 1)) {
    if (i < from) continue;
    let start = i; while (start > from && SCHEME_CHAR.test(text[start - 1]!)) start--;   // the run of scheme characters before the "://"
    const comma = text.indexOf(",", i + 3), end = comma < 0 ? text.length : comma;
    const scheme = text.slice(start, i + 3), u = userAndHost(text.slice(i + 3, end));
    out += text.slice(from, start) + (u ? `${scheme}${u.name}:${ALLOWLIST_MASK}@${u.host}` : text.slice(start, end));
    from = end; i = end - 1;
  }
  return out + text.slice(from);
}
/** An allowlist as the settings view shows it: a configured credential's value redacted, then each entry's password masked. The view and a
 *  save's restore both use this, so an entry left as shown is recognised exactly. @param text the configured list @param redact the
 *  configured credentials' redactor (readConnectionConfiguration's text) */
// A C1 control character (U+0080-U+009F) shows as a space, as the redactor already shows C0 ones; the view, a save's restore and a
// rejection all use this one transformation, so they stay in step.
export const allowlistShown = (text: string, redact: (v: unknown) => string | null) => maskAllowlist(redact(text) ?? text).replace(/[\u0080-\u009f]/g, " ");
/** The redactor the settings view uses on this machine. @param home OpenRig's home */
export const allowlistRedactor = (home = getOpenRigHome()) => readConnectionConfiguration(home).text;
/** A list saved from the settings view: an entry whose whole text is exactly what the view showed for a stored entry (its password masked,
 *  a configured credential redacted) gets that stored entry back, so an entry left as shown never has the mask or a redaction written over
 *  it. Stored entries that showed the same text are matched in the order they appear. Any other entry (changed, new, or with no stored
 *  entry left that showed it) is saved as written. @param next the list as saved @param stored the list as configured now
 *  @param redact the view's redactor (allowlistRedactor) */
export function restoreMaskedAllowlist(next: string, stored: string, redact: (v: unknown) => string | null = () => null): string {
  const shown = new Map<string, string[]>();
  for (const item of stored.split(",")) {
    // Trimmed like the saved entries below: a C1 character at an entry's end shows as a space, which a saved entry never keeps.
    const entry = item.trim(), display = allowlistShown(entry, redact).trim();
    if (entry && display !== entry) shown.set(display, [...(shown.get(display) ?? []), entry]);
  }
  if (!shown.size) return next;
  return next.split(",").map((item) => {
    const text = item.trim(), kept = shown.get(text)?.shift();
    return kept === undefined ? item : item.replace(text, () => kept);   // a function: `$` in the stored text is never a replacement pattern
  }).join(",");
}

/** Value/type policy first; credential and terminal-control checks are defense in depth.
 * Unknown objects and unreviewed strings are never serialized, even under an innocent key. */
function safeValue(value: unknown, kind: Kind, redact: (v: unknown) => string | null): { value: Value; reason: string | null } {
  const hidden = (reason: string) => ({ value: null, reason });
  if (value === null || value === undefined) return { value: null, reason: null };
  if (kind === "withheld") return hidden("Authored instruction contents withheld; inspect at the owning source.");
  if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) {
    return kind === "scalar" ? { value, reason: null } : hidden("Unexpected value type withheld.");
  }
  // A list of names (a host's typing_off sessions): each item checked as one value of the same kind, shown joined, or the
  // whole list withheld with the first item's reason. Never a list of anything but text.
  if (Array.isArray(value) && (kind === "identity" || kind === "names")) {
    if (!value.every((item) => typeof item === "string")) return hidden("Unexpected value type withheld.");
    for (const item of value) {
      const checked = safeValue(item, kind, redact);
      if (checked.reason) return hidden(checked.reason);
    }
    return { value: value.join(", "), reason: null };
  }
  if (typeof value !== "string") return hidden("Unexpected value type withheld.");
  // The daemon's two allowlists: the person's own configured text, shown as it is (the page escapes it) and never withheld, so they can
  // see and change what they set. Only a secret is masked: a configured credential's value (redact), and a password in an entry's user part.
  if (kind === "hosts" || kind === "origins") {
    return { value: allowlistShown(value, redact), reason: null };
  }
  if (!value) return { value: "", reason: null };
  if (kind === "scalar") return hidden("Unreviewed string value withheld.");
  if (/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(value) || redact(value) !== value || value.includes("[redacted]")
    || /(?:xox[baprs]-|xapp-|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{16}|-----BEGIN [^-]*PRIVATE KEY|(?:bearer|password|secret|token)\s*[:=])/i.test(value)) {
    return hidden("Credential-bearing or unsafe text withheld.");
  }
  if (kind === "url") {
    try {
      const url = new URL(value);
      if (!["http:", "https:"].includes(url.protocol)) return hidden("Unsupported target URL withheld.");
      // Paths may contain opaque credentials too: show the address, never arbitrary URL components.
      return { value: url.origin, reason: url.username || url.password || url.search || url.hash || url.pathname !== "/"
        ? "URL credentials, path, query and fragment withheld." : null };
    } catch { return hidden("Invalid target URL withheld."); }
  }
  if (value.includes("://")) return hidden("URI contents withheld outside the target-address view.");
  if (kind === "path" && (!isAbsolute(value) && !value.startsWith("~/") && !/^[A-Za-z0-9_. /-]+$/.test(value))) {
    return hidden("Unrecognized path form withheld.");
  }
  if (kind === "path" && /[?#=]/.test(value)) return hidden("Potentially sensitive path components withheld.");
  if (kind === "identity" && !/^[A-Za-z0-9_.:@/+ -]*$/.test(value)) return hidden("Unexpected identity text withheld.");
  if (kind === "names" && !/^[A-Za-z0-9_.:@/, -]*$/.test(value)) return hidden("Unexpected name-list contents withheld.");
  if (kind === "paths" && !value.split(",").every((p) => /^[A-Za-z0-9_.-]+:(?:\/|~\/|\.\/)[^?=#]*$/.test(p.trim()))) {
    return hidden("Unexpected named-path contents withheld.");
  }
  return { value, reason: null };
}

/** The settings a profile that manages this machine sets, from `<home>/profile-managed.json`:
 * `{ profile, source?, keys: [{ key, reason? }] }`. Read only, and only to note those settings (what a change means for the profile is its reason to say); it changes no
 * value and refuses no write. A file that isn't that shape marks nothing and reads as malformed. */
function profileManaged(home: string, redact: (v: unknown) => string | null) {
  const path = join(home, "profile-managed.json");
  const file = sourceFile(path);
  const keys = new Map<string, NonNullable<BrowserEntry["managed"]>>();
  if (file.bytes === null) return { path, state: file.state, keys };
  try {
    const raw = JSON.parse(file.bytes) as { profile?: unknown; keys?: unknown };
    if (!raw || typeof raw !== "object" || Array.isArray(raw) || typeof raw.profile !== "string" || !raw.profile
      || !Array.isArray(raw.keys) || raw.keys.length > 500) throw new Error("not a profile");
    const profile = safeValue(raw.profile, "identity", redact).value as string | null;
    for (const k of raw.keys as unknown[]) {
      const item = k as { key?: unknown; reason?: unknown } | null;
      if (!item || typeof item !== "object" || typeof item.key !== "string" || !item.key
        || (item.reason !== undefined && typeof item.reason !== "string")) throw new Error("not a profile key");
      const reason = typeof item.reason === "string" && item.reason ? safeValue(item.reason, "text", redact).value as string | null : null;
      keys.set(item.key, { profile, reason });
    }
    return { path, state: "available" as State, keys };
  } catch { return { path, state: "malformed" as State, keys: new Map() }; }
}

/** File state only. Resolution/defaulting stays with each existing domain owner. */
function sourceFile(file: string): { state: State; bytes: string | null } {
  try { return { state: "available", bytes: readFileSync(file, "utf8") }; }
  catch (error) { return { state: (error as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unavailable", bytes: null }; }
}
/** The keys whose guidance below says a daemon restart or startup applies them. The browser test ties this to that text. */
const DAEMON_RESTART_KEYS = new Set([
  "terminal.tmux_server", "retention.enabled",
  "daemon.allowed_hosts", "daemon.allowed_origins", "files.studio_socket", "press.enabled",
]);
function application(key: string): string {
  if (key === "daemon.seat_poll_interval_ms" || key === "daemon.identity_poll_interval_ms") return "Applied by the running daemon within about a second of a saved change, unless the daemon's environment sets it; rig ps --resources shows the cadence in use.";
  if (key === "daemon.allowed_hosts" || key === "daemon.allowed_origins") return "Read once at daemon startup; restart the daemon to apply. OPENRIG_ALLOWED_HOSTS / OPENRIG_ALLOWED_ORIGINS win whenever set, even empty.";
  if (key === "press.enabled") return "Read at every Studio start; a daemon restart applies a saved change.";
  if (key === "files.studio_socket") return "Read once at daemon startup; restart the daemon to apply. Empty: no Studio Files service, so every root is saved by Core.";
  if (key === "daemon.start_readiness_wait_seconds") return "Read by each later daemon start (rig daemon start, rig start, rig up, the TUI); the running daemon doesn't use it.";
  if (key === "terminal.tmux_server") return "Selected at daemon restart; surviving sessions keep their previous server until deliberately stopped. See terminal status for the effective choice.";
  if (key === "ui.terminal.max_live_terminals") return "Legacy web client; unset resolver value, consumer fallback 2. No TUI limit implied.";
  if (key === "workflow.exception_routing") return "Unset leaves routing to workflow/class/host precedence; running route unverified.";
  if (key === "ui.timezone") return "Daemon-instance value; TUI display timezone is client-local and selected at launch.";
  if (key.startsWith("snapshots.periodic.")) return "Selected when the snapshot scheduler starts; running scheduler unverified.";
  if (key === "retention.enabled") return "Selected at daemon startup; running sweeper unverified.";
  if (key.startsWith("retention.")) return "Read on the retention sweep; last applied value unverified.";
  if (key.startsWith("policies.claude_compaction.")) return "Read by the compaction policy consumer; running action unverified.";
  if (key === "terminal.status_bar" || key.startsWith("runtime.")) return "Future launch behavior; existing sessions not verified.";
  if (key === "terminal.history_limit") return "Written into ~/.tmux.conf by rig setup; a running tmux server keeps its old limit until it restarts or sources the file.";
  return "Resolved configuration; running application unverified.";
}

/** Additive safe view of existing owners. No mutation, host probe, provider call or repair. */
export function settingsBrowser(store: SettingsStore, gateway: Record<string, unknown> | null = null, home = getOpenRigHome(),
  receiver: DefaultReceiver | null = null) {
  const read = readConnectionConfiguration(home);
  const redact = read.text;
  const entries: BrowserEntry[] = [];
  const sources: BrowserSource[] = [];
  const safePath = (path: string) => safeValue(path, "path", redact).value as string | null;
  function add(key: string, group: BrowserEntry["group"], value: unknown, defaultValue: unknown,
    source: BrowserEntry["source"], kind: Kind = "scalar", scope = "Displayed daemon instance",
    applied = "Configured only; running application unverified.") {
    const v = safeValue(value, kind, redact);
    const d = safeValue(defaultValue, kind, redact);
    entries.push({ key, group, value: v.value, defaultValue: d.value, defaultKnown: defaultValue !== undefined && !["people", "hosts"].includes(group), source,
      visibility: source === "unavailable" ? "unavailable" : v.value === null && v.reason ? "withheld" : "shown",
      reason: v.reason ?? d.reason, scope, application: applied,
      ...describeSettingKey(key), appliesAt: DAEMON_RESTART_KEYS.has(key) ? "daemon_restart" : "unknown" });
  }
  const file = sourceFile(store.configPath);
  let generalState = file.state;
  let resolved: Record<string, ResolvedSetting> | null = null;
  try {
    if (file.bytes !== null) {
      const raw: unknown = JSON.parse(file.bytes);
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("invalid object");
    }
  } catch { generalState = "malformed"; }
  if (generalState !== "malformed" && generalState !== "unavailable") {
    try { resolved = store.resolveAllWithSource(); }
    catch { generalState = "unavailable"; }
  }
  sources.push({ id: "general", state: generalState, path: safePath(store.configPath),
    detail: "Environment > file > derived default. Exact winning variable and rejected-override warnings are not reported by the resolver." });
  for (const key of SETTINGS_VALID_KEYS) {
    const r = resolved?.[key];
    add(key, "general", r?.value, r?.defaultValue, r?.source ?? "unavailable", kindFor(key),
      key === "ui.terminal.max_live_terminals" ? "Legacy web client" : "Displayed daemon instance", application(key));
  }
  // Derived, not a setting: the agent that receives answers nothing else reads, from agents.operator_session or the
  // kernel operator. Shown with where it came from and its state; changed with rig config set agents.operator_session.
  if (receiver) {
    // The description names the session and can quote the setting: when either is withheld, so is the description.
    const unsafe = [receiver.session, resolved?.["agents.operator_session"]?.value]
      .some((v) => typeof v === "string" && v !== "" && safeValue(v, "identity", redact).value === null);
    add("agents.default_receiver", "general", receiver.session ?? "", undefined,
      receiver.source === "setting" ? resolved?.["agents.operator_session"]?.source ?? "unreported" : "default", "identity",
      "Displayed daemon instance", unsafe
        ? "Withheld: agents.operator_session holds credential-bearing or unsafe text, so the receiving agent isn't described here. Inspect it at its source."
        : describeDefaultReceiver(receiver));
  }
  if (resolved) {
    for (const host of store.listFeedHostSubscriptions()) {
      const key = "feed.subscriptions." + host.hostId + ".enabled";
      const r = store.resolveFeedHostSubscription(key)!;
      add(key, "general", r.value, r.defaultValue, r.source);
    }
  }

  const c = connectionsProjection(home, gateway, store, read);
  sources.push({ id: "slack", state: read.sourceState, path: safePath(read.configPath),
    detail: c.configuration ? (c.configuration.enabled ? "Enabled" : "Disabled") + "; applied " + c.running.applied + "; external reach unverified."
      : "Configuration unavailable; no disabled/default success inferred." });
  const slackKinds: Record<string, Kind> = { enabled: "scalar", inboundDestination: "identity",
    outboundDestinations: "names", sourceLabel: "text", channel: "identity", requiredScopes: "names",
    minimumLevelThatPosts: "identity", minimumLevelThatInterrupts: "identity" };
  for (const [key, kind] of Object.entries(slackKinds)) {
    const cfg = read.cfg as unknown as Record<string, unknown> | null;
    const defs = DEFAULT_CONFIG as unknown as Record<string, unknown>;
    const flatten = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string") ? v.join(", ") : v;
    // The cross-reference to Agents & runtime: an unchosen destination is the host's receiving agent.
    const unchosen = key === "inboundDestination" && (!cfg || cfg[key] === INHERIT_INBOUND_DESTINATION);
    add("slack." + key, "slack", cfg ? flatten(cfg[key]) : null, flatten(defs[key]),
      cfg ? read.fields.includes(key) ? "file" : "default" : "unavailable", kind, undefined,
      unchosen ? receiver?.session
        ? "Not chosen: when the connector starts, unrouted messages go to the default receiving agent (Agents & runtime)."
        // A receiver that couldn't be read (or wasn't resolved here) is unknown, not absent.
        : receiver && receiver.state !== "unknown"
          ? `Not chosen: this host has no receiving agent (Agents & runtime), so when the connector starts, unrouted messages go to ${LEGACY_INBOUND_DESTINATION} for compatibility, as before.`
          : `Not chosen: OpenRig couldn't tell whether this host has a receiving agent (Agents & runtime). If it still can't when the connector starts, unrouted messages go to ${LEGACY_INBOUND_DESTINATION} for compatibility, as before.`
        : undefined);
  }
  // #192: the channel map as one read-only line, "match: channel" per entry.
  add("slack.channelMap", "slack", read.cfg ? c.configuration!.channelMap.map((e) => `${e.match ?? "withheld"}: ${e.channel ?? "withheld"}`).join(", ") : null, "",
    read.cfg ? read.cfg.channelMap !== undefined ? "file" : "default" : "unavailable", "names");
  add("slack.credentialFile", "slack", read.cfg ? Boolean(read.cfg.secretsEnvFile) : null, false,
    read.cfg ? read.fields.includes("secretsEnvFile") ? "file" : "default" : "unavailable");
  entries.at(-1)!.reason = "Credential file reference presence only; reference and contents withheld.";
  for (const name of ["botToken", "appToken"] as const) {
    add("slack." + name, "slack", c.configuration?.[name], null, c.configuration ? "unreported" : "unavailable", "identity");
    entries.at(-1)!.defaultKnown = false;
    entries.at(-1)!.reason = "Credential resolution presence only; values and provenance withheld.";
  }

  const humanPath = projectionPath(home);
  const humanFile = sourceFile(humanPath);
  sources.push({ id: "people", state: c.registry.state === "available" ? "available"
    : humanFile.state === "available" ? "malformed" : humanFile.state, path: safePath(humanPath),
    detail: "Read-only registry; canonical fragments own identity. Per-field defaults are not reported. Registration does not prove delivery." });
  const subjectKey = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
  for (const h of c.humans) {
    // Stable opaque keys preserve refresh selection without reflecting authored identity contents.
    const prefix = "people." + h.browserKey + ".";
    const subject = safeValue(h.displayName, "text", redact).value as string | null;
    for (const [key, value] of Object.entries({ entityId: h.entityId, address: h.address, displayName: h.displayName,
      class: h.class, deliveryClass: h.deliveryClass, availability: h.availability, away: h.away, excluded: h.excluded })) {
      add(prefix + key, "people", value, null, "file", key === "away" || key === "excluded" ? "scalar" : key === "displayName" ? "text" : "identity");
      entries.at(-1)!.subject = subject ?? "Person";
    }
    h.bindings.forEach((b) => {
      for (const [key, value] of Object.entries(b)) {
        if (key === "browserKey") continue;
        add(prefix + "bindings." + b.browserKey + "." + key, "people", value, null, "file", key === "credentialReference" ? "scalar" : "identity");
        entries.at(-1)!.subject = subject ?? "Person";
        if (key === "credentialReference") entries.at(-1)!.reason = "Credential reference presence only; reference and contents withheld.";
      }
    });
  }

  const hostPath = join(home, "hosts.yaml");
  const hostFile = sourceFile(hostPath);
  const hosts = loadHostRegistry(hostPath);
  sources.push({ id: "hosts", state: hosts.ok ? "available" : hostFile.state === "available" ? "malformed" : hostFile.state,
    path: safePath(hostPath), detail: "Authored registered targets only; no connection or readiness probe." });
  if (hosts.ok) hosts.registry.hosts.forEach((host) => {
    const prefix = "hosts." + subjectKey(host.id) + ".";
    const optional = host.transport === "http" ? { bearer_env: null, bearer_file: null } : { user: null };
    for (const [key, value] of Object.entries({ hostId: null, notes: null, ...optional, ...host })) {
      const credential = key === "bearer_env" || key === "bearer_file";
      add(prefix + key, "hosts", credential ? Boolean(value) : value, null, "file",
        credential ? "scalar" : key === "notes" ? "withheld" : key === "url" ? "url" : "identity",
        "Registered target metadata; displayed instance owns this declaration");
      entries.at(-1)!.subject = safeValue(host.id, "identity", redact).value as string | null ?? "Target";
      if (credential) entries.at(-1)!.reason = "Authentication reference presence only; reference and contents withheld.";
      if (key === "notes") entries.at(-1)!.reason = "Free-form notes withheld.";
    }
  });

  const healthPath = join(home, "health", "policy.json");
  const healthFile = sourceFile(healthPath);
  let healthState = healthFile.state;
  let health: typeof DEFAULT_HEALTH_POLICY | null = null;
  try {
    if (healthFile.state === "missing") health = DEFAULT_HEALTH_POLICY;
    else if (healthFile.bytes !== null) health = validateHealthPolicy(JSON.parse(healthFile.bytes));
  } catch { healthState = "malformed"; }
  sources.push({ id: "health", state: healthState, path: safePath(healthPath),
    detail: "Validated health policy. Context-pressure settings are resolved separately; no evaluation or notification." });
  function policyLeaves(value: unknown, defaults: unknown, prefix = "health.policy") {
    if (defaults && typeof defaults === "object" && !Array.isArray(defaults)) {
      for (const [key, d] of Object.entries(defaults)) policyLeaves((value as Record<string, unknown> | null)?.[key], d, prefix + "." + key);
    } else {
      const flatten = (v: unknown) => Array.isArray(v) ? v.join(", ") : v;
      add(prefix, "health", flatten(value), flatten(defaults), health ? healthFile.state === "missing" ? "default" : "file" : "unavailable",
        typeof defaults === "string" || defaults === null || Array.isArray(defaults) ? "names" : "scalar");
    }
  }
  policyLeaves(health, DEFAULT_HEALTH_POLICY);

  // A profile that manages this machine: listed only when its file exists (no profile is the ordinary case).
  const profile = profileManaged(home, redact);
  if (profile.state !== "missing") {
    sources.push({ id: "profile", state: profile.state, path: safePath(profile.path),
      detail: "Settings a profile that manages this machine sets. A change here is still written; each key's reason says what it means for the profile." });
  }
  for (const e of entries) { const m = profile.keys.get(e.key); if (m) e.managed = m; }
  return { observedAt: new Date().toISOString(), home: safePath(home), sources, entries,
    exclusions: [
      "Rig/project/workflow/seat declarations remain in their owning Specs and rig views.",
      "Provider credentials and private runtime files are outside CONFIG.",
      "Arbitrary unregistered JSON keys are unsupported.",
      "Slack queueUrl is unused; retired alertTag is not a supported control.",
      "Instruction bodies, free notes, credential contents and sensitive URL components are withheld.",
    ],
    readOnly: true };
}
