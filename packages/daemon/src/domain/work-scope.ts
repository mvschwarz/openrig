import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";

/**
 * Work lands in its place by default: a row created without a mission or slice of its own takes the scope (project:, mission:, slice:)
 * of the work it continues, so a team's requests file themselves under the missions and slices they belong to without anyone adding
 * tags. A service is a mission whose SPEC says `workshape: service`, so a service's rows are filed the same way.
 *
 * Where the scope comes from, in order, and only ever from rows that already carry it (nothing is invented):
 *   1. the row this one answers (replyTo): a reply continues that row's work;
 *   2. its creator's work in progress: every in-progress row the creator holds that has a mission must agree on it (rows without a
 *      scope don't count either way). The slice is taken only when they also agree on it. Disagreement gives nothing, never a guess.
 * The creator's own tags win: any mission: or slice: given means nothing is inherited, and a project: given alone takes a mission only
 * from work in that project. The create says what it took and from which rows, so an agent can see it and correct it.
 */
export interface Scope { project: string | null; mission: string | null; slice: string | null }
export interface InheritedScope {
  /** The tags added to the new row: project: (unless the creator gave one), mission:, and slice: when known. */
  tags: string[];
  /** The rows the scope came from. */
  from: string[];
  basis: "reply" | "work";
}

const KEYS = ["project", "mission", "slice"] as const;

/** The history line a row created with `--no-scope "<reason>"` carries: the reason it belongs to no mission. */
export const NO_SCOPE_NOTE_PREFIX = "no scope: ";
/** The tag such a row carries, so a list read (Studio, an Advisor's offer to file, a health reading) tells it from a row nobody placed. */
export const NO_SCOPE_TAG = "scope:none";
/** A project, mission or slice value OpenRig repeats back as a place or puts in a command: a name, nothing else (rig queue file's shape).
 *  A value outside it is never inherited, offered or written into a command. */
export const PLACE_VALUE = /^[A-Za-z0-9][\w.-]{0,79}$/;
/** A scope whose every value is a plain name. */
const plain = (s: Scope) => (["project", "mission", "slice"] as const).every((k) => s[k] === null || PLACE_VALUE.test(s[k]!));

/** A relay carries the filing it already decided. It must describe only scope tags kept on this request; it never adds a place. */
export function carriedInheritedScope(value: unknown, tags: readonly unknown[] = []): InheritedScope | null {
  if (!value || typeof value !== "object") return null;
  const v = value as Record<string, unknown>;
  if ((v.basis !== "reply" && v.basis !== "work") || !Array.isArray(v.tags) || !v.tags.length || v.tags.length > 3
    || !v.tags.every((t): t is string => typeof t === "string" && /^(project|mission|slice):/.test(t) && tags.includes(t))
    || !Array.isArray(v.from) || !v.from.length || !v.from.every((id): id is string => typeof id === "string" && /^qitem-[\w.-]+$/.test(id))) return null;
  const s = scopeOf(v.tags);
  if (s === "conflict" || !s.mission || !plain(s) || (v.basis === "reply" && v.from.length !== 1)) return null;
  return { tags: [...v.tags], from: [...v.from], basis: v.basis };
}
/** The longest reason kept. */
export const NO_SCOPE_REASON_MAX_CHARS = 200;

/** A row's scope from its tags: each key's value, or null when it has none, or `conflict` when it names two. */
export function scopeOf(tags: readonly unknown[] | null | undefined): Scope | "conflict" {
  const out: Scope = { project: null, mission: null, slice: null };
  for (const key of KEYS) {
    const values = [...new Set((tags ?? []).filter((t): t is string => typeof t === "string" && t.startsWith(`${key}:`))
      .map((t) => t.slice(key.length + 1).trim()).filter(Boolean))];
    if (values.length > 1) return "conflict";
    out[key] = values[0] ?? null;
  }
  return out;
}

const parse = (raw: string | null): unknown[] => { try { const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; } };

function tagsFor(scope: Scope, given: Scope, withSlice: boolean): string[] {
  return [
    ...(!given.project && scope.project ? [`project:${scope.project}`] : []),
    `mission:${scope.mission}`,
    ...(withSlice && scope.slice ? [`slice:${scope.slice}`] : []),
  ];
}

