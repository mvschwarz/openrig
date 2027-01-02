// The Press's standing duties on a self-hosted install: each team (pod with a lead) has its daily post reminder and the location has its
// one daily front-page reminder, with no hand setup. The duties are Core watchdog `periodic-reminder` jobs made by the digests skill's own
// `setup --register`; this host only decides when to ask for them.
//
// When: once after the host starts, then every CHECK_EVERY_MS. A check reads Core's roster (local HTTP); the watchdog and the skill are
// asked only when the roster shows a team (or the front page) not yet ensured, so a team created later gets its duties at the next check.
// A roster with only the kernel, or an unreadable one, does nothing. One check at a time; a second trigger joins the one running.
//
// Who registers: `openrig-studio`, a name and not a seat (no occupant generation), so a lead handover never stops the duty. The skill's
// --registered-by runs its registration child as that name; the skill itself runs as the lead (whoami picks the writer), without any seat
// node identity of this process.
//
// What is kept: any duty that exists stays as it is, its due time included (no setup runs for it). A live duty registered by a seat (the
// old lead-registered shape, which a handover stops) moves to openrig-studio: an identical spec and target,
// registered for the time left to its next due, read back, and only then the old one stopped; on any failure the original stays.
//
// `pressDuties: false` in the Studio config turns this off (OpenRig writes it there from its `press.enabled false` setting): nothing is
// registered, and the reminders openrig-studio registered are stopped with a reason, so Core keeps their history and a later start with the
// Press on sets them up again. Anyone else's reminder, and another Studio's (one naming another --config), is left as it is.
//
// A team's post goes to the seat the skill itself treats as the pod's lead (podsOf): its <pod>-lead seat, else the pod's first seat in
// Core's order. An older skill settles only that seat's post to a day after it fires; any other seat's would keep firing every few hours.
// So a pod with no lead seat (picked by Core's order, which nothing promises) gets its post only from a skill that settles whichever seat
// writes (settleWriterPost). A pod whose seat by that rule isn't an agent gets no post duty, and the status says so.
//
// Each workstream with a lead (the registry's coordinator, an agent seat here) has its daily journal reminder, between the teams' posts and
// the front page (the skill times it: 06:00 in the owner's zone). A workstream's lead changing moves Studio's own journal duty to the new
// lead; a retired workstream's own duty is stopped. Needs a skill that times journals (journalDue); an older one registers none.
//
// A duty someone stopped stays off: when a team (or the front page) has no live duty and its newest stopped one was stopped with no
// reason (Core records operator_stopped; Studio and the skill always give one), Studio registers nothing for it, even after a restart.
//
// The front page's lead (one per location): the Studio config's `lead` when it is a team's lead here; otherwise the lead of the oldest
// team, by Core's rig id (a ULID, so creation order) and then pod name. An existing front-page duty is kept whoever it names.
//
// The skill's setup runs as the lead's session name, so Core records its reads under the lead. Only its registration child runs as
// openrig-studio, through --registered-by.
//
// A team whose lead seat changed: once the new lead has its post duty, Studio's own duty for the former lead (same pod, same rig) is
// stopped, so the team keeps one daily post. A seat's or another registrar's duty is never stopped for this.
//
// The check every CHECK_EVERY_MS is not a scheduler: it writes nothing and fires nothing. It only notices a team made after start and
// makes sure its duties exist. Core's watchdog alone fires the duties, and the lead's own work writes each page.
//
// When the duties come: firstDue() answers Home's empty Press ("<lead>'s first post comes tonight at 10 PM, …") from the last watchdog read
// (a check's own, or one it makes when that read is a few minutes old or a duty in it has come due), whoever registered the duties.
//
// The skill: STUDIO_DIGESTS_SKILL (an absolute digests.mjs) when set; else Core's own plugin copy, OPENRIG_CORE_PLUGIN_DIR/skills/digests/
// scripts/digests.mjs, else $OPENRIG_HOME (default ~/.openrig)/plugins/openrig-core/skills/digests/scripts/digests.mjs. Core copies that
// plugin at every daemon start. None found, or one without --registered-by: nothing is registered, and the next check tries again.
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PRESS_DUTY_JOBS } from "./places/lib/items.mjs";
import { pressDir } from "./places/lib/press.mjs";
import { storeFor } from "./places/lib/context.mjs";
import { STREAM } from "./places/lib/workstreams.mjs";
import { zoneOf } from "./places/lib/press-read.mjs";

export const REGISTRAR = "openrig-studio";
export const CHECK_EVERY_MS = 10 * 60_000;
const PRESS_SPEC = /digests\.mjs draft (?:post|team|front-page|journal)(?![\w.-])/;
const FRONT_SPEC = /digests\.mjs draft front-page(?![\w.-])/;
const APP_SEAT_SPEC = /digests\.mjs draft (?:post|team|front-page)(?![\w.-])/;   // the duties a Studio app's own agent may hold from before it was left out
const SETTLED_SPEC = /digests\.mjs draft (?:post|front-page|journal)(?![\w.-])/;   // the kinds the skill re-times to a day after each firing
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/, SEAT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,80}@[A-Za-z0-9][A-Za-z0-9._-]{0,80}$/;
const esc = (/** @type {string} */ s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const str = (/** @type {any} */ v) => (typeof v === "string" && v ? v : null);

/** @typedef {{ code: number, out: string, err: string }} Ran */
/** @typedef {(args: string[], opts?: { env?: NodeJS.ProcessEnv }) => Promise<Ran>} Run */
/** @typedef {{ rigId: string, pod: string, lead: string, firstSeat?: boolean, seats?: string[] }} Team */

/** The digests skill this location registers with, as described at the top. @returns {string | null} */
export function findSkill(env = process.env, exists = (/** @type {string} */ f) => fs.existsSync(f), home = os.homedir()) {
  const rel = path.join("skills", "digests", "scripts", "digests.mjs");
  if (env.STUDIO_DIGESTS_SKILL) return path.isAbsolute(env.STUDIO_DIGESTS_SKILL) && exists(env.STUDIO_DIGESTS_SKILL) ? env.STUDIO_DIGESTS_SKILL : null;
  const cands = [env.OPENRIG_CORE_PLUGIN_DIR && path.isAbsolute(env.OPENRIG_CORE_PLUGIN_DIR) ? path.join(env.OPENRIG_CORE_PLUGIN_DIR, rel) : null,
    path.join(env.OPENRIG_HOME || path.join(home, ".openrig"), "plugins", "openrig-core", rel)];
  return cands.find((f) => f && exists(f)) ?? null;
}

/** Core's roster for this Studio: every rig's agents when it lists all rigs (agentRigs "all"), else the lead's rig; never the kernel or an
 *  archived rig. null when Core's list or any rig's nodes can't be read (an unread rig could hold the front page's lead).
 *  @param {(p: string, timeoutMs?: number) => Promise<{ status: number, body: any }>} daemon */
export async function coreRoster(daemon, cfg) {
  const ps = await daemon("/api/ps", 10_000);
  if (ps.status !== 200 || !Array.isArray(ps.body)) return null;
  const leadRig = str(cfg.lead)?.split("@")[1] ?? null;
  const rigs = ps.body.filter((r) => r && str(r.rigId) && !r.isArchived && (r.rigName ?? r.name) !== "kernel"
    && (cfg.agentRigs === "all" || (leadRig !== null && (r.rigName ?? r.name) === leadRig)));
  const nodes = [];
  for (const r of rigs.slice(0, 50)) {
    const n = await daemon(`/api/rigs/${encodeURIComponent(r.rigId)}/nodes`, 10_000);
    if (n.status !== 200 || !Array.isArray(n.body)) return null;
    nodes.push(...n.body.filter((x) => x && typeof x === "object").map((x) => ({ rigName: r.rigName ?? r.name, ...x, rigId: r.rigId })));
  }
  return nodes;
}

/** The teams in a roster, each with the seat the digests skill itself treats as the pod's lead, because only that seat's post settles to a
 *  day after it fires (the skill's leadOf: the pod's <pod>-lead@<rig> seat, else its first seat; the skill reads only the lead's own rig).
 *  A duty for any other seat would keep its first interval and fire every few hours. The skill's pod is every node of that pod in its own
 *  rig, in Core's order (`rig ps --nodes`, the same order as the rig's nodes read here), so this applies the same rule to the same list:
 *  the pod's <pod>-lead seat, else its first node. When that seat isn't an agent seat, the pod is no team (`unled`). The config's lead
 *  never changes a post's seat. The kernel is never a team, and a Studio app's own agent is no team's seat. @returns {{ teams: Team[], unled: { rigId: string, pod: string }[] }} */
export function podsOf(nodes) {
  /** @type {Map<string, { rigId: string, pod: string, members: any[] }>} */
  const pods = new Map();
  for (const n of Array.isArray(nodes) ? nodes : []) {
    const seat = str(n?.canonicalSessionName), lid = str(n?.logicalId), rigId = str(n?.rigId);
    if (!seat || !lid || !rigId || n.rigName === "kernel" || seat.endsWith("@kernel")) continue;
    const dot = lid.indexOf("."), pod = lid.slice(0, dot);
    if (dot < 1 || !NAME.test(pod)) continue;
    const key = `${rigId}\n${pod}`;
    if (!pods.has(key)) pods.set(key, { rigId, pod, members: [] });
    /** @type {any} */ (pods.get(key)).members.push({ seat, agent: (!n.nodeKind || n.nodeKind === "agent") && SEAT.test(seat), app: isAppSeat(n) });
  }
  const teams = [], unled = [];
  for (const { rigId, pod, members } of pods.values()) {
    // A Studio app's own agent (its spec's role APP_AGENT_ROLE) is no team's seat: a pod of app seats only is no team at all. The writer
    // is picked from the whole pod, app seats included, because that's the list the digests skill picks from (`rig ps` carries no role).
    // When its pick is an app seat, the pod has no post duty: the skill would register the post for that seat, not for another.
    if (members.every((x) => x.app)) continue;
    const m = members.find((x) => x.seat.startsWith(`${pod}-lead@`)) ?? members[0];
    const firstSeat = !m?.seat.startsWith(`${pod}-lead@`) && members.length > 1;   // chosen by Core's order, not by name
    if (m?.agent && !m.app) teams.push({ rigId, pod, lead: m.seat, ...(firstSeat ? { firstSeat, seats: members.filter((x) => x.agent && !x.app).map((x) => x.seat) } : {}) });
    else unled.push({ rigId, pod, ...(m?.app ? { app: m.seat } : {}) });
  }
  return { teams, unled };
}
/** The role a rig's spec gives a seat that is a Studio app's own agent (Rig Architect's architect, for one): never a team's seat. */
export const APP_AGENT_ROLE = "studio-app";
/** Whether a roster node is a Studio app's own agent: the one test the post, the front page and the stopping of old duties share. */
export const isAppSeat = (/** @type {any} */ n) => n?.role === APP_AGENT_ROLE;
/** @returns {Team[]} */
export const teamsOf = (/** @type {any} */ nodes) => podsOf(nodes).teams;

/** A seat's role from its member name (OpenRig names seats by short role words: dev-build, dev-review, orch-lead; Core's records carry no
 *  role). @param {string} member @returns {"orchestrator" | "planner" | "reviewer" | "builder" | "other"} */
export function roleOf(member) {
  const m = String(member ?? "").toLowerCase();
  if (/^(orch|orchestrator|coordinator)$/.test(m)) return "orchestrator";
  if (/^(plan|planner|planning)$/.test(m)) return "planner";
  if (/^(review|reviewer|r1|r2)$/.test(m)) return "reviewer";
  // A qa seat runs whole test passes, browsers and lanes, so it waits at menus as a builder does: it counts as one.
  if (/^(build|builder|dev|impl|implementer|code|coder|engineer|qa)$/.test(m)) return "builder";
  return "other";
}
/**
 * The location's front-page writer: never a builder by default, and no question to the person.
 * In order: the Studio config's lead when it leads a team here; the first team (oldest rig, then pod) with its own <pod>-lead seat; the
 * first team's orchestrator, planner or reviewer, in that order; the kernel's operator (always there, doing no project work); and only
 * then the first team's first seat. Every piece is signed ("Made by …"), so the choice shows. null when there's no team.
 * @param {any[]} nodes Core's roster nodes @param {string | null} configLead
 */
export function frontWriterOf(nodes, configLead = null) {
  const teams = podsOf(nodes).teams;
  if (!teams.length) return null;
  if (configLead && teams.some((t) => t.lead === configLead)) return configLead;
  const cmp = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);
  const ordered = [...teams].sort((a, b) => cmp(a.rigId, b.rigId) || cmp(a.pod, b.pod));
  const led = ordered.find((t) => t.lead.startsWith(`${t.pod}-lead@`));
  if (led) return led.lead;
  const agents = (Array.isArray(nodes) ? nodes : []).filter((n) => n && (!n.nodeKind || n.nodeKind === "agent") && SEAT.test(str(n.canonicalSessionName)) && !isAppSeat(n));
  for (const t of ordered) {
    const members = agents.filter((n) => n.rigId === t.rigId && str(n.logicalId).startsWith(`${t.pod}.`)).map((n) => ({ seat: str(n.canonicalSessionName), role: roleOf(str(n.logicalId).slice(t.pod.length + 1)) }));
    for (const role of ["orchestrator", "planner", "reviewer"]) { const m = members.find((x) => x.role === role); if (m) return m.seat; }
  }
  const operator = agents.find((n) => /^operator(-agent)?@kernel$/.test(str(n.canonicalSessionName)));
  return operator ? str(operator.canonicalSessionName) : ordered[0].lead;
}
/** The location's front-page lead, as described at the top. @param {Team[]} teams */
export function frontLeadOf(teams, configLead = null) {
  if (configLead && teams.some((t) => t.lead === configLead)) return configLead;
  const cmp = (/** @type {string} */ a, /** @type {string} */ b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...teams].sort((a, b) => cmp(a.rigId, b.rigId) || cmp(a.pod, b.pod) || cmp(a.lead, b.lead))[0]?.lead ?? null;
}

/** The environment a process runs under for a non-seat name: this process's own, without any seat's node or occupant identity, as `name`. */
export function envAs(name, env = process.env) {
  const out = { ...env };
  for (const k of ["OPENRIG_NODE_ID", "RIGGED_NODE_ID", "RIGGED_SESSION_NAME", "OPENRIG_OCCUPANT_GENERATION"]) delete out[k];
  out.OPENRIG_SESSION_NAME = name;
  if (env.OPENRIG_RIG_BIN && !env.RIG_BIN) out.RIG_BIN = env.OPENRIG_RIG_BIN;   // the skill runs the same rig as this host
  return out;
}

/** When a reminder next comes due (ms), as the watchdog measures it: its last evaluation (else its registration) plus its interval; null
 *  when it has no usable schedule. */
export function dueOf(/** @type {any} */ j) {
  const base = Date.parse(j?.lastEvaluationAt || j?.registeredAt || ""), every = Number(j?.intervalSeconds);
  return Number.isFinite(base) && every >= 1 ? base + every * 1000 : null;
}
const POST_DUE = /digests\.mjs draft post --pod [A-Za-z0-9]/;

/** z when it's an IANA zone name this machine knows, else null. */
function validZone(/** @type {unknown} */ z) {
  if (typeof z !== "string" || !z || z.length > 64) return null;
  try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return z; } catch { return null; }
}
// Keeping Press duties on their times. The digests skill re-times a post or journal reminder when its lead drafts, measured from the
// job's last evaluation. When the lead drafts right after the reminder fires, before the watchdog has recorded that firing, the skill
// reads the evaluation before it and sets about two days, so the next one lands a day late. A lead that writes from its own job never
// drafts from the reminder, so its journal keeps its first-fire interval. So each check puts every Press duty on its next time in the
// owner's zone, whoever wrote and however, and across a clock change.
/** Each settled kind's time in the owner's zone, as the digests skill sets them (POST_AT, JOURNAL_AT, FRONT_AT): [hour, minute]. */
export const PRESS_SLOTS = Object.freeze({ post: [5, 0], journal: [6, 0], "front-page": [7, 0] });
const messageOf = (/** @type {string} */ spec) => {
  const m = /^message: (.*)$/m.exec(spec);
  if (m) { try { const v = JSON.parse(m[1]); if (typeof v === "string") return v; } catch { /* not JSON: the spec as written */ } }
  return spec;
};
const shellWord = (/** @type {string} */ p) => (/^[\w@%+=:,./-]+$/.test(p) ? p : `'${p.replace(/'/g, "'\\''")}'`);
/** Whether a reminder is this Studio's own by the skill's own reminder text: its --config word, as the skill writes it into the message (a JSON
 *  string in the spec), followed by what the skill's templates write after it (", write", ", then", " gives" or the last "."). With no
 *  configFile (one Studio), every reminder is this host's. retire, the journals, the app-seat stops and retimes share it. */