/** The scope a new row takes, or null when it takes none (it has its own, or nothing unambiguous to continue). */
export function inheritedScope(db: Database.Database, holder: string, opts: { tags?: readonly unknown[] | null; replyTo?: string | null } = {}): InheritedScope | null {
  const given = scopeOf(opts.tags);
  if (given === "conflict" || given.mission || given.slice) return null;
  // A project given alone takes a place only from work in that same project.
  const fits = (s: Scope) => !!s.mission && plain(s) && (!given.project || s.project === given.project);
  try {
    if (typeof opts.replyTo === "string" && opts.replyTo) {
      const row = db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(opts.replyTo) as { tags: string | null } | undefined;
      const s = row ? scopeOf(parse(row.tags)) : null;
      if (s && s !== "conflict" && fits(s)) return { tags: tagsFor(s, given, true), from: [opts.replyTo], basis: "reply" };
    }
    const rows = db.prepare("SELECT qitem_id, tags FROM queue_items WHERE destination_session = ? AND state = 'in-progress' ORDER BY ts_created")
      .all(holder) as Array<{ qitem_id: string; tags: string | null }>;
    const scoped: Array<{ id: string; scope: Scope }> = [];
    for (const r of rows) {
      const s = scopeOf(parse(r.tags));
      // A row naming two missions (filed twice, say) or a place that isn't a plain name says nothing either way: skipped, never blocking.
      if (s === "conflict" || !plain(s)) continue;
      if (fits(s)) scoped.push({ id: r.qitem_id, scope: s });
    }
    if (!scoped.length) return null;
    const first = scoped[0]!.scope;
    if (scoped.some((x) => x.scope.mission !== first.mission || (x.scope.project ?? first.project) !== (first.project ?? x.scope.project))) return null;
    const project = scoped.map((x) => x.scope.project).find(Boolean) ?? null;
    const scope: Scope = { project, mission: first.mission, slice: first.slice };
    if (!fits(scope)) return null;
    const sameSlice = scoped.every((x) => x.scope.slice === first.slice);
    return { tags: tagsFor(scope, given, sameSlice), from: scoped.map((x) => x.id), basis: "work" };
  } catch {
    return null;                                            // an unreadable queue invents nothing
  }
}

/** One line on where a row was filed by default: "Filed under <mission> / <slice> (from <id>, the request it answers)". */
export function inheritedScopeWords(s: InheritedScope): string {
  const v = (k: string) => s.tags.find((t) => t.startsWith(`${k}:`))?.slice(k.length + 1);
  const where = [v("mission"), v("slice")].filter(Boolean).join(" / ");
  const from = s.basis === "reply" ? `from ${s.from[0]}, the request it answers`
    : s.from.length === 1 ? `from ${s.from[0]}, the work in progress` : `from ${s.from.length} requests in progress`;
  return `Filed under ${where} (${from}).`;
}

/** How a machine treats a request that lands in no mission (the queue.scope setting): remind (the default) answers with where it could
 *  go; require refuses it unless the creator says why it has none (noScope); off says nothing. */
export type ScopeMode = "off" | "remind" | "require";
export const scopeModeOf = (value: unknown): ScopeMode => value === "off" || value === "require" ? value : "remind";

/** A place a row could be filed, and why it's offered. */
export interface ScopeChoice { project: string | null; mission: string; slice: string | null; why: "reply" | "work" | "service"; from: string | null }

/** The sending daemon's bounded suggestions, for a forwarded unfiled request. Invalid metadata supplies no advice. */
export function carriedScopeChoices(value: unknown): ScopeChoice[] {
  if (!Array.isArray(value) || value.length > CHOICES_SHOWN) return [];
  const out: ScopeChoice[] = [];
  for (const c of value) {
    if (!c || typeof c !== "object" || !["reply", "work", "service"].includes(c.why)
      || (c.project !== null && typeof c.project !== "string") || typeof c.mission !== "string"
      || (c.slice !== null && typeof c.slice !== "string") || !plain(c)
      || (c.why === "service" ? c.from !== null : typeof c.from !== "string" || !/^qitem-[\w.-]+$/.test(c.from))) return [];
    out.push({ project: c.project, mission: c.mission, slice: c.slice, why: c.why, from: c.from });
  }
  return out;
}

const CHOICES_SHOWN = 4;

/** The services a seat owns under one missions root: mission folders whose SPEC.md front matter says `workshape: service` and names
 *  this seat as `owner:` (by its full session or by the name before its @). Read-only and bounded; an unreadable root gives none. */