export function configMine(/** @type {unknown} */ spec, /** @type {string | null | undefined} */ configFile) {
  if (!configFile) return true;
  const msg = messageOf(String(spec ?? "")), words = [shellWord(configFile), `'${configFile}'`];
  // The arguments start after the command's "digests.mjs draft ": the skill's own path before it is written unquoted, so it is never read.
  // Each search resumes after the shell word just named, so a "--config " written inside another Studio's quoted path is never read.
  for (let i = msg.indexOf("--config ", Math.max(0, msg.indexOf("digests.mjs draft "))), rest = ""; i >= 0; i = msg.indexOf("--config ", i + 9 + (/^(?:'[^']*'|\\.|[^\s'\\])*/.exec(rest)?.[0].length ?? 0))) {
    rest = msg.slice(i + 9);
    if (words.some((w) => rest.startsWith(w) && /^(?:$|\.$|, (?:write|then) | gives )/.test(rest.slice(w.length)))) return true;
  }
  return false;
}
/** Whether a reminder's spec runs with this Studio's --config (configFile), as a whole argument (bare or single-quoted, then a space, a
 *  quote or the end), never a longer path that starts the same; with no configFile (one Studio), every spec is this host's. */
export function configHere(/** @type {unknown} */ spec, /** @type {string | null | undefined} */ configFile) {
  if (!configFile) return true;
  const e = String(configFile).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`--config (?:'${e}'|${e})(?=[\\s'"]|$)`).test(String(spec ?? ""));
}
const SLOT_KIND = /digests\.mjs draft (post|journal|front-page)(?![\w.-])/;
/** Wall-clock parts of instant `t` in zone `tz`. */
function wallOf(/** @type {string} */ tz, /** @type {number} */ t) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { y: Number(p.year), m: Number(p.month), d: Number(p.day), h: Number(p.hour), mi: Number(p.minute), s: Number(p.second) };
}
/** The instant of local hh:mm on local calendar day y-m-d in zone tz (two passes, so a clock change that day is honoured). */
export function localInstant(/** @type {string} */ tz, /** @type {number} */ y, /** @type {number} */ m, /** @type {number} */ d, /** @type {number} */ hh, /** @type {number} */ mm) {
  const target = Date.UTC(y, m - 1, d, hh, mm);
  const offset = (/** @type {number} */ u) => { const w = wallOf(tz, u); return Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s) - u; };
  let t = target - offset(target);
  t = target - offset(t);
  return t;
}
/** The next hh:mm in zone tz strictly after `after` (ms), by local calendar day, so a 23- or 25-hour day is never skipped or doubled. */
export function nextSlot(/** @type {string} */ tz, /** @type {number} */ after, /** @type {number} */ hh, /** @type {number} */ mm) {
  const w = wallOf(tz, after);
  for (let k = 0; k < 3; k++) {
    const day = new Date(Date.UTC(w.y, w.m - 1, w.d + k));
    const t = localInstant(tz, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), hh, mm);
    if (t > after) return t;
  }
  return null;
}
/**
 * Which of Studio's own Press duties to re-time now, and to what: [{ jobId, kind, from, to, at }] (to: the interval in seconds that lands it
 * on its next time, measured as rig watchdog update measures, from its last evaluation, else its registration). A duty already due or
 * firing is left alone: its firing isn't recorded yet, and measuring from the evaluation before it is what put jobs two days out. Every
 * active Press reminder on this location: Studio's own for this host (configFile: this Studio's --config, when one is in the spec), and a
 * seat's (a lead that set up its own journal keeps the same first-fire interval otherwise). A re-time only moves its time; it never stops
 * or takes over a seat's duty. Another Studio's on the same machine is that Studio's to keep. No owner zone: none (a reminder moves
 * only to a saved zone, as the skill's).
 * seats: the canonical session names on this Studio's roster (coreRoster), or null when it wasn't read.
 * @param {any[]} jobs @param {{ tz: string | null, now?: number, configFile?: string | null, seats?: Set<string> | null }} o
 */
export function retimes(jobs, { tz, now = Date.now(), configFile = null, seats = null }) {
  if (!validZone(tz)) return [];
  // The skill's own reminder text (configMine), or a spec written with --config as a plain argument (configHere).
  const here = (/** @type {any} */ j) => configHere(j.specYaml, configFile) || configMine(j.specYaml, configFile);
  const list = Array.isArray(jobs) ? jobs : [];
  const out = [];
  for (const j of list) {
    if (!j || j.policy !== "periodic-reminder" || j.state !== "active") continue;
    // Studio's own (this host's only), or a seat's; never another registrar's.
    // A seat's only when it targets a seat of this Studio's own roster (seats) AND its spec is this Studio's (here: its --config, when this
    // Studio has one). A shared roster isn't ownership: two Studios on one Core with different configs and owner zones would otherwise move
    // a seat's reminder back and forth between their zones. No roster read: Studio's own only.
    const studio = j.registeredBySession === REGISTRAR;
    if (studio ? !(ours(j) && here(j)) : !(/^[^\s@]+@[^\s@]+$/.test(String(j.registeredBySession ?? "")) && !!seats && seats.has(String(j.targetSession ?? "")) && here(j))) continue;
    const kind = /** @type {keyof typeof PRESS_SLOTS | undefined} */ (SLOT_KIND.exec(String(j.specYaml ?? ""))?.[1]);
    if (!kind) continue;
    const base = Date.parse(j.lastEvaluationAt || j.registeredAt || ""), due = dueOf(j);
    if (!Number.isFinite(base) || due === null || due <= now) continue;
    const [hh, mm] = PRESS_SLOTS[kind];
    // A front page keeps 07:00 in the zone its own reminder names (--tz), the zone its run reads its day in; a zone change goes through setup.
    const named = kind === "front-page" ? /digests\.mjs draft front-page --tz ([A-Za-z0-9_+\-\/]+)/.exec(String(j.specYaml ?? ""))?.[1] : undefined;
    const zone = named && validZone(named) ? named : /** @type {string} */ (tz);
    const want = nextSlot(zone, now, hh, mm);
    // The slot just passed, by local calendar day: today's when it's already gone, else yesterday's.
    const w = wallOf(zone, now);
    let last = localInstant(zone, w.y, w.m, w.d, hh, mm);
    if (last > now) { const y = new Date(Date.UTC(w.y, w.m - 1, w.d - 1)); last = localInstant(zone, y.getUTCFullYear(), y.getUTCMonth() + 1, y.getUTCDate(), hh, mm); }
    // Not yet fired for that slot (its last evaluation is before it) and due before the next one: that slot's firing, a little late.
    // It's left to fire today; moving it to the next slot would skip the day.
    if (want !== null && base < last - 60_000 && due < want) continue;
    if (want === null || Math.abs(due - want) < 60_000) continue;
    const to = Math.round((want - base) / 1000);
    if (to < 60) continue;
    out.push({ jobId: j.jobId, kind, from: Number(j.intervalSeconds), to, at: new Date(want).toISOString() });
  }
  return out;
}
/** The next team post and the next front page among active Press duties, each the soonest still ahead of `now`: { post: { lead, at } |
 *  null, front: { at, lead? } | null } (at: ISO). A duty already due (firing, or about to be re-timed) says nothing. @param {any[]} jobs */
export function nextDue(jobs, now = Date.now()) {
  const ahead = (/** @type {any[]} */ js) => js.map((j) => ({ j, t: dueOf(j) })).filter((x) => x.t !== null && x.t > now).sort((a, b) => a.t - b.t)[0] ?? null;
  const post = ahead(jobs.filter((j) => typeof j.specYaml === "string" && POST_DUE.test(j.specYaml) && str(j.targetSession) && SEAT.test(j.targetSession)));
  const front = ahead(jobs.filter((j) => typeof j.specYaml === "string" && FRONT_SPEC.test(j.specYaml)));
  // The first front page worth naming is the first one after the first post: one due before it would find
  // nothing to tell. The front page repeats daily, so it's the first of its days after the post.
  let frontT = front ? front.t : null;
  if (frontT !== null && post) while (frontT <= post.t) frontT += 86_400_000;
  return { post: post ? { lead: post.j.targetSession, at: new Date(post.t).toISOString() } : null, front: frontT !== null && front ? { at: new Date(frontT).toISOString(), ...(str(front.j.targetSession) ? { lead: front.j.targetSession } : {}) } : null };
}
/** Whether a Press duty's history is worth reading (missed()): it acted in the last day, or it's past due. Never a delivery bound.
 *  @param {any} j @param {number} now @returns {true | null} */
export function owedSince(j, now = Date.now()) {
  // Whether a duty's history is worth reading: it acted in the last day (an evaluation, a fire, or Core's actionable stamp), or it's past
  // its due time with no newer evaluation. None of those stamps says it DELIVERED: Core stamps lastActionableAt on the first try whether
  // or not that try delivers, and lastFireAt on a refused try too, so the history alone decides (missedOf).
  // A short grace keeps a duty that's just come due, and is about to fire, from reading as owed. Returns true, or null when not worth reading.
  const recent = [j?.lastEvaluationAt, j?.lastFireAt, j?.lastActionableAt].some((s) => { const t = Date.parse(s || ""); return Number.isFinite(t) && now - t < 86_400_000; });
  const due = dueOf(j);
  return recent || (due !== null && due <= now - OWED_GRACE_MS) ? true : null;
}
/** How long after its due time a duty that hasn't fired reads as owed. */
export const OWED_GRACE_MS = 2 * 60_000;
/**
 * The Press pieces whose latest occurrence didn't reach their writer, from Core's own watchdog record (`rig watchdog status`: each
 * evaluation's outcome and its delivery reason). A person reads one line about each on Home, so a missed front page is never silent.
 * Returns [{ piece: "front" | "post", seat, at (when that occurrence was first tried), ended (its retries are over), why }], front first;
 * why is "prompt" (the writer was at a prompt in its terminal), "down" (its session wasn't there) or "unknown". A duty whose history
 * can't be read says nothing: Studio never claims a miss it can't see. @param {any[]} jobs @param {Map<string, any[]>} histories
 */
export function missedOf(jobs, histories, now = Date.now()) {
  const out = [];
  for (const j of jobs ?? []) {
    if (owedSince(j, now) === null || typeof j.specYaml !== "string") continue;
    const piece = FRONT_SPEC.test(j.specYaml) ? "front" : POST_DUE.test(j.specYaml) ? "post" : null;
    const h = (histories.get(String(j.jobId)) ?? []).filter((e) => e && Number.isFinite(Date.parse(e.evaluatedAt))).sort((a, b) => Date.parse(b.evaluatedAt) - Date.parse(a.evaluatedAt));
    const failed = (/** @type {any} */ e) => (e.outcome === "refused" || e.outcome === "failed") && e.deliveryStatus === "failed";
    if (!piece || !h.length || !failed(h[0])) continue;
    // The last delivery, from the history itself (never a job stamp): its newest delivered try. Nothing delivered in it: no bound.
    const delivered = Math.max(0, ...h.filter((e) => e.deliveryStatus === "delivered").map((e) => Date.parse(e.evaluatedAt)));
    const notesOf = (/** @type {any} */ e) => {
      let n = e?.evaluationNotes;
      if (typeof n === "string") { try { n = JSON.parse(n); } catch { n = {}; } }
      return n && typeof n === "object" ? n : {};
    };
    const over = (/** @type {any} */ n) => !n.retryAt || /retry budget exhausted|occurrence ends/i.test(String(n.nextAction ?? ""));
    // This occurrence's tries: back from the newest while they failed, after the last delivery, within a few hours, and never into an
    // earlier occurrence (its last try says it ended). A day's miss never borrows the day before's first try.
    let first = h[0];
    for (const e of h.slice(1)) {
      if (!failed(e) || Date.parse(e.evaluatedAt) <= delivered || Date.parse(h[0].evaluatedAt) - Date.parse(e.evaluatedAt) > 26 * 3_600_000 || over(notesOf(e))) break;
      first = e;
    }
    const notes = notesOf(h[0]);
    const reason = String(notes.deliveryReason ?? "");
    const why = /interactive prompt/i.test(reason) ? "prompt" : /not found|not running|no (live )?session|exited|isn't running/i.test(reason) ? "down" : "unknown";
    const ended = over(notes);
    // When the occurrence was due names its day ("this morning's"): an owed one's due time from the schedule, else its first try.
    const due = dueOf(j), current = due !== null && due <= now && !ended;
    out.push({ piece, seat: String(j.targetSession ?? ""), at: current ? new Date(due).toISOString() : first.evaluatedAt, ended, why });
  }
  return out.sort((a, b) => (a.piece === b.piece ? 0 : a.piece === "front" ? -1 : 1));
}
/** How long a watchdog read answers firstDue() (a duty someone stopped or re-timed shows within this), and the least time between two
 *  reads when a duty it holds has come due. */
export const DUE_FRESH_MS = 5 * 60_000, DUE_REREAD_MS = 60_000;

const parse = (/** @type {Ran} */ r) => { if (r.code !== 0) return null; try { return JSON.parse(r.out); } catch { return null; } };
const jobOf = (/** @type {any} */ d) => (d && typeof d === "object" ? (d.job && typeof d.job === "object" ? d.job : d) : null);
/** A job registered by a seat (it has an occupant generation, or its registrar is a seat address): a handover stops it. */
const seatOwned = (/** @type {any} */ j) => j.registeredByGeneration != null || (typeof j.registeredBySession === "string" && j.registeredBySession.includes("@"));
const ours = (/** @type {any} */ j) => j.registeredBySession === REGISTRAR && j.registeredByGeneration == null && j.state === "active";

/**
 * The host's Press duties. readRoster() gives Core's nodes (null when unread); rig(args, {env}) runs the rig CLI; skill(file, args, {env})
 * runs the digests skill. @param {{ readRoster: () => Promise<any[] | null>, rig?: Run, skill?: (file: string, args: string[], o: { env: NodeJS.ProcessEnv }) => Promise<Ran>,
 *   cfg: any, studioDir?: string | null, configFile?: string | null, env?: NodeJS.ProcessEnv, log?: (line: string) => void, now?: () => number,
 *   everyMs?: number, readFile?: (f: string) => string, findSkill?: () => string | null, tmpdir?: () => string,
 *   readStreams?: () => { ok: boolean, data?: any } }} o
 */