export function ownedServices(missionsRoot: string | null, holder: string, project: string | null = null): ScopeChoice[] {
  if (!missionsRoot) return [];
  const names = new Set([holder, holder.split("@")[0]!]);
  const out: ScopeChoice[] = [];
  try {
    for (const entry of fs.readdirSync(missionsRoot, { withFileTypes: true }).slice(0, 500)) {
      if (!entry.isDirectory() || !PLACE_VALUE.test(entry.name)) continue;
      let raw: string;
      try { raw = fs.readFileSync(path.join(missionsRoot, entry.name, "SPEC.md"), "utf8").slice(0, 8_000); } catch { continue; }
      const front = /^---\s*\n([\s\S]*?)\r?\n---/.exec(raw)?.[1];
      if (!front) continue;
      const field = (k: string) => new RegExp(`^${k}:\\s*["']?([^"'\\r\\n#]+?)["']?\\s*(?:#.*)?$`, "m").exec(front)?.[1]?.trim() ?? null;
      const owner = field("owner");
      if (field("workshape") !== "service" || !owner || !names.has(owner)) continue;
      out.push({ project, mission: entry.name, slice: null, why: "service", from: null });
    }
  } catch { return []; }
  return out;
}

/** Where a row with no mission could go, from its creator's real context: the request it answers, the work it has in progress (each
 *  distinct place, including the disagreeing ones inheritance won't guess between), and the services it owns. None: nothing to offer. */
export function scopeChoices(db: Database.Database, holder: string, opts: { replyTo?: string | null; services?: ScopeChoice[] } = {}): ScopeChoice[] {
  const out: ScopeChoice[] = [];
  const add = (c: ScopeChoice) => { if (!out.some((o) => o.project === c.project && o.mission === c.mission && o.slice === c.slice)) out.push(c); };
  const scoped = (tags: string | null) => { const s = scopeOf(parse(tags)); return s !== "conflict" && s.mission && plain(s) ? s : null; };
  try {
    if (typeof opts.replyTo === "string" && opts.replyTo) {
      const row = db.prepare("SELECT tags FROM queue_items WHERE qitem_id = ?").get(opts.replyTo) as { tags: string | null } | undefined;
      const s = row ? scoped(row.tags) : null;
      if (s) add({ project: s.project, mission: s.mission!, slice: s.slice, why: "reply", from: opts.replyTo });
    }
    const rows = db.prepare("SELECT qitem_id, tags FROM queue_items WHERE destination_session = ? AND state = 'in-progress' ORDER BY ts_updated DESC LIMIT 50")
      .all(holder) as Array<{ qitem_id: string; tags: string | null }>;
    for (const r of rows) { const s = scoped(r.tags); if (s) add({ project: s.project, mission: s.mission!, slice: s.slice, why: "work", from: r.qitem_id }); }
  } catch { /* an unreadable queue offers what it has */ }
  for (const c of opts.services ?? []) if (plain(c)) add(c);
  return out.slice(0, CHOICES_SHOWN);
}

/** Why a place is offered. `who`: whose context it came from, when the reader isn't that creator (the receiver's notice). */
const whyWords = (c: ScopeChoice, who: string | null = null) => c.why === "reply" ? "the request it answers"
  : c.why === "service" ? (who ? `a service ${who} owns` : "a service you own") : `${who ? `${who}'s` : "your"} work on ${c.from}`;

/** The reminder a create answers with when the row landed in no mission and there are real places to offer, with the exact command that
 *  files it there. Null when there's nothing useful to say. `who` names the creator for a reader who isn't it (the receiver's notice). */
export function unfiledWords(qitemId: string, choices: ScopeChoice[], who: string | null = null): string | null {
  choices = choices.filter(plain);
  if (!choices.length) return null;
  const cmd = (c: ScopeChoice) => `rig queue tag ${qitemId} ${[...(c.project ? [`project:${c.project}`] : []), `mission:${c.mission}`, ...(c.slice ? [`slice:${c.slice}`] : [])]
    .map((t) => `--add ${t}`).join(" ")}`;
  const [first, ...rest] = choices;
  return `Not in a mission yet. To file it with ${whyWords(first!, who)}: ${cmd(first!)}`
    + rest.map((c) => `; with ${whyWords(c, who)}: ${cmd(c)}`).join("") + ".";
}

/** Why a create was refused under queue.scope require, with the places it could go as create flags, and the way out. */
export function scopeRequiredWords(choices: ScopeChoice[]): string {
  choices = choices.filter(plain);
  const flags = (c: ScopeChoice) => [`--mission ${c.mission}`, ...(c.slice ? [`--slice ${c.slice}`] : []), ...(c.project ? [`--tags project:${c.project}`] : [])].join(" ");
  const offer = choices.length
    ? `File it with ${choices.map((c) => `${whyWords(c)}: ${flags(c)}`).join("; or ")}`
    : "Give it a place with --mission <id> (and --slice <id>)";
  return `Not created: this machine asks every request to be in a mission (queue.scope is require), and this one isn't. ${offer}; or, if it belongs to none, say why: --no-scope "<reason>".`;
}