export function pressDuties({ readRoster, rig = rigCli(), skill = skillCli(), cfg, studioDir = null, configFile = null, env = process.env,
  log = (line) => console.error(line), now = Date.now, everyMs = CHECK_EVERY_MS, readFile = (f) => fs.readFileSync(f, "utf8"),
  findSkill: skillPath = () => findSkill(env), tmpdir = () => os.tmpdir(), readStreams = () => storeFor(cfg).read("workstreams") }) {
  /** Keys ensured this run: post:<rigId>\n<pod>\n<lead>, and "front". */
  /** What's settled this run: post:<rigId>\n<pod> → the lead it was settled for (a different lead re-checks the team), "front" → true. */
  /** @type {Map<string, string | boolean>} */
  const done = new Map();
  /** @type {Map<string, { state: string, why?: string, jobIds?: any[], at: string }>} */
  const last = new Map();
  /** @type {Map<string, string>} */
  const said = new Map();
  /** The workstreams with a lead, as last settled (their ids): a change since (one retired, a lead taken off) re-checks their journal duties. */
  let ledSeen = /** @type {string | null} */ (null);
  /** The app seats whose Studio duties were all stopped (their sorted list, as JSON), so a round with the same ones reads nothing more. */
  let appSeen = /** @type {string | null} */ ("[]");   // no app seats: nothing of theirs to stop, and nothing read for it
  /** The stopped duties a person turned back on from Home (turnOn), by job id: those stops no longer keep a duty off. A stop made after
   *  that is a new job's and is kept as usual. */
  /** @type {Set<string>} */
  const back = new Set();
  const note = (/** @type {string} */ key, /** @type {string} */ state, /** @type {string} */ line, extra = {}) => {
    last.set(key, { state, ...extra, at: new Date(now()).toISOString() });
    if (said.get(key) !== state + line) { said.set(key, state + line); if (line) log(`studio-ui: Press duties: ${line}`); }
  };

  /** The location's active Press duties, each with its spec and registrar; null when the watchdog can't be read. */
  async function duties() {
    const d = parse(await rig(["watchdog", "list", "--json", "--full"]));
    const jobs = Array.isArray(d) ? d : Array.isArray(d?.jobs) ? d.jobs : Array.isArray(d?.items) ? d.items : null;
    if (!jobs) return null;
    const out = [];
    for (const j of jobs) {
      if (!j || j.policy !== "periodic-reminder" || j.state !== "active") continue;
      if (typeof j.specYaml === "string" && !PRESS_SPEC.test(j.specYaml)) continue;
      let full = j;
      if (typeof j.specYaml !== "string" || !("registeredBySession" in j)) {   // a Core whose full list leaves these out: read the job itself
        full = jobOf(parse(await rig(["watchdog", "show", String(j.jobId), "--json"])));
        if (!full || typeof full.specYaml !== "string") return null;   // a reminder that can't be read: whether it's a duty isn't known
      }
      if (PRESS_SPEC.test(full.specYaml)) out.push({ ...j, ...full });
    }
    seen = { at: now(), jobs: out };
    return out;
  }
  /** The last watchdog read of the Press duties (any registrar's: a seat's, Studio's, another's). */
  /** @type {{ at: number, jobs: any[] } | null} */
  let seen = null;
  /** @type {Promise<any> | null} */
  let reading = null;
  /** When the location's next team post and front page come due (nextDue), from the last watchdog read: read again when that read is
   *  older than DUE_FRESH_MS, or a duty in it has come due (at most once a DUE_REREAD_MS). null when the watchdog was never read. Works with
   *  pressDuties: false too (the duties are then someone else's). Never throws. */
  async function firstDue() {
    const t = now(), past = () => /** @type {any} */ (seen).jobs.some((/** @type {any} */ j) => { const d = dueOf(j); return d !== null && d <= t; });
    const refresh = () => (reading ??= duties().catch(() => null).finally(() => { reading = null; }));
    // A page waits only for the very first read. After that it answers from the last read, and an old one is read
    // again in the background, so an empty Press never waits on a busy box's watchdog list.
    if (!seen) await refresh();
    else if (t - seen.at >= DUE_FRESH_MS || (t - seen.at >= DUE_REREAD_MS && past())) void refresh();
    return seen ? nextDue(seen.jobs, now()) : null;
  }
  /** The last histories read for the duties worth reading (owedSince), and when; one read in flight at a time. */
  /** @type {{ at: number, got: Map<string, any[]> } | null} */
  let histories = null;
  /** @type {Promise<void> | null} */
  let historiesReading = null;
  /** Each worth-reading duty's `rig watchdog status`, read side by side; a duty whose status can't be read has no history (no claim). */
  async function readHistories() {
    if (!seen) return;
    const t = now(), got = new Map();
    await Promise.all(seen.jobs.filter((x) => owedSince(x, t) !== null).map(async (j) => {
      const id = String(j.jobId);
      const d = parse(await rig(["watchdog", "status", id, "--json"]));
      if (Array.isArray(d?.recentHistory)) got.set(id, d.recentHistory);
    }));
    histories = { at: t, got };
  }
  /** The Press pieces that didn't reach their writer (missedOf), from the last watchdog reads; null when the watchdog was never read.
   *  As firstDue: a page waits only for the very first read; after that it answers from the kept histories, and ones older than
   *  DUE_REREAD_MS are read again in the background, so Home never waits on a busy box's watchdog. Never throws. */
  async function missed() {
    try {
      await firstDue();
      if (!seen) return null;
      const refresh = () => (historiesReading ??= readHistories().catch(() => {}).finally(() => { historiesReading = null; }));
      if (!histories) await refresh();
      else if (now() - histories.at >= DUE_REREAD_MS) void refresh();
      if (!histories) return null;
      const t = now(), lines = missedOf(seen.jobs, histories.got, t);
      // Needs you leaves out Core's missed-reminder notice exactly for the duties whose miss Home's line is saying now (never one Home
      // isn't showing: that miss would read nowhere). Rebuilt from each read.
      PRESS_DUTY_JOBS.clear();
      for (const j of seen.jobs) if (j?.jobId != null && missedOf([j], histories.got, t).length) PRESS_DUTY_JOBS.add(String(j.jobId));
      return lines;
    } catch { return null; }
  }
  const postsOf = (/** @type {any[]} */ jobs, /** @type {Team} */ t) => {
    const re = new RegExp(`digests\\.mjs draft post --pod ${esc(t.pod)}(?![\\w.-])`);   // never a pre-Press "draft team" one: the skill's setup retires those
    return jobs.filter((j) => j.targetSession === t.lead && re.test(j.specYaml));
  };
  /** The location's stopped Press duties (Core keeps them, with why each stopped), read once per check and only when a duty would be
   *  registered; null when unreadable. */
  /** @type {any[] | null | undefined} */
  let stoppedCache;
  async function stopped() {
    if (stoppedCache !== undefined) return stoppedCache;
    const d = parse(await rig(["watchdog", "list", "--all", "--json", "--full"]));
    const jobs = Array.isArray(d) ? d : Array.isArray(d?.jobs) ? d.jobs : Array.isArray(d?.items) ? d.items : null;
    return (stoppedCache = jobs ? jobs.filter((j) => j && j.policy === "periodic-reminder" && j.state !== "active" && typeof j.specYaml === "string" && PRESS_SPEC.test(j.specYaml)) : null);
  }
  /** A person stopped this duty: the newest stopped one that matches was stopped with no reason (Core records "operator_stopped"). Studio's
   *  own stops and the skill's always give one, so only a person's plain `rig watchdog stop` reads as opting out. */
  const optedOut = (/** @type {any[]} */ gone, /** @type {(j: any) => boolean} */ match) => {
    const newest = gone.filter(match).sort((a, b) => (Date.parse(b.registeredAt) || 0) - (Date.parse(a.registeredAt) || 0))[0];
    return newest?.terminalReason === "operator_stopped" ? newest : null;
  };
  const notBack = (/** @type {any} */ out) => (out && !back.has(String(out.jobId)) ? out : null);
  const postMatch = (/** @type {Team} */ t) => {
    const re = new RegExp(`digests\\.mjs draft post --pod ${esc(t.pod)}(?![\\w.-])`), rigTail = `@${t.lead.split("@")[1]}`;
    return (/** @type {any} */ j) => re.test(j.specYaml) && typeof j.targetSession === "string" && j.targetSession.endsWith(rigTail);
  };
  // A pod with no <pod>-lead seat: the post duty Studio adopts as the pod's writer. Only one aimed at an agent seat still in the pod (a
  // duty left for a seat that's gone, e.g. a former named lead, is never adopted, and is retired as a former lead's when it's Studio's); a
  // person's or another registrar's own first, else the newest.
  const adoptOf = (/** @type {any[]} */ jobs, /** @type {Team} */ t) => jobs.filter((j) => postMatch(t)(j) && (t.seats ?? []).includes(j.targetSession))
    .sort((a, b) => Number(ours(a)) - Number(ours(b)) || (Date.parse(b.registeredAt) || 0) - (Date.parse(a.registeredAt) || 0))[0] ?? null;
  const frontsOf = (/** @type {any[]} */ jobs) => jobs.filter((j) => FRONT_SPEC.test(j.specYaml));
  /** This host's own post duties for the team's pod (same rig) aimed at a seat that's no longer its lead: a lead change would otherwise
   *  leave two daily posts. Only Studio's own duties; a seat's or another registrar's are never touched. */
  const formerOf = (/** @type {any[]} */ jobs, /** @type {Team} */ t) => {
    const re = new RegExp(`digests\\.mjs draft post --pod ${esc(t.pod)}(?![\\w.-])`), rigTail = `@${t.lead.split("@")[1]}`;
    return jobs.filter((j) => ours(j) && re.test(j.specYaml) && typeof j.targetSession === "string" && j.targetSession !== t.lead && j.targetSession.endsWith(rigTail));
  };
  /** Once the team's lead has its duty, stop Studio's duties for the former lead. ok is false when one couldn't be stopped (the team is
   *  then checked again next time). @returns {Promise<{ ok: boolean, words: string }>} */
  async function retireFormer(/** @type {any[]} */ jobs, /** @type {Team} */ t) {
    const old = formerOf(jobs, t), left = [];
    for (const j of old) {
      const r = await rig(["watchdog", "stop", String(j.jobId), "--reason", `the ${t.pod} team's lead is now ${t.lead}`], { env: envAs(REGISTRAR, env) });
      if (r.code !== 0) left.push(j.jobId);
    }
    return { ok: !left.length,
      words: left.length ? `; the former lead's duty ${left.join(", ")} couldn't be stopped, trying at the next check` : old.length ? "; the former lead's duty was stopped" : "" };
  }

  /** Moves one seat-owned duty to REGISTRAR: null when moved, else why not (the original is kept). */
  async function move(old, jobs) {
    const spec = old.specYaml, target = old.targetSession;
    let replacement = jobs.find((j) => ours(j) && j.specYaml === spec && j.targetSession === target);   // a move interrupted after registering
    if (!replacement) {
      let seconds;
      try {
        const cadence = Math.trunc(Number(old.intervalSeconds));
        if (!str(target) || !(cadence >= 1)) throw new Error("no schedule");
        if (SETTLED_SPEC.test(spec)) {
          const basis = Date.parse(old.lastEvaluationAt || old.registeredAt);
          if (!Number.isFinite(basis)) throw new Error("no basis");
          seconds = Math.max(60, Math.ceil((basis + (Number(old.scanIntervalSeconds) || cadence) * 1000 - now()) / 1000));
        } else seconds = cadence;
      } catch { return `duty ${old.jobId} has no usable schedule; it was kept as it is`; }
      const dir = fs.mkdtempSync(path.join(tmpdir(), "openrig-duty-")), file = path.join(dir, "reminder.yaml");
      let got;
      try {
        fs.writeFileSync(file, spec);
        got = parse(await rig(["watchdog", "register", "--spec", file, "--policy", "periodic-reminder", "--target-session", target,
          "--interval-seconds", String(seconds), "--registered-by", REGISTRAR, "--json"], { env: envAs(REGISTRAR, env) }));
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
      const id = got?.jobId ?? got?.job?.jobId;
      if (!id) return `duty ${old.jobId}: its replacement couldn't be registered; the original was kept`;
      replacement = jobOf(parse(await rig(["watchdog", "show", String(id), "--json"])));
      if (!replacement || !ours(replacement)) {
        await rig(["watchdog", "stop", String(id), "--reason", "studio ownership could not be verified"], { env: envAs(REGISTRAR, env) });
        return `duty ${old.jobId}: its replacement ${id} wasn't verified as Studio's; the original was kept`;
      }
    }
    const stopped = await rig(["watchdog", "stop", String(old.jobId), "--reason", `moved standing Press duty to ${REGISTRAR}; survives lead handover`], { env: envAs(REGISTRAR, env) });
    if (stopped.code !== 0) {
      await rig(["watchdog", "stop", String(replacement.jobId), "--reason", "studio ownership move could not stop the original"], { env: envAs(REGISTRAR, env) });
      return `duty ${old.jobId} couldn't be stopped during its move; the original was kept`;
    }
    return null;
  }
  /** Move each seat-owned duty in `mine`; the first failure stops the rest. @returns {Promise<string | null>} */
  async function moveAll(mine, jobs) {
    for (const old of mine.filter((j) => seatOwned(j) && !ours(j))) {
      const why = await move(old, jobs); if (why) return why;
    }
    return null;
  }

  // Off when the config says so, and when Home shows a paired machine's Press (press.mjs pressDir from): that Press is written on its own
  // machine, by its own duties there; here it's a read-only copy, and nothing here writes into it.
  const dutiesOff = () => cfg.pressDuties === false || !!pressDir(cfg).from;
  // Only this host's own: every Studio on a machine registers as openrig-studio, so a duty another Studio set up (its own registry, its
  // own config) is never this one's to stop or move. Studio's setup writes its --config into each reminder it registers.
  // The skill writes `--config <path as one shell word>` into the reminder's message (a JSON string in its spec), and the word is followed by
  // what each template there writes after it: " gives" (journal), ", write" / ", then", or the sentence's last "." (digests.mjs reminder()), so
  // a "." or "," that follows any other way is part of another Studio's path. The path is compared whole: /srv/studio.json is not /srv/studio.json.other, and a path with an
  // apostrophe, a backslash or spaces is found the way the skill quoted it.
  const mineHere = (/** @type {any} */ x) => configMine(x.specYaml, configFile);
  /** The Press is off: stop openrig-studio's active reminders (one naming no --config is taken as this host's). The checks end once all
   *  are stopped; an unread watchdog or a refused stop is tried again at the next one. */
  async function retire() {
    const jobs = await duties();
    if (!jobs) { note("watchdog", "unread", "the watchdog list couldn't be read, so no reminder was stopped; trying again at the next check"); return; }
    note("watchdog", "read", "");
    const left = [];
    for (const j of jobs.filter((x) => ours(x) && (mineHere(x) || !x.specYaml.includes("--config ")))) {
      const r = await rig(["watchdog", "stop", String(j.jobId), "--reason", "the Press was turned off (press.enabled false)"], { env: envAs(REGISTRAR, env) });
      if (r.code !== 0) left.push(j.jobId); else log(`studio-ui: Press duties: the Press is off, so reminder ${j.jobId} was stopped`);
    }
    seen = null;
    if (left.length) note("off", "kept", `the Press is off, but reminder ${left.join(", ")} couldn't be stopped; trying again at the next check`);
    else { last.delete("off"); said.delete("off"); stop(); }
  }
  /** Put Studio's own Press duties on their times (retimes), every check, before anything else: a duty off its time is fixed within one
   *  check, whatever else this round finds or skips. */
  async function retimeOwn(/** @type {any[] | null} */ nodes) {
    const tz = zoneOf(cfg);
    if (!tz) return;
    const jobs = await duties().catch(() => null);
    if (!jobs) return;
    const seats = Array.isArray(nodes) ? new Set(nodes.map((n) => String(n?.canonicalSessionName ?? "")).filter(Boolean)) : null;
    for (const x of retimes(jobs, { tz, now: now(), configFile, seats })) {
      const key = `retime:${x.jobId}`;
      try {
        const d = parse(await rig(["watchdog", "update", String(x.jobId), "--interval-seconds", String(x.to), "--json"], { env: envAs(REGISTRAR, env) }));
        if (d === null) { note(key, "failed", `the ${x.kind} duty ${x.jobId} couldn't be re-timed; trying at the next check`); continue; }
        seen = null;
        note(key, "retimed", `the ${x.kind} duty ${x.jobId} was put back on its time, ${x.at} (its interval was ${x.from} s, now ${x.to} s)`, { jobIds: [x.jobId] });
      } catch (e) { note(key, "failed", `the ${x.kind} duty ${x.jobId}: ${String(/** @type {any} */ (e)?.name || "error")}; trying at the next check`); }
    }
  }
  async function round() {
    if (cfg.pressDuties === false) return retire();
    if (dutiesOff()) return;
    stoppedCache = undefined;
    const nodes = await readRoster().catch(() => null);
    await retimeOwn(nodes);
    if (!nodes) { note("roster", "unread", "Core's roster couldn't be read; trying again at the next check"); return; }
    note("roster", "read", "");
    const { teams, unled } = podsOf(nodes);
    // A Studio app's own agent is no team's seat. Studio's own post or front-page duty for it, registered before the Press left such seats
    // out, would keep its daily turn, so it is stopped. Only Studio's own for this host; a seat's or a person's reminder for it stays.
    const appSeats = new Set(nodes.filter(isAppSeat).map((n) => str(n.canonicalSessionName)).filter(Boolean));
    const appSig = JSON.stringify([...appSeats].sort());
    for (const u of unled) note(`post:${u.rigId}\n${u.pod}`, "no-lead", u.app
      ? `${u.pod}: the seat that would write its post, ${u.app}, is a Studio app's own agent, so no post duty`
      : `${u.pod}: its first seat isn't an agent and it has no ${u.pod}-lead seat, so no seat writes its post; no post duty`);
    // Only the kernel (or no team with a lead) yet: no post or front page to set up, but a workstream an Advisor leads still gets its journal.
    const front = teams.length ? frontWriterOf(nodes, str(cfg.lead)) : null;
    // The front page is settled for its writer (a later lead, or a new config lead, settles it again), or for good (a person stopped it), or there's none to set up (no team yet).
    const frontSettled = () => !front || done.get("front") === true || done.get("front") === front;
    const keyOf = (/** @type {Team} */ t) => `post:${t.rigId}\n${t.pod}`;
    const wanted = teams.filter((t) => done.get(keyOf(t)) !== t.lead);
    // The workstreams with a lead who is an agent on this location (Core's roster, the kernel included): each wants its journal duty.
    const seats = new Set((Array.isArray(nodes) ? nodes : []).filter((n) => n && (!n.nodeKind || n.nodeKind === "agent")).map((n) => str(n.canonicalSessionName)).filter(Boolean));
    const reg = readStreams();
    const streams = reg?.ok && Array.isArray(reg.data?.streams) ? reg.data.streams.filter((x) => x && typeof x.id === "string" && STREAM.test(x.id)) : [];
    const led = streams.filter((x) => str(x.coordinator) && SEAT.test(x.coordinator) && (seats.has(x.coordinator) || x.coordinator.endsWith("@kernel")));
    for (const x of streams.filter((y) => !led.includes(y))) note(`journal:${x.id}`, "no-lead", `the ${x.id} workstream has no lead who is an agent here, so no journal duty`);
    const journalsWanted = led.filter((x) => done.get(`journal:${x.id}`) !== x.coordinator);
    // The workstreams led by an agent here (`led`, from a roster that was read: round() returned above if it wasn't). Studio's own journal
    // duty for any other workstream (retired, its lead taken off, or a lead who's a person or on another machine) is stopped. Only from a
    // registry that was read: an unread one says nothing about which workstreams are gone.
    const ledIds = reg?.ok ? new Set(led.map((x) => x.id)) : null;
    const ledSig = ledIds ? JSON.stringify(led.map((x) => `${x.id}\n${x.coordinator}`).sort()) : ledSeen;
    if (!wanted.length && frontSettled() && !journalsWanted.length && ledSig === ledSeen && appSig === appSeen) return;
    let jobs = await duties();
    if (!jobs) { note("watchdog", "unread", "the watchdog list couldn't be read, so nothing was registered; trying again at the next check"); return; }
    note("watchdog", "read", "");
    if (appSig !== appSeen) {
      let left = 0, any = false;
      for (const j of jobs.filter((x) => ours(x) && (mineHere(x) || !x.specYaml.includes("--config ")) && appSeats.has(str(x.targetSession)) && APP_SEAT_SPEC.test(x.specYaml))) {
        const why = `${j.targetSession} is a Studio app's own agent, which the Press leaves out`;
        const r = await rig(["watchdog", "stop", String(j.jobId), "--reason", why], { env: envAs(REGISTRAR, env) });
        if (r.code !== 0) { left++; continue; }
        any = true;
        // What was settled for that seat isn't any more: if it stops being an app's seat, its team's post and front page are set up again.
        for (const [k, v] of done) if (v === j.targetSession && (k === "front" || k.startsWith("post:"))) done.delete(k);
        log(`studio-ui: Press duties: reminder ${j.jobId} for ${j.targetSession} was stopped: ${why}`);
      }
      if (!left) appSeen = appSig;
      if (any) { jobs = await duties(); if (!jobs) { note("watchdog", "unread", "the watchdog list couldn't be read again; trying at the next check"); return; } }
    }
    let file = null, src = "";
    const skillReady = () => {
      if (file) return true;
      file = skillPath();
      try { src = file ? readFile(file) : ""; } catch { src = ""; }
      if (!file || !src.includes('flags["registered-by"]')) { file = null; return false; }
      return true;
    };
    const runSetup = async (/** @type {string[]} */ args, /** @type {string} */ lead) => {
      const r = await skill(/** @type {string} */ (file), ["setup", ...args, ...(studioDir ? ["--studio", studioDir] : []), ...(configFile ? ["--config", configFile] : []),
        "--registered-by", REGISTRAR, "--register"], { env: envAs(lead, env) }).catch(() => ({ code: -1, out: "", err: "" }));
      jobs = await duties();
      return r.code;
    };
    for (const t0 of wanted) {
      // A pod with no <pod>-lead seat: its post's writer is the seat the digests skill itself names and settles (its leadOf, its own read of
      // the pod), so Studio adopts that from the pod's post duty instead of insisting on its own pick by Core's order (which nothing
      // promises matches): a post that never settled would keep firing every few hours. The team is then done under Studio's own pick.
      const adopted = t0.firstSeat && jobs ? adoptOf(jobs, t0) : null;
      const t = adopted && typeof adopted.targetSession === "string" ? { ...t0, lead: adopted.targetSession } : t0;
      const key = keyOf(t0), lead = { lead: t.lead };
      try {
        if (!jobs) { note(key, "unread", `${t.pod}: the watchdog list couldn't be read again; trying at the next check`); continue; }
        const why = await moveAll(postsOf(jobs, t), jobs);
        if (why) { note(key, "kept", `${t.pod}: ${why}`); continue; }
        jobs = await duties();
        if (!jobs) { note(key, "unread", `${t.pod}: the watchdog list couldn't be read after a move; trying at the next check`); continue; }
        const have = postsOf(jobs, t);
        if (have.length) {
          const r = await retireFormer(jobs, t);
          if (r.ok) done.set(key, t0.lead);
          note(key, "present", `${t.pod}: its daily post duty is in place${r.words}`, { ...lead, jobIds: have.map((j) => j.jobId) }); continue;
        }
        const gone = await stopped();
        if (!gone) { note(key, "unread", `${t.pod}: the watchdog's stopped duties couldn't be read, so nothing was registered; trying at the next check`); continue; }
        const out = notBack(optedOut(gone, postMatch(t)));
        if (out) { done.set(key, t0.lead); note(key, "opted-out", `${t.pod}: someone stopped its daily post (${out.jobId}), so Studio leaves it off; Home's Turn it on, or its lead's own digests setup --register, turns it back on`, { ...lead, jobIds: [out.jobId] }); continue; }
        if (!skillReady()) { note(key, "no-skill", `${t.pod}: no digests skill that can register Studio-owned duties was found; trying at the next check`); continue; }
        // A pod with no lead seat: the skill's own setup names the writer (no --lead: its leadOf, the seat whose post it settles), so the
        // post can't fire unsettled; Studio adopts that seat below. Every starter team (dev-build, dev-review) is one (no evening post).
        const code = await runSetup(t.firstSeat ? ["--pod", t.pod] : ["--pod", t.pod, "--lead", t.lead], t.lead);
        const reg = t.firstSeat && jobs ? adoptOf(jobs, t0) : null;
        const tw = reg && typeof reg.targetSession === "string" ? { ...t, lead: reg.targetSession } : t;
        const now_ = jobs ? postsOf(jobs, tw) : [];
        if (code !== 0 || !now_.length) { note(key, "failed", `${t.pod}: the digests skill's setup exited ${code} and no post duty was found after it; trying at the next check`); continue; }
        const r = await retireFormer(/** @type {any[]} */ (jobs), tw);
        if (r.ok) done.set(key, t0.lead);
        note(key, "registered", `${t.pod}: its daily post duty was registered for ${tw.lead}${r.words}`, { lead: tw.lead, jobIds: now_.map((j) => j.jobId) });
      } catch (e) { note(key, "failed", `${t.pod}: ${String(/** @type {any} */ (e)?.name || "error")}; trying at the next check`); }
    }
    if (!frontSettled() && front) await ensureFront();
    await ensureJournals();
    return;

    async function ensureFront() {
    try {
      if (!jobs) { note("front", "unread", "the front page: the watchdog list couldn't be read; trying at the next check"); return; }
      const why = await moveAll(frontsOf(jobs), jobs);
      if (why) { note("front", "kept", `the front page: ${why}`); return; }
      jobs = await duties();
      if (!jobs) { note("front", "unread", "the front page: the watchdog list couldn't be read after a move; trying at the next check"); return; }
      // Studio's own front page aimed at a seat that's no longer the writer (a team got its lead, the config names one, or the rule
      // changed) moves to the writer: stopped with its reason, then registered again below. Never anyone else's duty: a person's or another
      // registrar's front page stays as it is, whoever it names.
      const have = frontsOf(jobs), stale = have.filter((j) => ours(j) && j.targetSession !== front);
      if (have.length && stale.length < have.length) { done.set("front", front); note("front", "present", "the location's front-page duty is in place", { jobIds: have.map((j) => j.jobId) }); return; }
      if (stale.length) {
        const left = [];
        for (const j of stale) { const r = await rig(["watchdog", "stop", String(j.jobId), "--reason", `the front page's writer is now ${front}`], { env: envAs(REGISTRAR, env) }); if (r.code !== 0) left.push(j.jobId); }
        if (left.length) { note("front", "kept", `the front page: the former writer's duty ${left.join(", ")} couldn't be stopped; trying at the next check`); return; }
        jobs = await duties();
        if (!jobs) { note("front", "unread", "the front page: the watchdog list couldn't be read after moving it; trying at the next check"); return; }
      }
      const gone = await stopped();
      if (!gone) { note("front", "unread", "the front page: the watchdog's stopped duties couldn't be read, so nothing was registered; trying at the next check"); return; }
      const out = notBack(optedOut(gone, (j) => FRONT_SPEC.test(j.specYaml)));
      if (out) { done.set("front", true); note("front", "opted-out", `the front page: someone stopped it (${out.jobId}), so Studio leaves it off; Home's Turn it on, or a lead's own digests setup --front-page --register, turns it back on`, { jobIds: [out.jobId] }); return; }
      if (!skillReady() || !src.includes("ensureFrontPage")) { note("front", "no-skill", "the front page: no digests skill that keeps one front page was found; trying at the next check"); return; }
      const code = await runSetup(["--front-page", "--lead", front], front);
      const now_ = jobs ? frontsOf(jobs) : [];
      if (code !== 0 || !now_.length) { note("front", "failed", `the front page: the digests skill's setup exited ${code} and no front-page duty was found after it; trying at the next check`); return; }
      done.set("front", front); note("front", "registered", `the location's front-page duty was registered for ${front}${stale.length ? `, moved from ${stale.map((j) => j.targetSession).join(", ")}` : ""}`, { jobIds: now_.map((j) => j.jobId) });
    } catch (e) { note("front", "failed", `the front page: ${String(/** @type {any} */ (e)?.name || "error")}; trying at the next check`); }
    }

    // Each led workstream's journal duty; Studio's own duty for a former lead, or for a workstream with no lead (retired, or its lead taken
    // off), is stopped. Which duties those are is read from the watchdog's list, never from this run's memory, so a restart between the
    // change and the check stops them too.
    async function ensureJournals() {
      const journalRe = (/** @type {string} */ id) => new RegExp(`digests\\.mjs draft journal ${esc(id)}(?![\\w.-])`);
      const idOf = (/** @type {any} */ spec) => /digests\.mjs draft journal ([a-z0-9]+(?:-[a-z0-9]+)*)(?![\w.-])/.exec(String(spec ?? ""))?.[1] ?? null;
      if (ledIds && jobs) {
        let left = 0;
        for (const j of jobs.filter((x) => ours(x) && mineHere(x) && idOf(x.specYaml) && !ledIds.has(/** @type {string} */ (idOf(x.specYaml))))) {
          const id = /** @type {string} */ (idOf(j.specYaml)), st = streams.find((x) => x.id === id);
          const why = !st ? `the ${id} workstream was retired` : str(st.coordinator) ? `the ${id} workstream's lead (${st.coordinator}) isn't an agent here` : `the ${id} workstream has no lead now`;
          const r = await rig(["watchdog", "stop", String(j.jobId), "--reason", why], { env: envAs(REGISTRAR, env) });
          if (r.code !== 0) { left++; continue; }
          done.delete(`journal:${id}`); if (!st) last.delete(`journal:${id}`);
          log(`studio-ui: Press duties: the ${id} journal's duty for ${j.targetSession} was stopped: ${why}`);
        }
        if (!left) ledSeen = ledSig;
      }
      for (const x of journalsWanted) {
        const key = `journal:${x.id}`, lead = x.coordinator;
        try {
          if (!jobs) { note(key, "unread", `the ${x.id} journal: the watchdog list couldn't be read; trying at the next check`); continue; }
          // This workstream's journal duties that are this host's to weigh: anyone's own (a seat's, a person's), and Studio's for this host only
          // (another Studio's on the same machine is that one's). Present means one for the current lead; Studio's own for a former lead is stale.
          const all = jobs.filter((j) => journalRe(x.id).test(j.specYaml) && (!ours(j) || mineHere(j)));
          const stale = all.filter((j) => ours(j) && j.targetSession !== lead);
          const stopStale = async () => { let n = 0; for (const j of stale) { const r = await rig(["watchdog", "stop", String(j.jobId), "--reason", `the ${x.id} workstream's lead is now ${lead}`], { env: envAs(REGISTRAR, env) }); if (r.code !== 0) n++; } return n; };
          if (all.some((j) => j.targetSession === lead)) {
            const left = await stopStale();
            if (!left) done.set(key, lead);
            note(key, "present", `the ${x.id} journal's duty is in place${stale.length ? (left ? "; the former lead's duty couldn't be stopped, trying at the next check" : "; the former lead's duty was stopped") : ""}`, { lead, jobIds: all.filter((j) => j.targetSession === lead).map((j) => j.jobId) });
            continue;
          }
          const gone = await stopped();
          if (!gone) { note(key, "unread", `the ${x.id} journal: the watchdog's stopped duties couldn't be read, so nothing was registered; trying at the next check`); continue; }
          const out = notBack(optedOut(gone, (j) => journalRe(x.id).test(j.specYaml)));
          if (out) { done.set(key, lead); note(key, "opted-out", `the ${x.id} journal: someone stopped it (${out.jobId}), so Studio leaves it off`, { lead, jobIds: [out.jobId] }); continue; }
          if (!skillReady() || !src.includes("journalDue")) { note(key, "no-skill", `the ${x.id} journal: no digests skill that times journals was found; trying at the next check`); continue; }
          const code = await runSetup(["--workstream", x.id, "--lead", lead], lead);
          const now_ = jobs ? jobs.filter((j) => journalRe(x.id).test(j.specYaml) && j.targetSession === lead) : [];
          if (code !== 0 || !now_.length) { note(key, "failed", `the ${x.id} journal: the digests skill's setup exited ${code} and no journal duty was found after it; trying at the next check`); continue; }
          // The former lead's duty goes once the new lead has one, so the workstream keeps one journal a day.
          const left = await stopStale();
          if (!left) done.set(key, lead);
          note(key, "registered", `the ${x.id} journal's duty was registered for ${lead}${stale.length ? (left ? "; the former lead's duty couldn't be stopped, trying at the next check" : "; the former lead's duty was stopped") : ""}`, { lead, jobIds: now_.map((j) => j.jobId) });
        } catch (e) { note(key, "failed", `the ${x.id} journal: ${String(/** @type {any} */ (e)?.name || "error")}; trying at the next check`); }
      }
    }
  }

  /** @type {Promise<void> | null} */
  let flight = null;
  /** One check; a trigger while one runs joins it. Never throws. */
  const check = () => (flight ??= round().catch(() => {}).finally(() => { flight = null; }));
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;
  const start = () => { if (timer || (cfg.pressDuties !== false && pressDir(cfg).from)) return; check(); timer = setInterval(check, everyMs); timer.unref?.(); };
  const stop = () => { if (timer) clearInterval(timer); timer = null; };
  /** An operator that starts a team with `rig up` itself (not through Studio's install) left the team
   *  without its Press duties until the next 10-minute check, while the operator had already told the person "the Press is on". The host
   *  passes the rigs each roster read lists; a rig not seen before runs a check now. Only while checks run (start()), so a test's host never
   *  checks; the first read only remembers what's there (the start's own check covers those). @param {unknown[]} rigs */
  let rigsSeen = /** @type {Set<string> | null} */ (null);
  const noticeRigs = (rigs) => {
    if (!timer) return;
    const now_ = new Set((Array.isArray(rigs) ? rigs : []).filter((x) => typeof x === "string" && x));
    const fresh = rigsSeen !== null && [...now_].some((x) => !/** @type {Set<string>} */ (rigsSeen).has(x));
    rigsSeen = now_;
    if (fresh) void check();
  };
  const status = () => Object.fromEntries(last);
  /** What a person turned off (Home's "The Press is off"), from the last check: the teams whose daily post they stopped, and whether they
   *  stopped the front page. null before a check has read them. */
  const off = () => {
    if (!last.size) return null;
    const posts = [...last].filter(([k, v]) => k.startsWith("post:") && v.state === "opted-out").map(([k, v]) => ({ pod: k.split("\n")[1] ?? "", lead: v.lead ?? null }));
    return { posts, front: last.get("front")?.state === "opted-out" };
  };
  /** Home's "Turn it on": every duty a person stopped is registered again through the skill's setup, as a new team's would be. Waits for
   *  a check already running, then runs one. @returns {Promise<{ ok: boolean, on: string[] }>} */
  async function turnOn() {
    if (dutiesOff()) return { ok: false, on: [] };
    const keys = [...last].filter(([, v]) => v.state === "opted-out").map(([k]) => k);
    if (!keys.length) return { ok: true, on: [] };
    for (const k of keys) { for (const id of last.get(k)?.jobIds ?? []) back.add(String(id)); done.delete(k); }
    if (flight) await flight;
    await check();
    const on = keys.filter((k) => ["registered", "present"].includes(last.get(k)?.state ?? ""));
    return { ok: on.length === keys.length, on };
  }
  return { check, start, stop, status, firstDue, missed, off, turnOn, noticeRigs };
}

/** The rig CLI (OPENRIG_RIG_BIN, else rig on PATH). Never under node --test: a test passes its own. @returns {Run} */
export function rigCli(bin = process.env.OPENRIG_RIG_BIN || "rig") {
  return (args, { env = process.env } = {}) => new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT) { resolve({ code: -1, out: "", err: "a test can't run the real rig" }); return; }
    execFile(bin, args, { env, timeout: 60_000, maxBuffer: 32 << 20 }, (err, out, errOut) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, out: String(out ?? ""), err: String(errOut ?? "") }));
  });
}
/** The digests skill under this host's node. Never under node --test. */
export function skillCli(node = process.execPath) {
  return (/** @type {string} */ file, /** @type {string[]} */ args, { env }) => new Promise((resolve) => {
    if (process.env.NODE_TEST_CONTEXT) { resolve({ code: -1, out: "", err: "a test can't run the real skill" }); return; }
    execFile(node, [file, ...args], { env, timeout: 120_000, maxBuffer: 8 << 20 }, (err, out, errOut) =>
      resolve({ code: err ? (typeof err.code === "number" ? err.code : -1) : 0, out: String(out ?? ""), err: String(errOut ?? "") }));
  });
}
