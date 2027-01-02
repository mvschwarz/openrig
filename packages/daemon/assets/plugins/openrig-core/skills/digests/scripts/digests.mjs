#!/usr/bin/env node
// digests: a team's daily digest and a workstream's edition, written from the team's real records, for Studio's front page.
// Reads only `rig` and files. The person reads the front page; every line links down to the work itself.
//
// THE PRESS (Studio's Home; format: Studio's server/places/lib/press.mjs):
//   node digests.mjs draft post [--pod P] [--date D]                 your team's day, as a draft post for you to finish
//   node digests.mjs write post <draft.json>                          check it with Studio's Press rules and file it (next .rN)
//   node digests.mjs draft journal <workstream> [--date D]            today's posts about it: your notes for the journal page you write
//   node digests.mjs write journal <page.html>                        check your page and file it
//   node digests.mjs draft front-page [--date D] [--tz Area/City]    today's journals, other posts, Needs you links, the band's words
//   node digests.mjs write front-page <page.html>
//   node digests.mjs setup --front-page [--lead <seat>] [--tz Area/City] [--registered-by <name>] [--register]
// On an older Studio version without the Press, write post files the post as that day's team digest instead (one line says so).
// TEAM DIGESTS AND EDITIONS (older Studio versions):
//   node digests.mjs draft team [--pod P] [--date YYYY-MM-DD]       the day's facts for your pod, as a draft for you to finish
//   node digests.mjs write team <draft.json>                        check it with Studio's own rules and write the next revision
//   node digests.mjs draft edition <workstream> [--date YYYY-MM-DD]  that day's team-digest lines for one workstream, as a draft
//   node digests.mjs write edition <draft.json>
//   node digests.mjs setup (--pod P | --workstream W) [--lead <seat>] [--register]   who writes, where, and the daily reminder
// Where Studio is: --studio <Studio UI folder> and --config <studio-ui.json>, or OPENRIG_STUDIO_UI_DIR and OPENRIG_STUDIO_UI_CONFIG, else
// the Studio UI host running on this machine (node <folder>/server/host.mjs --config <file>). --folder <editions folder> overrides the
// folder Studio's config names. Studio's own validator and folder rule are used, never a copy of them.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PRESS_TIMES, studioPost, studioGet, loadPress, pressFolderOf, slugOf, renderPost, postGaps, fileNext, filePage, draftJournal, draftFrontPage, frontWaitMs, figuresOf, netWords, readNeeds, waitingLines, postsInWindow, brief, QUIET_WORDS, band, frontPageDay, unpostedSince, postAuthor, recordDaily, dailyPosts, dailyRecordsOf, readDay, keepDraft, keptDraft } from "./press-pieces.mjs";

const RIG = process.env.RIG_BIN || "rig";
export const SCHEMA = "openrig.studio-briefing.v1";
const SKILL_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
/** A `rig` read that failed, with its cause in one line: the command, its exit and the first line of what it wrote to stderr, or that
 *  its output wasn't JSON. Nothing else is kept: no environment, and one stderr line at most, so no token travels with it. */
export class RigReadError extends Error {
  constructor(/** @type {string[]} */ args, /** @type {string} */ why) { super(`rig ${args.join(" ")} ${why}`); this.name = "RigReadError"; }
}
const oneLine = (/** @type {unknown} */ t) => String(t ?? "").split(/\r\n|\r|\n/).map((l) => l.trim()).find(Boolean)?.slice(0, 160) ?? "";
/** Runs `bin` with args and parses its JSON, or throws a RigReadError that says why. */
export const rigRunWith = (/** @type {string} */ bin) => (/** @type {string[]} */ args, env = process.env) => {
  let out;
  try { out = execFileSync(bin, args, { env, encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }); }
  catch (e) {
    const err = /** @type {any} */ (e), said = oneLine(err?.stderr);
    throw new RigReadError(args, `${err?.status != null ? `exited ${err.status}` : err?.signal ? `stopped by ${err.signal}` : `couldn't run (${err?.code ?? "unknown"})`}${said ? `: ${said}` : ""}`);
  }
  try { return JSON.parse(out); } catch { throw new RigReadError(args, `printed output that wasn't JSON: ${JSON.stringify(firstBytes(String(out), 80))}`); }
};
const rigRun = rigRunWith(RIG);
/** At most `max` bytes of a text's UTF-8, cut at a character's edge, never through one. */
const firstBytes = (/** @type {string} */ text, /** @type {number} */ max) => {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= max) return text;
  let end = max;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--; // a continuation byte: back to the character's first byte
  return bytes.subarray(0, end).toString("utf8");
};
/** A failed read's cause in one short line: a RigReadError's own words, else the error's first line. */
export const causeOf = (/** @type {unknown} */ e) => (e instanceof RigReadError ? e.message : oneLine(/** @type {any} */ (e)?.message) || "no reason given");
const list = (v, ...keys) => (Array.isArray(v) ? v : keys.map((k) => v?.[k]).find(Array.isArray) ?? []);
const LIST_LIMIT = 200;   // rows read per seat per draft: closed history included, newest first
/** The most rows one read of a window across every rig takes (a full page falls back to the reads per seat). */
export const BATCH_LIMIT = 5000;
/** The words a network machine's front-page reminder gets instead of a draft. */
export const NETWORK_FRONT_PAGE = "This machine's Advisor is its network's default Advisor, so today's front page is the network's: it's written from the network's daily check, which your Advisor closes with the page. Nothing to write here: no local front page.";
/** Whether one of this machine's seats is its network's default Advisor (an active binding whose hub team read says you.defaultAdvisor):
 *  that network's front page is written from its daily check, so this machine writes no competing front page of its own. Bound but not the Advisor, or anything unreadable: no (the local page, as before). */
export const networkBound = (status = () => rigRun(["network", "status", "--json"]), peers = (id) => rigRun(["network", "peers", id, "--json"])) => {
  let bindings = [];
  try { const d = status(); bindings = Array.isArray(d?.bindings) ? d.bindings.filter((b) => b?.state === "active" && typeof b.id === "string") : []; } catch { return false; }
  return bindings.some((b) => { try { return peers(b.id)?.team?.you?.defaultAdvisor === true; } catch { return false; } });
};

// The words a person reads. The agent writes every sentence; the draft only gathers what the records say.
export const RULES = [
  "One sentence per line: what happened, not what was attempted. Link the work.",
  "No row ids, no 'qitem', no 'handoff', no agent-speak. Name agents by their short name ('builder', never its full address) and people by their name: never an address.",
  "Write for the person: what was done or made, in their words. No commit ids, test counts, flags or file paths, and no note about your own tools; what couldn't be read is said once, as what the person should check.",
  "A line exists only where a record shows the work. Don't add work from memory; drop a line you can't say plainly.",
  "Edition: Done / Next / At risk. At risk only when something really is. The headline is the most important thing that happened, in plain words; the standfirst is one sentence of context.",
];
// A post's draft speaks the post's words (SKILL.md), not the old edition's headline and standfirst.
export const POST_RULES = [...RULES.slice(0, 4),
  "Give the post a title (the most important thing, in plain words) and a one-sentence summary. Mark every link in the words, like [the change](mention:1)."];

// ---- where Studio is -------------------------------------------------------------------------------------------------------------
/** The process's working folder, so a host started with relative paths (node server/host.mjs --config studio-ui.json) is found too. */
function cwdOf(pid) {
  try { return fs.readlinkSync(`/proc/${pid}/cwd`); } catch { /* not Linux */ }
  try { const n = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], { encoding: "utf8" }).split("\n").find((l) => l.startsWith("n")); return n ? n.slice(1) : null; }
  catch { return null; }
}

/**
 * The Studio UI folder and its config, from flags, the environment, or the UI host running here. Only THIS user's processes count: on a
 * shared machine another user's Studio is never picked. Relative paths are resolved against that process's working folder. When this
 * user runs more than one Studio, it doesn't guess: it says so, and --studio/--config (or the env) choose.
 */
/** A Studio UI host in `ps -o pid=,args=`, whatever its flags: its pid, what comes before server/host.mjs (node's options, then its folder)
 *  and its --config, or none (npm start's `node server/host.mjs` reads studio-ui.json in its working folder). ps joins the arguments with
 *  spaces, so a space inside a path looks like a separator: the config runs to the next ` --flag` or the line's end (host.mjs reads the one
 *  argument after --config and ignores the rest, and Core passes --config last); the folder is read in findStudio. */
const STUDIO_HOST_LINE = /^\s*(\d+)\s+(?:\S*\/)?node\S*\s+((?:.*\s)?\S*?)server\/host\.mjs(?:\s(?:.*?\s)?--config\s+(.*?\S)(?=\s+--[A-Za-z]|\s*$))?(?:\s.*)?$/;
/** Node options whose value is the next argument, so that argument is never the script's path. */
const VALUE_OPTION = /(?:^|\s)(?:--import|--require|-r|--loader|--experimental-loader)\s+$/;
/** How many Studio hosts this user runs, every one whatever its flags (counted even when flags or the environment name the Studio). Exactly
 *  one means a live default socket in this user's home is that Studio's. Unknown (no process list): 0, so nothing is assumed. */
export function studioHostsRunning({ uid = process.getuid?.(), ps = () => execFileSync("ps", ["-U", String(uid), "-o", "pid=,args="], { encoding: "utf8" }) } = {}) {
  let out = ""; try { out = uid === undefined ? "" : ps(); } catch { return 0; }
  return out.split("\n").filter((l) => STUDIO_HOST_LINE.test(l)).length;
}
export function findStudio({ flags = {}, env = process.env, uid = process.getuid?.(), cwdOf: cwd = cwdOf, exists = fs.existsSync,
  // The list is this user's every process with its whole command line: over 1 MiB on a busy machine, past execFileSync's default buffer,
  // which then throws ENOBUFS and the Studio reads as not found. Room to spare, and a failure is said.
  ps = () => execFileSync("ps", ["-U", String(uid), "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }) } = {}) {
  // A setting from the environment that names a folder or file that's gone is stale, not a choice: a seat started before an update keeps
  // the old Studio's path after the update removes it. It's ignored, and the running Studio is found as if nothing were set. A --studio/--config flag is the caller's explicit choice and is kept as given.
  const live = (/** @type {string | undefined} */ p) => (p && exists(p) ? p : null);
  // The environment names one Studio, its folder and its config together (a seat Core started names Core's own Studio). A flag naming a
  // different Studio's config or folder doesn't take the other half from the environment: that would read one Studio's records with
  // another Studio's code (its Press rules and its workstream rule). The running host for the flag's half is found below instead.
  const envDir = live(env.OPENRIG_STUDIO_UI_DIR), envConfig = live(env.OPENRIG_STUDIO_UI_CONFIG);
  const same = (/** @type {string} */ a, /** @type {string | null} */ b) => !!b && path.resolve(a) === path.resolve(b);
  let dir = flags.studio || (!flags.config || !envConfig || same(flags.config, envConfig) ? envDir : null) || null;
  let config = flags.config || (!flags.studio || !envDir || same(flags.studio, envDir) ? envConfig : null) || null;
  if (dir && config) return { dir, config };
  let out = "", listWhy = "";
  try { out = uid === undefined ? "" : ps(); } catch (e) { listWhy = `this user's running processes couldn't be read (${(/** @type {any} */ (e))?.code ?? (/** @type {any} */ (e))?.message ?? "unknown"})`; }
  const found = [], readings = new Map();   // readings: each host's possible folders, which a chosen folder is matched against
  let seen = 0;   // Studio hosts running at all, including one whose folder can't be read
  for (const line of out.split("\n")) {
    const m = STUDIO_HOST_LINE.exec(line);
    if (!m) continue;
    seen++;
    const conf = m[3] ?? "studio-ui.json";   // no --config: host.mjs's own default, in its working folder
    // The folder is the last word before server/host.mjs, unless that word is relative and an argument starting with "/" comes before it:
    // then it may be a folder with a space in it (/opt/Team Space/ui), and each reading is kept. The host's own folder is the one reading
    // that holds server/host.mjs; with none or several it's unknown (null), never a guess. A chosen folder is matched against every reading.
    const before = m[2], word = before.slice(before.search(/\S*$/));
    // A longer reading starts only where the script path could: not at the value of a node option that takes one (--import <file>), and
    // never one that needs "." or ".." to be a folder, which resolving would fold into another real folder.
    const longer = [...before.matchAll(/(^|\s)(?=\/)/g)].map((x) => x.index + x[1].length).filter((i) => !VALUE_OPTION.test(before.slice(0, i)))
      .map((i) => before.slice(i)).filter((r) => !r.split("/").some((s) => s === "." || s === ".."));
    const spaced = word !== "" && !word.startsWith("/") && longer.length > 0;
    const base = !word.startsWith("/") || !conf.startsWith("/") ? cwd(m[1]) : "/";
    if (!conf.startsWith("/") && !base) continue;   // a relative config and no way to read where it runs: not this one
    const all = [...(spaced ? longer : []), ...(base ? [path.resolve(base, word || ".")] : [])].map((r) => path.resolve(r));
    if (!all.length) continue;   // a relative folder and no way to read where it runs: not this one
    const held = spaced ? all.filter((r) => exists(path.join(r, "server", "host.mjs"))) : all;
    const d = held.length === 1 ? held[0] : null, c = path.resolve(base || "/", conf);
    // pid: the host's, so its working folder can be read when its config names a relative folder (hostCwd).
    if (!found.some((f) => f.dir === d && f.config === c)) { const f = { dir: d, config: c, pid: m[1] }; found.push(f); readings.set(f, all); }
  }
  // Several Studios and none named: the one OpenRig itself runs (its config is in OpenRig's own Studio folder, the one Core names to its
  // seats) is this machine's Studio; another (a test copy, an older UI) is chosen only by name.
  if (found.length > 1 && !(dir || config)) {
    const mine = found.filter((f) => f.config === coreStudioConfig(env));
    if (mine.length === 1) return mine[0];
    return { dir: null, config: null, why: `This user runs ${found.length} Studios (${found.map((f) => f.dir ?? "a folder whose name couldn't be told").join(", ")}); choose one with --studio and --config.` };
  }
  // The one running Studio is taken only when nothing chose one: a chosen config (or folder) takes only the host running THAT one, never
  // another instance's code with this config.
  // A host's own folder is matched first; its other readings (a folder with a space that the files couldn't confirm) only after that.
  const fits = (f, loose) => (!dir || (loose ? readings.get(f) ?? [] : [f.dir]).some((r) => same(dir, r))) && (!config || same(config, f.config));
  const pick = found.find((f) => fits(f, false)) ?? found.find((f) => fits(f, true)) ?? (found.length === 1 && !dir && !config ? found[0] : null);
  // A choice that found no running host to complete it says what was looked for, never "the validator is missing".
  const miss = !pick && (dir ? !config : !!config) ? `no Studio running here uses ${config ?? dir}${listWhy ? ` (${listWhy})` : ""}; pass both --studio <its code folder> and --config <its studio-ui.json>.`
    : !pick && !dir && !config && listWhy ? `${listWhy}, so the running Studio wasn't found; pass --studio and --config.` : "";
  // No Studio host running at all (the list was read): it's restarting after an update, said as the wait, even with half a choice set.
  if (miss && !seen && out && !listWhy) return { dir: dir ?? null, config: config ?? null, notRunning: true };
  if (miss) return { dir: dir ?? null, config: config ?? null, why: miss };
  // No Studio running and none named: it's most often restarting after an update. That's said as "try again
  // shortly", never as a setup gap to ask the person about.
  return { dir: dir ?? pick?.dir ?? null, config: config ?? pick?.config ?? null, ...(pick ? { pid: pick.pid } : {}), ...(!dir && !config && !seen && out ? { notRunning: true } : {}) };
}

// openrig-home rule (the one copy every file holds unchanged: openrig-core hooks/scripts/openrig-home.cjs; a test compares them)
function userHomeOf(env = process.env, platform = process.platform) {
  const home = typeof env.HOME === "string" && env.HOME.trim() !== "" ? env.HOME
    : platform === "win32" && typeof env.USERPROFILE === "string" && env.USERPROFILE.trim() !== "" ? env.USERPROFILE : "";
  if (home) return home;
  try { return os.userInfo().homedir || ""; } catch { return ""; }
}
function openrigHomeOf(env = process.env, platform = process.platform) {
  for (const key of ["OPENRIG_HOME", "RIGGED_HOME"]) {
    const value = env[key];
    if (typeof value === "string" && value.trim() !== "") return value;
  }
  return path.join(userHomeOf(env, platform), ".openrig");
}
// end openrig-home rule

/** Where setup keeps the reminder specs it registers: --spec-dir, else digests in OpenRig's home. */
export function digestSpecDir(flags = {}, env = process.env) {
  return flags["spec-dir"] || path.join(openrigHomeOf(env), "digests");
}

/** The config of the Studio OpenRig itself runs: <OpenRig's Studio folder>/.runtime/core/studio-ui.json, as Core gives its seats
 *  (OPENRIG_STUDIO_DIR, else <OPENRIG_HOME, else ~/.openrig>/studio). */
export const coreStudioConfig = (env = process.env, home = userHomeOf(env)) =>
  path.resolve(env.OPENRIG_STUDIO_DIR || path.join(env.OPENRIG_HOME || env.RIGGED_HOME || path.join(home, ".openrig"), "studio"), ".runtime", "core", "studio-ui.json");

/** A lookup that found no Studio code, in what was looked for (never "the validator is missing"). @param {{ dir: string | null }} where */
export const notFoundWhy = (where) => (where.dir
  ? `${where.dir} doesn't hold Studio's code (no server/places/lib/briefing.mjs); pass the running Studio's code folder with --studio, and its --config.`
  : "No Studio was found here; pass --studio <its code folder> and --config <its studio-ui.json>.");

/** What a seat reads when no Studio is running here and none was named: a wait, not a question for the person. */
export const STUDIO_NOT_RUNNING = "Studio isn't running on this machine right now: it's most likely restarting after an update. Wait two minutes, then run this same command again, up to three times. Only if it still isn't running, say so in one line to whoever sent your reminder. Don't ask the person, and don't write a page by hand instead.";

/** Studio's own briefing module (the one validator and the folder rule), or null when no Studio UI folder is found. */
export async function loadStudio(dir) {
  const file = dir && path.join(dir, "server", "places", "lib", "briefing.mjs");
  if (!file || !fs.existsSync(file)) return null;
  return import(pathToFileURL(file).href);
}

/** Now, in ms. OPENRIG_DIGESTS_NOW (an ISO time) stands in for the clock in tests and replays; anything else is the real clock. */
export const nowOf = (env = process.env) => { const t = Date.parse(env.OPENRIG_DIGESTS_NOW ?? ""); return Number.isFinite(t) ? t : Date.now(); };
const validZone = (z) => { try { new Intl.DateTimeFormat("en-US", { timeZone: z }); return true; } catch { return false; } };
/** The owner's time zone, in this order: --tz, Studio's (its config's owner.timeZone, else the zone a browser recorded: configOf),
 *  OPENRIG_OWNER_TZ, the machine's. */
export function zoneOf(flags, cfg, env = process.env) {
  for (const z of [flags.tz, cfg?.timeZone, env.OPENRIG_OWNER_TZ]) if (typeof z === "string" && z && validZone(z)) return z;
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
/** Today's date in a time zone (the day folder a piece written now belongs in). */
export const dayIn = (timeZone, now = new Date()) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);

/** The running host's working folder, which it resolves its config's relative folders (dataDir, studioDir, roots) against; null when
 *  findStudio found no running host for this Studio (flags or the environment named it) or the folder can't be read. */
export const hostCwd = (/** @type {any} */ where, cwd = cwdOf) => (where?.pid ? cwd(where.pid) || null : null);

/** Studio's data folder from its config, as Studio's host reads it: dataDir, else <studioDir>/data/studio-ui, else null. A relative one is
 *  the host's (resolved against the host's working folder, cwd); with that folder unknown it's unknown too (null), never this script's
 *  own folder, which would read another Studio's owner record (CodeRabbit on #5166). */
const dataDirOf = (c, home, cwd = null) => {
  const own = (/** @type {string} */ p) => { const x = tildeOf(home)(p); return path.isAbsolute(x) ? path.resolve(x) : cwd ? path.resolve(cwd, x) : null; };
  return c.dataDir ? own(c.dataDir) : c.studioDir ? ((d) => (d ? path.join(d, "data", "studio-ui") : null))(own(c.studioDir)) : null;
};
/** "~" is home, as the host reads a path. */
const tildeOf = (/** @type {string} */ home) => (/** @type {any} */ p) => (String(p).startsWith("~") ? path.join(home, String(p).slice(1)) : String(p));
/** The host's path rule for its other folders: "~" is home, a relative path is resolved against the host's working folder when known. */
const absOf = (/** @type {string} */ home, /** @type {string | null} */ cwd) => (/** @type {any} */ p) => path.resolve(cwd ?? process.cwd(), tildeOf(home)(p));

/** The owner record in Studio's data folder (Studio's store.mjs FILES.owner): the owner's zone as a person's browser reported it, which
 *  Studio keeps when its config names none (server/places/lib/owner-zone.mjs). Studio writes it; this script only reads it. */
export const OWNER_RECORD = "owner.json";
const OWNER_SCHEMA = "openrig.studio-owner.v1";
/** The zone a browser recorded for this Studio, or null: no data folder, no record, or one that can't be read or names no zone here. */
export function recordedZoneOf(dataDir) {
  if (!dataDir) return null;
  let j; try { j = JSON.parse(fs.readFileSync(path.join(dataDir, OWNER_RECORD), "utf8")); } catch { return null; }
  if (!j || typeof j !== "object" || (j.schema !== undefined && j.schema !== OWNER_SCHEMA)) return null;
  const z = j.timeZone;
  return typeof z === "string" && z && z.length <= 64 && validZone(z) ? z : null;
}

/** Studio's config as Studio reads its folders: { home, roots } with roots made absolute. */
export function configOf(configFile, home = os.homedir(), cwd = null) {
  let c = {};
  if (configFile) { try { c = JSON.parse(fs.readFileSync(configFile, "utf8")); } catch { c = {}; } }
  const abs = absOf(home, cwd);
  // owner.timeZone (an IANA name): the owner's day, which Studio's Today and day folders follow too; else the zone a browser recorded
  // in Studio's data folder (Studio's own order); neither: machine time.
  const tz = (typeof c.owner?.timeZone === "string" && validZone(c.owner.timeZone) ? c.owner.timeZone : null) ?? recordedZoneOf(dataDirOf(c, home, cwd));
  // localSocket: the Studio's own local socket when its config names one; else its port (press-pieces.mjs reach).
  return { home: c.home, port: Number(c.port) || null, timeZone: tz, roots: Object.fromEntries(Object.entries(c.roots ?? {}).map(([k, p]) => [k, abs(p)])),
    ...(typeof c.localSocket === "string" && c.localSocket ? { localSocket: abs(c.localSocket) } : {}),
    // pressDuties false (press.enabled false): draft post registers no reminder of its own.
    ...(c.pressDuties === false ? { pressDuties: false } : {}) };
}

/** The editions folder and Studio's data folder, the way Studio reads them from its config. */
/** Studio's own editions-folder rule (server/places/lib/briefing.mjs editionsDir), for when Studio's code isn't found: the same config
 *  gives the same folder, so a post is still saved where Studio will read it. A test compares the two. */
export function editionsDirOf(cfg) {
  const e = cfg?.home?.editions ?? null;
  const roots = cfg?.roots ?? {};
  const root = e?.root || Object.keys(roots)[0];
  const rel = e?.path ?? "project/briefings";
  if (!root || !roots[root]) return { why: "This machine has no folder for briefings set up." };
  if (!String(rel).split("/").filter(Boolean).every((s) => /^[\w. -]+$/.test(s) && s !== "." && s !== "..")) return { why: "The briefings folder setting isn't a plain path." };
  return { dir: path.join(roots[root], ...String(rel).split("/").filter(Boolean)), root, path: rel };
}
export function foldersOf(studio, configFile, flags = {}, home = os.homedir(), cwd = null) {
  let c = {};
  if (configFile) { try { c = JSON.parse(fs.readFileSync(configFile, "utf8")); } catch { c = {}; } }
  const abs = absOf(home, cwd);
  const roots = Object.fromEntries(Object.entries(c.roots ?? {}).map(([k, p]) => [k, abs(p)]));
  const picked = studio?.editionsDir ? studio.editionsDir({ home: c.home, roots })
    : configFile ? editionsDirOf({ home: c.home, roots }) : { why: "Studio's code wasn't found, so its folder rule isn't here: pass --folder, or --studio and --config." };
  const editions = flags.folder ? path.resolve(flags.folder) : picked.dir ?? null;
  const data = dataDirOf(c, home, cwd);
  return { editions, data, why: editions ? null : picked.why ?? "No editions folder: pass --folder or --config." };
}

const REGISTRY_SCHEMA = "openrig.studio-workstreams.v1";
/** Studio's one rule for which workstream a row is in (server/places/lib/workstreams.mjs), imported from the installed Studio as press.mjs
 *  is, so a post's lines land where Needs you and Work file the same rows. null for a Studio from before it. */
export async function loadRule(dir) {
  const file = dir && path.join(dir, "server", "places", "lib", "workstreams.mjs");
  if (!file || !fs.existsSync(file)) return null;
  try { const m = await import(pathToFileURL(file).href); return typeof m.streamsOf === "function" && typeof m.factsOf === "function" ? m : null; } catch { return null; }
}
/**
 * Studio's workstream registry in its data folder, with Studio's rule: { streams, place(row, session) -> { workstream, alsoIn }, why }.
 * No file yet: none registered (readable). A registry that can't be read, or a Studio without the rule: place null, and why says so (the
 * draft's note); a line then has no workstream, never a guess.
 */
export function registryOf(dataDir, rule = null) {
  if (!dataDir) return { streams: null, place: null, why: "Studio's data folder isn't known here (pass --config), so its workstreams weren't read and no line has a workstream." };
  const file = path.join(dataDir, "workstreams.json");
  let raw = null;
  try { raw = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e.code !== "ENOENT") return { streams: null, place: null, why: `Studio's workstreams (${file}) can't be read (${e.code ?? e.message}), so no line has a workstream.` };
  }
  let j = raw === null ? { streams: [] } : null; if (raw !== null) { try { j = JSON.parse(raw); } catch { j = null; } }
  if (!j || typeof j !== "object" || Array.isArray(j) || (j.schema !== undefined && j.schema !== REGISTRY_SCHEMA) || (j.streams !== undefined && !Array.isArray(j.streams)))
    return { streams: null, place: null, why: `Studio's workstreams (${file}) aren't in the form Studio writes, so no line has a workstream.` };
  const streams = (j.streams ?? []).filter((s) => s && typeof s.id === "string");
  if (!rule) return { streams, place: null, why: streams.length ? "This Studio is from before workstreams that cover rigs, teams and missions, so no line has a workstream. Update its Studio UI." : null };
  // Studio's rule reads the row as Needs you and Work do (the seat doing it; for a row to a person, the seat that asked), so the same row
  // is in the same workstream in the Press, Work and Needs you.
  return { streams, place: (row) => rule.streamsOf(rule.factsOf(row), streams), why: null };
}
/** A workstream's name from the registry, else its id in words ("gift-cards" -> "Gift cards"), as Studio names a journal. */
export const streamName = (id, streams) => (Array.isArray(streams) ? streams.find((x) => x.id === id)?.name : null) || (String(id).charAt(0).toUpperCase() + String(id).slice(1).replace(/-/g, " "));

// ---- the team's records ----------------------------------------------------------------------------------------------------------
/** The pod's seats in roster order (the first is the default lead), and which pod this seat is in. A team's default writer: its seat
 *  named lead (<pod>-lead@rig), else the pod's first seat. `rig ps` lists seats by name, so "first" alone would pick team-build over
 *  team-lead. */
export const leadOf = (p) => p.seats.find((s) => s.startsWith(`${p.pod}-lead@`)) ?? p.seats[0];

export function podSeats(run, pod, rig = null) {
  const me = run(["whoami", "--json"]);
  const mine = me?.identity?.podNamespace ?? String(me?.identity?.logicalId ?? "").split(".")[0];
  const want = pod || mine;
  // The seat's own rig by name when no other is asked for: a bare `rig ps --nodes` reads the calling seat's rig, and has no target outside one.
  const pods = podsOf(run, rig ?? me?.identity?.rigName ?? null);
  // A whole rig's team (--pod @rig, with --rig): every pod's seats, so one post tells the whole rig's day.
  const got = want === WHOLE_RIG ? { seats: [...pods.values()].flatMap((x) => x.seats), rigId: [...pods.values()].find((x) => x.rigId)?.rigId ?? null } : pods.get(want) ?? { seats: [], rigId: null };
  return { pod: want, seats: got.seats, me: me?.identity?.sessionName ?? null, rigId: got.rigId, ...(me?.identity?.rigName ? { myRig: me.identity.rigName } : {}) };
}

/** The longest wait Node's setTimeout honours (2^31 - 1 ms); a longer one runs after 1 ms. */
const MAX_TIMER_MS = 2_147_483_647;

/** The team's seats, read again after a short, jittered wait when a read fails: at the 05:00 reminder every team drafts at once, and a
 *  seat read that times out then works a minute or two later. The last failure is thrown as before, so the caller still says it
 *  couldn't read. `delaysMs` is the wait before each retry (3 tries in all by default, about 90 s at most); `sleep` and `random` are
 *  the test's. */
export async function podSeatsWithRetries(read, { delaysMs = [20_000, 45_000], sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  random = Math.random } = {}) {
  for (let attempt = 0; ; attempt++) {
    try { return read(); }
    catch (e) {
      if (attempt >= delaysMs.length) throw e;
      // Jitter: each team waits its own share of the delay (75-125%), so a busy morning's retries don't all land together.
      // Capped at Node's longest timer: past it, setTimeout waits 1 ms, and the retries would all go at once.
      await sleep(Math.min(MAX_TIMER_MS, Math.round(delaysMs[attempt] * (0.75 + random() * 0.5))));
    }
  }
}

/** DIGESTS_SEAT_RETRY_DELAYS_MS as waits: comma-separated whole milliseconds, blanks and anything else dropped. Nothing left
 *  (unset, empty, only spaces or commas) is the default backoff (undefined). */
export function seatRetryDelaysFrom(value) {
  const delays = String(value ?? "").split(",").map((t) => t.trim()).filter(Boolean).map(Number).filter((n) => Number.isFinite(n) && n >= 0);
  return delays.length ? delays : undefined;
}

/** Every pod of a rig with its seats (in `rig ps` order) and its rig id: Map pod -> { seats, rigId }. The rig: `rig` by name (another rig
 *  on this machine, or one on another machine when run carries --host), else the writer's own. */
export function podsOf(run, rig = null) {
  const out = new Map();
  for (const n of list(run(["ps", "--nodes", "--json", ...(rig ? ["--rig", rig] : [])]), "entries", "nodes")) {
    const pod = String(n.logicalId ?? "").split(".")[0];
    if (!out.has(pod)) out.set(pod, { seats: [], rigId: null });
    const p = out.get(pod);
    if (n.canonicalSessionName) p.seats.push(n.canonicalSessionName);
    if (!p.rigId && n.rigId) p.rigId = n.rigId;
  }
  return out;
}

/** The team's name as people know it: the pod's label in Core (its rig graph's pod group), read once per draft. null when it can't be read.
 *  @param {(path: string) => Promise<any>} get a daemon GET returning parsed JSON */
export async function podLabel(get, rigId, pod) {
  if (!rigId) return null;
  try {
    const g = await get(`/api/rigs/${encodeURIComponent(rigId)}/graph`);
    const group = (g?.nodes ?? []).find((n) => n?.type === "podGroup" && n?.data?.podNamespace === pod);
    const label = String(group?.data?.podLabel ?? "").trim();
    return label && label.length <= 80 ? label : null;
  } catch { return null; }
}
// The daemon's own HTTP, as code-result.mjs reaches it (OPENRIG_PORT, else rig config's daemon.port, else 7433).
const daemonGet = async (p) => {
  let port = process.env.OPENRIG_PORT;
  if (!port) { try { port = execFileSync(RIG, ["config", "get", "daemon.port"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* default */ } }
  const r = await fetch(`http://127.0.0.1:${port || "7433"}${p}`, { signal: AbortSignal.timeout(5000) });
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
};

const inWindow = (ts, since, until) => { const t = Date.parse(ts ?? ""); return Number.isFinite(t) && t > since && t <= (until ?? Infinity); };
const URLS = /https:\/\/[^\s)"'<>\]]+/g;
const DECISIONS = /decision-\d{8}-\d{4}-[a-z0-9]+(?:-[a-z0-9]+)*/g;
const tagOf = (tags, p) => (tags ?? []).find((t) => typeof t === "string" && t.startsWith(p + ":"))?.slice(p.length + 1) ?? null;

/** A link's label: the change, a preview, a test run, a conversation, or numbers. */
export function urlLink(u) {
  const t = u.replace(/[.,;:]+$/, "");
  const text = /\/pull\/\d+|\/commit\/[0-9a-f]{7,}/.test(t) ? "The change" : /\/actions\/runs\/|\/checks\b|\/runs\/\d+/.test(t) ? "Test run"
    : /(^https:\/\/[^/]*(preview|pages\.dev|vercel\.app|netlify\.app))/.test(t) ? "Preview" : /\/(chat|c|messages?|threads?)\//.test(t) ? "Conversation" : "Numbers";
  return { kind: "url", target: t, text };
}

/** A code result as a change link: <repo>@<base>..<revision>. A hosted repo is written host/owner/name (Studio links it on GitHub and
 *  GitLab); a local one by its folder name. `remote`: the change was made on another machine, so it isn't in any folder this Studio
 *  reads: the link says so (`elsewhere`), and the page links the forge's compare page for a hosted repo, or nothing (SKILL.md). */
export function changeLink(cr, { remote = false } = {}) {
  const r = String(cr.repo ?? "");
  // an https, ssh or scp-style remote (host, owner and name); never a local path.
  const m = /^[a-z][\w+.-]*:\/\/(?:[^@/]+@)?([\w.-]+)(?::\d+)?\/([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(r) || /^[\w.-]+@([\w.-]+):([\w.-]+)\/([\w.-]+?)(?:\.git)?$/.exec(r);
  const repo = m ? `${m[1].toLowerCase()}/${m[2]}/${m[3]}` : (path.basename(r || "repo").replace(/\.git$/, "").replace(/[^\w.-]+/g, "-").replace(/^[^A-Za-z0-9]+/, "").slice(0, 80) || "repo");
  return { kind: "change", target: `${repo}@${cr.base}..${cr.revision}`, text: "The change", ...(remote ? { elsewhere: true } : {}) };
}

/**
 * Studio's own deep links (press.mjs LINKS): a Work item, a decision, a file under one of Studio's Files roots.
 * A file outside every root, or a relative path, has no Studio link (null).
 */
export const studioLink = {
  item: (id) => ({ kind: "work", target: `/work/item/${encodeURIComponent(id)}`, text: "The work item" }),
  decision: (id, title) => ({ kind: "decision", target: `/work/decision/${encodeURIComponent(id)}`, text: `Decision: ${title}`.slice(0, 120) }),
  file(p, roots) {
    if (typeof p !== "string" || !path.isAbsolute(p.trim())) return null;
    const abs = path.resolve(p.trim());
    for (const [name, root] of Object.entries(roots ?? {})) {
      const rel = path.relative(root, abs);
      if (rel && !rel.startsWith("..") && !path.isAbsolute(rel))
        return { kind: "file", target: `/files/${encodeURIComponent(name)}/${rel.split(path.sep).map(encodeURIComponent).join("/")}`, text: "The file" };
    }
    return null;
  },
};

const firstLine = (v, max) => { const t = String(v ?? "").split("\n").map((x) => x.trim()).find(Boolean) ?? ""; return t ? (t.length > max ? t.slice(0, max - 1) + "…" : t) : null; };

// OpenRig's own notices on the queue (a stuck-row finding, a recovery notice, a daemon's stream observations) are about the queue, not
// the team's work. A request that reached a seat through the network is relayed by its rig's daemon too (daemon@<rig>), but it's real
// work, asked by a person or another agent: it carries the network's tags, and is kept.
const viaNetwork = (r) => (r.tags ?? []).some((t) => /^network-(hub-item|binding):/.test(String(t)));
// Setup and housekeeping notices are OpenRig's too, whatever network tag they carry: the network's standing instructions
// (openrig-notice:*), a seat's compaction and restore notices, and the watchdog's reminders (this skill's own included). Counted, they made
// "things finished" a number no one could check.
const noticeRow = (r) => (r.tags ?? []).some((t) => /^openrig-notice:/.test(String(t)) || t === "compaction" || t === "restore-delivery")
  || String(r.sourceSession ?? "") === "watchdog@system";
export const systemRow = (r) => String(r.qitemId ?? "").startsWith("qitem-recovery-") || (r.tags ?? []).some((t) => /^stuck-sweep/.test(String(t)))
  || noticeRow(r) || (/^daemon@/.test(String(r.sourceSession ?? "")) && !viaNetwork(r));
// A network row's summary names its far end ("From <who> via network hub: <ask>", "To <who> via network hub: <words>"): the far end is
// kept apart (from, to), so the summary is the ask or the words. A reply goes back to "requester of <its row>": that's the asker, and a
// row id never goes on a page.
// A check the network schedules (an hourly look at a piece of work, say), not a person's or an agent's ask.
const checkRow = (r) => (r.tags ?? []).some((t) => /^network-hub-item:qitem-check-/.test(String(t)));

/**
 * The draft of a team's digest for one day: one line per row the pod's seats closed or moved that day, each with who, when and the
 * links the records hold; `what` is left for the agent. A line's workstream is the row's by Studio's rule (its workstream: tag, else the
 * workstream that covers its slice, mission, service, team or rig); nothing covering it, or a registry that can't be read, gives none.
 * Reads, per run: one list per seat (at most LIST_LIMIT rows each), one full show per closed row (for its closing note), one history
 * read per open row (its latest progress), one artifact read per evidenceRef, and one stream read per named decision id.
 */
export function draftTeam(run, { pod, date, timeZone = "UTC", since = null, until = null, seats, author, previous = null, registry = null, places = null, brief = 0 , prefetched = null, remote = false}) {
  // places ({ roots }): Studio has the Press, so a line may link Studio's own places; the old team digest keeps the links it had.
  const reg = registry ?? { place: null, why: "Studio's workstreams weren't read, so no line has a workstream." };
  const rows = new Map();
  const rowDay = (ts) => { const at = new Date(ts); return Number.isFinite(at.getTime()) ? dayIn(timeZone, at) : null; };
  // Only the window's rows are asked for (a busy lead's whole history over another machine's relay ran out of time); a seat whose list
  // can't be read is said, and the draft is then never a quiet day.
  // An owner day (no window) asks from that day's earliest start anywhere (UTC-14), a superset the day filter below narrows.
  const from = since != null ? Number(new Date(since)) : Date.parse(`${date}T00:00:00Z`) - 14 * 3600_000;
  const after = Number.isFinite(from) ? ["--updated-since", new Date(from).toISOString()] : [];
  const unread = [];
  // One read of the window across every rig (each rig CLI call costs seconds on a busy machine, and a whole rig has a hundred seats, two
  // lists each): each seat's work and sends are then taken from it here. Only when that page came back short of its limit is it every
  // row; a full page (or no answer) falls back to the reads per seat below.
  // prefetched: the same read already made for several teams at once (the front page's gather), covering at least this window.
  let batch = Array.isArray(prefetched) ? prefetched : null;
  if (!batch && after.length) { try { const all = list(run(["queue", "list", "-a", "-A", ...after, "--limit", String(BATCH_LIMIT), "--json"]), "items", "rows"); if (all.length < BATCH_LIMIT) batch = all; } catch { batch = null; } }
  for (const seat of seats) {
    let got; try { got = batch ? batch.filter((r) => r?.destinationSession === seat) : list(run(["queue", "list", "-a", "--destination", seat, ...after, "--limit", String(LIST_LIMIT), "--json"]), "items", "rows"); } catch { unread.push(seat); continue; }
    for (const r of got)
      // A window (since, until] when given (the 05:00 post: the work since the team's previous post, so nothing falls between two posts),
      // else the owner's day.
      if ((since != null ? inWindow(r.tsUpdated, since, until) : rowDay(r.tsUpdated) === date) && !rows.has(r.qitemId) && !systemRow(r)) rows.set(r.qitemId, r);
  }
  // What the team's seats sent out through the network (an answer, a request to another participant, a question back to the asker) is their work too, and no
  // seat here receives it, so the lists above never see it. Read per seat by source, as the lists are by destination: in the seat's own
  // rig whoever runs it (a list naming neither reads the caller's rig), and bounded per seat. Each row must carry the tag itself: an older
  // daemon ignores --tag, and would answer every row the seat sent.
  let sentUnread = false;
  for (const seat of seats) {
    let sent; try { sent = batch ? batch.filter((r) => r?.sourceSession === seat) : list(run(["queue", "list", "-a", "--source", seat, "--tag", "network-direction:outbound", ...after, "--limit", String(LIST_LIMIT), "--json"]), "items", "rows"); } catch { sentUnread = true; continue; }
    for (const r of sent)
      if ((r.tags ?? []).includes("network-direction:outbound") && (since != null ? inWindow(r.tsUpdated, since, until) : rowDay(r.tsUpdated) === date) && !rows.has(r.qitemId) && !systemRow(r)) rows.set(r.qitemId, { ...r, sent: true });
  }
  const decisions = new Map(), lines = [], missing = new Set(), unreadProgress = new Set();
  // brief (a whole rig's post): a busy rig moves hundreds of items a day, too many to read one by one or to write about. The draft lists
  // only the `brief` most telling (finished and handed-on work in a mission or slice first, then the newest), read in full; counts cover
  // every item, by state and by seat, so nothing is silently left out.
  let ranked = [...rows.values()], counts = null;
  if (brief > 0) {
    // A row closed as canceled is dropped here too (the list row carries its closure), so it neither counts nor takes a slot.
    const kept = ranked.filter((r) => r.state !== "canceled" && r.state !== "denied" && r.closureReason !== "canceled"), byState = {}, bySeat = {};
    for (const r of kept) { byState[r.state] = (byState[r.state] ?? 0) + 1; const who = r.sent ? r.sourceSession : r.destinationSession; bySeat[who] = (bySeat[who] ?? 0) + 1; }
    const rank = (r) => (r.state === "done" ? 0 : r.state === "handed-off" ? 1 : 2) + ((r.tags ?? []).some((t) => /^(mission|slice):/.test(String(t))) ? 0 : 3);
    ranked = [...kept].sort((a, b) => rank(a) - rank(b) || String(b.tsUpdated).localeCompare(String(a.tsUpdated))).slice(0, brief);
    counts = { total: kept.length, listed: ranked.length, byState, bySeat };
  }
  for (const r of ranked.sort((a, b) => String(a.tsUpdated).localeCompare(String(b.tsUpdated)))) {
    const closed = ["done", "handed-off", "canceled", "denied", "failed"].includes(r.state);
    // A row withdrawn before any work (canceled or denied) isn't something the team did.
    if (r.state === "canceled" || r.state === "denied") continue;
    // Its closing note is in the full read; a row whose full read fails keeps its compact record (said below, never dropped).
    // A brief draft's lines keep only what the list row already says (summary, state, slice, how it closed), so its rows aren't read again
    // one by one: on a busy machine each read costs seconds, and a whole rig lists forty.
    let full = r; if (closed && !brief) { try { full = run(["queue", "show", r.qitemId, "--full", "--json"]) ?? r; } catch { unreadProgress.add(r.qitemId); } }
    if (closed && (full.closureReason === "canceled" || full.closingTransition?.closureReason === "canceled")) continue;
    let progress = [];
    if (!closed && !brief) {
      try {
        progress = list(run(["queue", "transitions", r.qitemId, "--full", "--json"]), "transitions", "items")
          .filter((t) => typeof t.transitionNote === "string" && t.transitionNote.trim() && !["created", "claimed"].includes(t.transitionNote.trim()))
          .sort((a, b) => String(a.ts).localeCompare(String(b.ts))).slice(-3)
          .map((t) => ({ at: t.ts, state: t.state, note: t.transitionNote.slice(0, 2000) }));
      } catch { unreadProgress.add(r.qitemId); }
    }
    const links = [], seen = new Set(), add = (l) => { if (l && !seen.has(l.target) && links.length < 12) { seen.add(l.target); links.push(l); } };
    if (full.evidenceRef) {
      if (/^https:\/\//.test(full.evidenceRef)) add(urlLink(full.evidenceRef));
      else { let a = null; try { a = run(["queue", "artifact", r.qitemId, "--json"]); } catch { /* unreadable evidence: no link */ } if (a?.codeResult) add(changeLink(a.codeResult, { remote })); else if (places) add(studioLink.file(full.evidenceRef, places.roots)); }
    }
    const said = [full.resolution, full.summary].filter(Boolean).join("\n");
    for (const u of said.match(URLS) ?? []) add(urlLink(u));
    for (const id of said.match(DECISIONS) ?? []) {
      if (!decisions.has(id)) { let d = null; try { d = run(["stream", "show", id, "--json"]); } catch { d = null; } let rec = null; try { rec = JSON.parse(d?.body ?? "null"); } catch { rec = null; } decisions.set(id, typeof rec?.title === "string" && rec.title.trim() ? rec.title.trim() : null); }
      // Only a decision that's on record becomes a link (Studio shows any other as "(not available)"); a named id with no record is noted.
      if (decisions.get(id)) add(places ? studioLink.decision(id, decisions.get(id)) : { kind: "decision", target: id, text: `Decision: ${decisions.get(id)}`.slice(0, 120) });
      else missing.add(id);
    }
    // Work done inside Studio (an app, files, a Work item) often leaves no outside link: the line then links its own Work item, so
    // every line can link down to the work.
    const recordLinks = links.length;
    if (places && !links.length) add(studioLink.item(r.qitemId));
    const slice = tagOf(r.tags, "slice"), net = netWords(r.summary);
    const who = r.sent ? r.sourceSession : r.destinationSession;
    lines.push({ who, at: r.tsUpdated, what: "", workstream: reg.place ? reg.place(r).workstream : null, links,
      facts: { item: r.qitemId, summary: net ? net.summary : r.summary ?? null, ...(net ? { via: "network", ...(net.from ? { from: net.from } : { to: net.to }) } : {}),
        ...(r.sent ? { sent: true } : {}), ...(checkRow(r) ? { check: true } : {}), state: r.state, closure: full.closureReason ?? null, resolution: full.resolution ?? null, slice,
        // What was asked (the row's first line), what its agent said when it closed it, and evidence that isn't a link (a commit id).
        asked: firstLine(full.body ?? r.body, 240), said: firstLine(full.closingTransition?.transitionNote, 400),
        ...(closed ? {} : { progress, ...(unreadProgress.has(r.qitemId) ? { progressUnread: true } : {}) }),
        evidence: full.evidenceRef && !recordLinks ? String(full.evidenceRef).slice(0, 160) : null } });
  }
  // The network's scheduled checks come hourly: like checks by one seat (the same words, times aside) are one line with a count, the
  // latest close standing for them all, never a line an hour.
  const checks = new Map();
  for (const l of lines.filter((x) => x.facts.check)) { const k = `${l.who}\0${String(l.facts.summary ?? "").replace(/\d+/g, "#")}`; checks.set(k, [...(checks.get(k) ?? []), l]); }
  const nChecks = lines.filter((x) => x.facts.check).length;
  for (const g of checks.values()) if (g.length > 1) {
    const last = g[g.length - 1];
    // What each check found, when they differ (digits aside): a check that found something keeps its words on the line.
    const said = (/** @type {any} */ x) => firstLine(x.facts.resolution ?? x.facts.said, 200);
    const outcomes = [...new Map(g.map(said).filter(Boolean).map((o) => [String(o).replace(/\d+/g, "#"), o])).values()];
    last.facts = { ...last.facts, count: g.length, items: g.map((x) => x.facts.item), first: g[0].at, ...(outcomes.length > 1 ? { outcomes } : {}) };
    for (const x of g.slice(0, -1)) lines.splice(lines.indexOf(x), 1);
  }
  // What was listed is what was written: a row the full read shows was canceled is left out of both.
  if (counts) counts.listed = lines.length;
  // A brief draft keeps each listed item's facts to what a sentence needs: its summary, state, slice and how it closed.
  if (brief > 0) for (const l of lines) { const f = l.facts; l.facts = { item: f.item, summary: f.summary, state: f.state, slice: f.slice, said: firstLine(f.said ?? f.resolution, 200),
    ...Object.fromEntries(["via", "from", "to", "sent", "check", "count", "first", "outcomes"].filter((k) => f[k] !== undefined).map((k) => [k, f[k]])) }; }
  const notes = lines.length && reg.why ? [reg.why] : [];
  if (counts && counts.total > counts.listed) notes.push(`Only the ${counts.listed} most telling of the ${counts.total} items are listed (finished and handed-on work in a mission or slice first); counts covers them all. Say the rest as counts, never as a full list.`);
  if (nChecks) notes.push(`${nChecks} of these are checks the network scheduled (check: true; like ones are one line, with count). Say them in one line with what the latest found, and any other outcome a check had (outcomes). If every line is a check and none found anything new, it's a quiet day: write the short quiet entry, and say the checks ran.`);
  if (sentUnread) notes.push("What the team sent through the network (its answers, its requests) couldn't be read just now, so this draft may be missing some of it. It isn't a quiet day.");
  if (missing.size) notes.push(`These decisions are named in the records but aren't on record, so they're left out of the links: ${[...missing].join(", ")}.`);
  if (unread.length) notes.push(`Couldn't read the work of ${unread.join(", ")} just now, so this draft may be missing some of it. It isn't a quiet day: say the team's work couldn't be read in full.`);
  if (unreadProgress.size) notes.push(`Recent progress couldn't be read for ${unreadProgress.size} open work item(s). Check their current details before describing their results; their recorded state is still included.`);
  return { schema: SCHEMA, kind: "team", date, team: pod, author, lines, rules: RULES, ...(notes.length ? { notes } : {}),
    ...(previous ? { previous } : {}), ...(unread.length ? { unread } : {}), ...(counts ? { counts } : {}),
    ...(lines.length || unread.length || sentUnread ? {} : { empty: "No row closed or moved in this team on that day: there's no digest to write." }) };
}

// ---- the editions folder -------------------------------------------------------------------------------------------------------
const FILE = /^(\d{4}-\d{2}-\d{2})-r([1-9]\d{0,2})\.json$/;
const revisions = (dir, date) => (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((n) => FILE.exec(n)).filter((m) => m && m[1] === date).map((m) => Number(m[2]));
/** The newest readable revision of a day in a folder, through Studio's validator when it's here. */
export function newestOf(dir, date, studio) {
  const ns = revisions(dir, date).sort((a, b) => b - a);
  for (const n of ns) {
    const name = `${date}-r${n}.json`, raw = fs.readFileSync(path.join(dir, name), "utf8");
    if (!studio) { try { return { name, revision: n, edition: JSON.parse(raw) }; } catch { continue; } }
    const got = studio.parseEdition(raw, name);
    if (got.edition) return { name, revision: n, edition: got.edition };
  }
  return null;
}

/** The previous day's digest this team wrote, for continuity: its lines' sentences only. */
export function previousOf(dir, date, studio) {
  const days = [...new Set((fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((n) => FILE.exec(n)?.[1]).filter((d) => d && d < date))].sort();
  const last = days.at(-1); if (!last) return null;
  const got = newestOf(dir, last, studio);
  return got ? { date: last, lines: (got.edition.lines ?? []).map((l) => l.what) } : null;
}

/** The draft of a workstream's edition: that day's lines naming the workstream, grouped by team, as stories to finish. */
export function draftEdition({ teamsDir, workstream, date, author, studio }) {
  const teams = fs.existsSync(teamsDir) ? fs.readdirSync(teamsDir).filter((t) => fs.statSync(path.join(teamsDir, t)).isDirectory()).sort() : [];
  const digests = [], sections = [], missing = [];
  for (const team of teams) {
    const got = newestOf(path.join(teamsDir, team), date, studio);
    if (!got) { if (revisions(path.join(teamsDir, team), date).length || previousOf(path.join(teamsDir, team), date, studio)) missing.push(team); continue; }
    const mine = (got.edition.lines ?? []).filter((l) => l.workstream === workstream);
    if (!mine.length) continue;
    digests.push({ team, date, revision: got.revision });
    const mentions = []; for (const l of mine) for (const m of l.links ?? []) if (!mentions.some((x) => x.target === m.target) && mentions.length < 60) mentions.push(m);
    sections.push({ id: team, workstream, author, headline: "", done: "", next: "", atRisk: "", digest: { team, date }, mentions,
      facts: { lines: mine.map((l) => `${l.who} · ${String(l.at).slice(11, 16)} · ${l.what}`) } });
  }
  return { schema: SCHEMA, kind: "workstream", date, workstream, title: "", standfirst: "", author, digests, sections, rules: RULES,
    ...(missing.length ? { missing: `No digest yet today from: ${missing.join(", ")}. Wait for them, or write without them and say so.` } : {}),
    ...(sections.length ? {} : { empty: "No team digest names this workstream today: there's no edition to write." }) };
}

const DRAFT_ONLY = ["rules", "previous", "empty", "missing", "notes"];
/** A finished draft as the file Studio reads: the draft-only notes removed (facts carry row ids, which no person should read). */
export function finish(draft, { revision, writtenAt }) {
  const out = Object.fromEntries(Object.entries(draft).filter(([k]) => !DRAFT_ONLY.includes(k)));
  const strip = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== "facts"));
  if (out.lines) out.lines = out.lines.map(strip);
  if (out.sections) out.sections = out.sections.map(strip).map((s) => Object.fromEntries(Object.entries(s).filter(([, v]) => v !== "")));
  for (const k of ["standfirst", "title"]) if (out[k] === "") delete out[k];
  return { schema: SCHEMA, id: `${out.date}-r${revision}`, date: out.date, revision, ...out, writtenAt: out.writtenAt || writtenAt };
}

/**
 * Links a sentence doesn't mark. Studio shows a link only where the text marks it with [words](mention:N), so an unmarked link is lost to
 * the reader, and with it the drill-down to the work. Returns one plain reason per line or story that leaves a link out, or [].
 */
export function unmarked(draft) {
  const why = [];
  const check = (where, texts, links) => {
    const used = new Set(texts.flatMap((t) => [...String(t ?? "").matchAll(/\]\(mention:(\d{1,3})\)/g)].map((m) => Number(m[1]))));
    const miss = (links ?? []).map((l, i) => [l, i + 1]).filter(([, n]) => !used.has(n));
    if (miss.length) why.push(`${where} doesn't mark ${miss.map(([l, n]) => `${l.text || l.kind} (mention:${n})`).join(", ")}: put it in the words, like [${miss[0][0].text || "the change"}](mention:${miss[0][1]}).`);
  };
  (draft.lines ?? []).forEach((l, i) => check(`Line ${i + 1} (${l.who})`, [l.what], l.links));
  (draft.sections ?? []).forEach((s, i) => check(`Story ${i + 1} (${s.headline ?? s.id})`, [s.headline, s.done, s.next, s.atRisk], s.mentions));
  return why;
}

/** Write the next revision of a day into dir; never over a published file. Returns { file } or { invalid } (nothing written). */
export function writeNext(dir, draft, { studio, now = () => new Date() }) {
  const lost = unmarked(draft); if (lost.length) return { invalid: lost };
  const next = Math.max(0, ...revisions(dir, draft.date)) + 1;
  const doc = finish(draft, { revision: next, writtenAt: now().toISOString().replace(/\.\d{3}Z$/, "Z") });
  const name = `${doc.id}.json`, raw = JSON.stringify(doc, null, 2) + "\n";
  // An older Studio version without team digests checks a team digest against the daily edition's rules and answers with errors that don't say why.
  // Its validator names the kinds it knows (EDITION_KINDS); one that doesn't know this kind gets one plain line instead.
  if (studio && !(Array.isArray(studio.EDITION_KINDS) && studio.EDITION_KINDS.includes(doc.kind)))
    return { invalid: [`This Studio is older than team digests and workstream editions, so it can't show a ${doc.kind === "team" ? "team digest" : "workstream edition"}. Update its Studio UI, then write again. Nothing was written.`] };
  if (studio) { const got = studio.parseEdition(raw, name); if (got.invalid) return { invalid: got.invalid }; }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), raw, { flag: "wx" });
  return { file: path.join(dir, name), checked: !!studio };
}

// ---- a team: its pod, and its rig and machine when it isn't the writer's own --------------------------------------------------
/** How a command names a team: --pod, then --rig and --host for another rig's team (draft post, setup). @param {{ pod: string, rig?: string | null, host?: string | null }} t */
export const teamFlags = (t) => `--pod ${t.pod}${t.rig ? ` --rig ${t.rig}` : ""}${t.host ? ` --host ${t.host}` : ""}`;
/** The team a reminder's command names, { kind: "post" | "team", pod, rig, host }, else null. Other flags (--folder) are passed over. */
export function teamOfSpec(spec) {
  const m = /digests\.mjs draft (post|team)((?: --[\w-]+ [^\s,"\\]+)+)/.exec(String(spec ?? ""));
  if (!m) return null;
  /** @type {Record<string, string>} */
  const f = {}; for (const [, k, v] of m[2].matchAll(/ --([\w-]+) ([^\s,"\\]+)/g)) if (!(k in f)) f[k] = v;
  return f.pod ? { kind: m[1], pod: f.pod, rig: f.rig ?? null, host: f.host ?? null } : null;
}
/** The same team: pod, rig and machine alike (a team of the writer's own rig names neither). */
export const sameTeam = (a, b) => !!a && !!b && a.pod === b.pod && (a.rig ?? null) === (b.rig ?? null) && (a.host ?? null) === (b.host ?? null);
/** A team's post id, which keys its posts, its versions and its daily window, and names its reminder's spec file. Every team is named
 * by its rig and pod (and its machine when it's on another), so two rigs with a pod of the same name never share a post, a window or a
 * reminder: <rig>--<pod>, <host>--<rig>--<pod>, a whole rig <rig>---rig (or <host>--<rig>---rig). A part that isn't already in a post
 * id's letters (lower case, digits, single dashes), or an id over 64 characters, is written as its readable slug, "----" and a hash of
 * the whole name, so no two teams share an id. A team whose rig isn't known keeps its pod alone (the id from before rigs were named). */
export function teamIdOf(t) {
  const clean = (/** @type {unknown} */ x) => typeof x === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(x);
  if (!t?.rig) return slugOf(t?.pod) ?? "team";
  const whole = t.pod === WHOLE_RIG, parts = [...(t.host ? [t.host] : []), t.rig, ...(whole ? [] : [t.pod])];
  const plain = parts.join("--") + (whole ? "---rig" : "");
  if (parts.every(clean) && plain.length <= 64) return plain;
  const hash = createHash("sha256").update(JSON.stringify([t.host ?? null, t.rig, t.pod])).digest("hex").slice(0, 8);
  return `${(slugOf(parts.join("-")) ?? "team").slice(0, 52).replace(/-+$/, "")}----${hash}`;
}
/** The ids a team's posts had before every team was named by its rig: its pod alone for a team of the writer's own rig (`own`: the rig
 * is the reader's or its lead's), and <host>-<rig>-<pod> or <host>-rig-<rig> for another rig's. A post under one still counts as the
 * team's (its window, its versions) where it's really the team's: a bare pod's only when its writer is in the team's rig. */
export function legacyIdsOf(t, { own = false } = {}) {
  const out = [];
  if (t?.rig && !own) out.push(slugOf(t.pod === WHOLE_RIG ? [t.host, "rig", t.rig].filter(Boolean).join("-") : [t.host, t.rig, t.pod].filter(Boolean).join("-")));
  if (own && t?.pod !== WHOLE_RIG) out.push(slugOf(t?.pod));
  return out.filter((x) => typeof x === "string" && x && x !== teamIdOf(t));
}
/** legacyIdsOf as unpostedSince takes them: each old id with the rig its writer must be in (a bare pod's), or null (one that names it). */
export const legacyOf = (/** @type {any} */ t, own = false) => legacyIdsOf(t, { own }).map((id) => ({ id, rig: own ? t?.rig ?? null : null }));
/** Whether a post is this team's: its id, or an old id of the team's (a bare pod's only when its writer is in the team's rig). */
export const isTeams = (/** @type {any} */ x, /** @type {string} */ id, /** @type {{ id: string, rig: string | null }[]} */ legacy = []) =>
  x?.slug === id || legacy.some((l) => l.id === x?.slug && (l.rig == null || rigOfSession(x?.author) === l.rig));
/** Whether another rig on this machine has a team (a daily post reminder) of this team's pod name. `teams`: postingTeams' answer;
 *  `rigOf`: a team's rig as the caller reads it. */
export const sharedPod = (/** @type {any[] | null} */ teams, /** @type {any} */ t, /** @type {(x: any) => string | null} */ rigOf) =>
  (teams ?? []).some((x) => !x.host && x.pod === t.pod && x.pod !== WHOLE_RIG && rigOf(x) && rigOf(x) !== rigOf(t));
/** A team's name on a page when its rig's graph isn't on this machine: its pod and rig. */
export const teamWords = (t) => (t.pod === WHOLE_RIG ? String(t.rig ?? "this rig") : t.rig ? `${t.pod} (${t.rig})` : t.pod);
/** A whole rig as one team (`--rig <rig> --pod @rig`): every pod of that rig, one daily post for the rig. "@" is never in a pod's name. */
export const WHOLE_RIG = "@rig";
/** The most items a whole rig's draft lists (the rest are counted). */
export const WHOLE_RIG_LINES = 40;
/** A seat's rig, from its address (<member>@<rig>). @param {unknown} session */
export const rigOfSession = (session) => { const s = String(session ?? ""); const i = s.lastIndexOf("@"); return i > 0 ? s.slice(i + 1) : null; };
/** run, with every read but whoami going to `host` (rig's own --host). */
export const runOn = (run, host) => (host ? (/** @type {string[]} */ args, /** @type {any} */ env) => run(args[0] === "whoami" ? args : [...args, "--host", host], env) : run);
/** A path as one shell word: as it is when it has nothing a shell reads, else in single quotes. */
export const shellWord = (/** @type {string} */ p) => (/^[\w@%+=:,./-]+$/.test(String(p)) ? String(p) : `'${String(p).replace(/'/g, "'\\''")}'`);
/** A rig's name or a machine's id as `rig ps` takes them (--rig, --host). */
export const NAMED = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

// ---- setup: who writes, and the daily reminder --------------------------------------------------------------------------------
/** The reminder spec and the exact `rig watchdog register` command for one writer. */
export function reminder({ kind, name, lead, me, folder, specDir, interval = 86400, team = null, config = null }) {
  // config: the Studio config setup was told (--config). Every command the reminder names carries it, so a machine running more than one
  // Studio still reaches the right one when the reminder fires, with nothing in the seat's environment.
  const S = `node ${SKILL_DIR}/scripts/digests.mjs`, f = folder ? ` --folder ${folder}` : "", g = config ? ` --config ${shellWord(config)}` : "";
  // A post for another rig's team names it whole (--rig, --host), so its reminder and its post are that team's, never a same-named pod's.
  const t = kind === "post" && team?.rig ? team : null;
  const cmd = (kind === "post" ? `${S} draft post ${teamFlags(t ?? { pod: name })}${f}` : kind === "team" ? `${S} draft team --pod ${name}${f}`
    : kind === "journal" ? `${S} draft journal ${name}` : kind === "front-page" ? `${S} draft front-page${name ? ` --tz ${name}` : ""}` : `${S} draft edition ${name}${f}`) + g;
  const message = kind === "post"
    ? `Write today's post for ${t ? teamWords(t) : name} in the Press (digests skill): ${cmd}, write each line's sentence from its facts and a title, then ${S} write post <your draft>${g}.`
    : kind === "team" ? `Write today's team digest for ${name} (digests skill): ${cmd}, write each line's sentence from its facts, then ${S} write team <your draft>${g}.`
    : kind === "journal" ? `Write today's ${name} journal in the Press (digests skill): ${cmd} gives your notes; write the page, then ${S} write journal <your page>${g}.`
    : kind === "front-page" ? `Write today's front page in the Press (digests skill). Run ${cmd}, then write the page in your own words from the draft: the 24 hours since yesterday morning, ${hhmm(FRONT_AT)} to ${hhmm(FRONT_AT)} ${zoneWords(name)}, up to when you run it. If the draft says nothing happened, write the short quiet-day page (the skill says how): a morning with no page reads as broken. Then ${S} write front-page <your page>${g}.`
    : `Write today's ${name} edition from its teams' digests (digests skill): ${cmd}, write the stories, then ${S} write edition <your draft>${g}.`;
  // One file in specDir whatever the name holds: a time zone is Area/City, and its "/" made a folder that --register couldn't write.
  // A post's file is named by its team's id, rig and pod (its lead's rig for the writer's own team), so two rigs' same-named pods
  // never write one file.
  const own = kind === "post" && !t ? rigOfSession(lead) : null;
  const spec = path.join(specDir, `${kind}-${String(t ? teamIdOf(t) : own ? teamIdOf({ pod: name, rig: own }) : name || "location").replace(/[^\w.-]+/g, "-")}.yaml`);
  const yaml = `policy: periodic-reminder\ntarget:\n  session: ${lead}\nmessage: ${JSON.stringify(message)}\n`;
  const args = ["watchdog", "register", "--spec", spec, "--policy", "periodic-reminder", "--target-session", lead, "--interval-seconds", String(interval), "--registered-by", me || lead, "--json"];
  return { spec, yaml, args, command: `rig ${args.join(" ")}` };
}

/**
 * A pod's active daily reminders for its lead, by the command their spec names: { post: [jobIds], team: [jobIds] }, or null when the
 * watchdog list can't be read (then nothing is registered or stopped: a duplicate reminder nags twice a day, a missing one is repaired
 * by the lead's own duties line). `draft team` is the reminder older Studio versions used.
 */
export function podReminders(run, { pod, lead, rig = null, host = null }) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return null; }
  if (!Array.isArray(jobs)) return null;
  const want = { pod, rig, host }, out = { post: [], team: [] };
  const re = { exec: (/** @type {string} */ spec) => { const t = teamOfSpec(spec); return t && sameTeam(t, want) ? [null, t.kind] : null; } };
  for (const j of jobs) {
    if (j?.policy !== "periodic-reminder" || j?.targetSession !== lead || j?.state !== "active") continue;
    let spec = typeof j.specYaml === "string" ? j.specYaml : null;
    if (spec === null) { try { const sj = run(["watchdog", "show", String(j.jobId), "--json"]); spec = String((sj?.job ?? sj)?.specYaml ?? ""); } catch { return null; } }
    const m = re.exec(spec); if (m) out[m[1]].push(j.jobId);
  }
  return out;
}

/** Matches a spec whose reminder names this workstream's journal (`draft journal <id>`, never a longer id). */
const journalSpec = (/** @type {string} */ workstream) => new RegExp(`digests\\.mjs draft journal ${String(workstream).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w.-])`);

/** A workstream's active journal reminders for its lead: [jobIds], or null when the watchdog list can't be read (then nothing is registered).
 *  config: the Studio config setup was told (--config). A reminder that names another --config is another Studio's on this machine, so it
 *  doesn't count; one with no --config, or with this one, does. */
export function journalReminders(run, { workstream, lead, config = null }) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return null; }
  if (!Array.isArray(jobs)) return null;
  const re = journalSpec(workstream), out = [];
  // The token is matched in the message as the seat reads it: a double-quoted message (reminder writes it as a JSON string, where a
  // path's "\" is "\\") is decoded first; a block scalar or plain text an operator wrote holds the path as written.
  const word = config ? shellWord(config) : "";
  const mine = config ? new RegExp(`--config ${word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![^\\s,."]|\\.[^\\s"])`) : null;
  const messageOf = (/** @type {string} */ spec) => {
    const q = /^message:[ \t]*("(?:[^"\\\n]|\\.)*")[ \t]*(?:#.*)?$/m.exec(spec);
    if (q) { try { return String(JSON.parse(q[1])); } catch { /* not a JSON string: read the spec as it is */ } }
    return spec;
  };
  const ofThisStudio = (/** @type {string} */ spec) => { const m = messageOf(spec); return !mine || !/--config\s/.test(m) || mine.test(m); };
  for (const j of jobs) {
    if (j?.policy !== "periodic-reminder" || j?.targetSession !== lead || j?.state !== "active") continue;
    let spec = typeof j.specYaml === "string" ? j.specYaml : null;
    if (spec === null) { try { const sj = run(["watchdog", "show", String(j.jobId), "--json"]); spec = String((sj?.job ?? sj)?.specYaml ?? ""); } catch { return null; } }
    if (re.test(spec) && ofThisStudio(spec)) out.push(j.jobId);
  }
  return out;
}

/** The teams that write a daily post: those named by an active post reminder (`draft post --pod <pod>`, with --rig and --host for another
 *  rig's team), whoever it reminds, in a stable order: [{ pod, rig, host }]. null when the reminders can't be read. Pods with seats but no
 *  post reminder (housekeeping, say) aren't teams here. */
export function postingTeams(run) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return null; }
  if (!Array.isArray(jobs)) return null;
  const teams = [];
  for (const j of jobs) {
    if (j?.policy !== "periodic-reminder" || j?.state !== "active") continue;
    let spec = typeof j.specYaml === "string" ? j.specYaml : null;
    if (spec === null) { try { const sj = run(["watchdog", "show", String(j.jobId), "--json"]); spec = String((sj?.job ?? sj)?.specYaml ?? ""); } catch { return null; } }
    const t = teamOfSpec(spec);
    // A reminder that names no rig is its reminded seat's own team: its pod is in THAT seat's rig (its address), which is the reader's
    // rig only when they're the same rig. readRig is where its seats are read; the team's id stays as the poster writes it.
    const readRig = t?.rig ?? rigOfSession(j.targetSession);
    if (t?.kind === "post" && !teams.some((x) => sameTeam(x, t) && (x.readRig ?? null) === (readRig ?? null))) teams.push({ pod: t.pod, rig: t.rig, host: t.host, readRig });
  }
  return teams.sort((a, b) => teamIdOf(a).localeCompare(teamIdOf(b)) || String(a.readRig ?? "").localeCompare(String(b.readRig ?? "")));
}
/** The pods that write a daily post (postingTeams' pods), sorted; null when the reminders can't be read. */
export function postingPods(run) {
  const t = postingTeams(run);
  return t ? [...new Set(t.map((x) => x.pod))].sort() : null;
}

/**
 * The work each team finished after its last daily post, for the front page: no post tells it yet. For every team that writes a daily
 * post, the same draft a post gets (draftTeam), over (its last daily post's edge, until], never earlier than `from` (the band's start: an
 * earlier page told what came before). Returns { sinceLastPost: [{ team, label, since, lines }] (teams with lines only), couldnt: [what
 * couldn't be read] }. A team whose work can't be read, and a team that posted daily this week but whose reminder isn't running now (its
 * post won't come), are named in couldnt: neither is a quiet day. `records` is where the daily posts' records are (dailyRecordsOf).
 * Another rig's team (--rig, --host on its reminder) is read where it is; a team on another machine links nothing into this Studio.
 * @param {(rigId: string | null, pod: string) => Promise<string | null>} [label] the team's name as people know it
 */
export async function unpostedWork(run, { pressDir, press, from, until, timeZone, records = null, registry = null, places = null, label = async () => null }) {
  const teams = postingTeams(run);
  if (!teams) return { sinceLastPost: [], couldnt: ["which teams write a daily post (their reminders)"] };
  // Each rig's pods, read once: the writer's own (no rig named), another here (--rig), or one on another machine (--host).
  const rigs = new Map();
  // The reader's own rig, by name: a bare `rig ps --nodes` reads only the calling seat's rig, and outside a seat it has no target at all.
  let myRig = null; try { myRig = run(["whoami", "--json"])?.identity?.rigName ?? null; } catch { myRig = null; }
  /** Where a team's seats are read: its own rig named in its reminder, else its reminded seat's rig, else this reader's. */
  const rigOf = (t) => t.rig ?? t.readRig ?? myRig ?? null;
  // A rig's seats are read again once when the first read gets no answer (a busy machine's daemon can miss one call), so a passing
  // timeout never costs the page a whole rig.
  // Why a rig's seats couldn't be read, kept with it, so the page's "couldn't read" line says why.
  const causes = new Map();
  const podsFor = (t) => { const r = rigOf(t), k = `${t.host ?? ""}\0${r ?? ""}`; if (!rigs.has(k)) { let v = null;
    for (let i = 0; i < 2 && !v; i++) { try { v = podsOf(runOn(run, t.host), r); } catch (e) { v = null; causes.set(k, causeOf(e)); } } rigs.set(k, v); } return rigs.get(k); };
  const causeFor = (t) => { const c = causes.get(`${t.host ?? ""}\0${rigOf(t) ?? ""}`); return c ? ` (${c})` : ""; };
  // This machine's work since the band's start, read once for every team here (each team's own window is within it): one read for the
  // page, never one per team. A full page or no answer leaves each team to its own reads.
  let shared;
  let wholePage = false;   // the read answered a whole page: there's more than one read holds
  const local = () => { if (shared === undefined) { shared = null;
    try { const all = list(run(["queue", "list", "-a", "-A", "--updated-since", new Date(from).toISOString(), "--limit", String(BATCH_LIMIT), "--json"]), "items", "rows"); if (all.length < BATCH_LIMIT) shared = all; else wholePage = true; } catch { shared = null; } }
    return shared; };
  const sinceLastPost = [], couldnt = [];
  // A team's name in a line: with its rig when that isn't the reader's own.
  const nameOf = (t) => (t.rig ? teamWords(t) : myRig && rigOf(t) && rigOf(t) !== myRig ? `${t.pod} (${rigOf(t)})` : t.pod);
  // The writer's own rig unread: its teams are named once together; another rig's teams are still read where they are.
  const own = teams.filter((t) => !t.rig && rigOf(t) === (myRig ?? null)), ownUnread = own.length > 0 && !podsFor({});
  if (ownUnread) couldnt.push(`the work of ${own.map(nameOf).join(", ")} since their last post${causeFor({})}`);
  for (const t of teams) {
    if (ownUnread && own.includes(t)) continue;
    const all = podsFor(t);
    if (!all) { couldnt.push(`the work of ${nameOf(t)} since its last post${causeFor(t)}`); continue; }
    const seats = t.pod === WHOLE_RIG ? [...all.values()].flatMap((x) => x.seats) : all.get(t.pod)?.seats ?? [];
    if (!seats.length) { couldnt.push(`the work of ${nameOf(t)} (no seats found)`); continue; }
    const tq = { ...t, rig: rigOf(t) }, id = teamIdOf(tq);
    // No previous post: the band's start (a 25-hour day's band starts an hour before the last 24 hours do).
    const u = unpostedSince(pressDir, { team: id, now: until, timeZone, records, legacy: legacyOf(tq, !t.rig) }, press), since = u.from === "day" ? from : Math.max(u.since, from);
    if (since >= until) continue;
    let d; try { d = draftTeam(runOn(run, t.host), { pod: t.pod === WHOLE_RIG ? String(t.rig) : t.pod, ...(t.pod === WHOLE_RIG ? { brief: WHOLE_RIG_LINES } : {}), since, until, seats, registry, ...(t.host ? { remote: true } : { places, prefetched: local() }) }); }
    catch { couldnt.push(`the work of ${nameOf(t)} since its last post`); continue; }
    if (d.unread?.length === seats.length) { couldnt.push(`the work of ${nameOf(t)} since its last post`); continue; }
    if (d.unread?.length) couldnt.push(`part of the work of ${nameOf(t)} since its last post (${d.unread.join(", ")})`);
    // Another rig here has a team of this pod name: this one's label says which ("dev (starter)"), so the two read apart on the page.
    const sameName = !t.host && t.pod !== WHOLE_RIG && sharedPod(teams, t, rigOf);
    const said = async () => { const l = await label(all.get(t.pod)?.rigId ?? null, t.pod); return sameName ? `${l ?? t.pod} (${rigOf(t)})` : l; };
    if (d.lines.length) sinceLastPost.push({ team: id, label: t.host || t.pod === WHOLE_RIG ? teamWords(t) : await said(), since: new Date(since).toISOString(), lines: d.lines, ...(d.notes ? { notes: d.notes } : {}) });
  }
  // Every other team in the writer's own rig: a team with no daily post still did work the page should tell (an Operator's or a
  // queue worker's work otherwise never reached the page). Its lines are its work in the band, under its own name.
  // A team that names no rig is read in its reminded seat's rig: the writer's own, unless that seat's rig is known to be another.
  const covered = new Set(teams.filter((t) => !t.host && (t.rig ? t.rig === myRig : myRig == null || rigOf(t) === myRig)).map((t) => t.pod));
  const ownPods = ownUnread || covered.has(WHOLE_RIG) ? null : podsFor({});
  for (const [pod, p] of ownPods ?? []) {
    if (covered.has(pod) || !p.seats.length) continue;
    let d; try { d = draftTeam(run, { pod, since: from, until, seats: p.seats, registry, places, prefetched: local() }); } catch { couldnt.push(`the work of ${pod}`); continue; }
    if (d.unread?.length === p.seats.length) { couldnt.push(`the work of ${pod}`); continue; }
    if (d.unread?.length) couldnt.push(`part of the work of ${pod} (${d.unread.join(", ")})`);
    if (d.lines.length) sinceLastPost.push({ team: teamIdOf({ pod, rig: myRig }), label: await label(p.rigId ?? null, pod), since: new Date(from).toISOString(), noPost: true, lines: d.lines, ...(d.notes ? { notes: d.notes } : {}) });
  }
  // Every other rig on this machine whose seats finished or moved work in the band (the one read above shows which): a rig with no daily
  // post (another rig beside the kernel) did work the band's figures count, so its teams are told too, each under its pod and rig. A
  // rig some team already posts for, whole or by pod, keeps its posts; only its other pods are read. Without that read, none is guessed.
  const rows = local();
  // More of this machine's work changed than one read holds: the band's figures can count rigs this page can't find, so it says so. (A
  // Core that can't answer the read at all is the per-seat way: there the band has no figures either, so the two agree, and nothing's said.)
  if (rows === null && wholePage) couldnt.push("the work in other rigs on this machine");
  const otherRigs = [...new Set((rows ?? []).filter((r) => typeof r?.destinationSession === "string" && !systemRow(r) && inWindow(r.tsUpdated, from, until))
    .map((r) => rigOfSession(r.destinationSession)).filter((r) => r && NAMED.test(r) && r !== myRig && r !== "external"))].sort();
  for (const rig of otherRigs) {
    const posted = teams.filter((t) => !t.host && rigOf(t) === rig);
    if (posted.some((t) => t.pod === WHOLE_RIG)) continue;
    const pods = podsFor({ rig });
    if (!pods) { couldnt.push(`the work in ${rig}`); continue; }
    for (const [pod, p] of pods) {
      if (posted.some((t) => t.pod === pod) || !p.seats.length) continue;
      const name = teamWords({ pod, rig });
      let d; try { d = draftTeam(run, { pod, since: from, until, seats: p.seats, registry, places, prefetched: rows }); } catch { couldnt.push(`the work of ${name}`); continue; }
      if (d.unread?.length === p.seats.length) { couldnt.push(`the work of ${name}`); continue; }
      if (d.unread?.length) couldnt.push(`part of the work of ${name} (${d.unread.join(", ")})`);
      if (d.lines.length) sinceLastPost.push({ team: teamIdOf({ pod, rig }), label: (await label(p.rigId ?? null, pod)) ?? name, since: new Date(from).toISOString(), noPost: true, lines: d.lines, ...(d.notes ? { notes: d.notes } : {}) });
    }
  }
  // A record is a posting team's by the same rule as its window (isTeams): its id, or an old id (from before every id named its rig) whose
  // post was written in the team's rig. So another rig's running reminder never stands in for this rig's stopped one, and another rig's
  // old post under the bare pod name is never read as this rig's.
  const writers = new Map();
  const asPost = (/** @type {any} */ r) => { if (!writers.has(r.post)) writers.set(r.post, postAuthor(pressDir, r.post, press)); return { slug: r.team, author: writers.get(r.post) }; };
  const posting = teams.map((t) => { const tq = { ...t, rig: rigOf(t) }; return { id: teamIdOf(tq), legacy: legacyOf(tq, !t.rig) }; });
  const stopped = dailyPosts(pressDir, { since: until - 7 * DAY * 1000, until, records }).filter((r) => !posting.some((x) => isTeams(asPost(r), x.id, x.legacy)));
  for (const [pod, p] of podsFor({}) ?? []) {
    const here = { pod, rig: myRig }, id = teamIdOf(here), legacy = legacyOf(here, true);
    if (p.seats.length && stopped.some((r) => isTeams(asPost(r), id, legacy))) couldnt.push(`${pod}'s next daily post (its reminder isn't running)`);
  }
  // sharedUnread: that read failed (not a whole page): the front page names it when the band's own figures were read, so the two agree.
  return { sinceLastPost, couldnt, ...(rows === null && !wholePage ? { sharedUnread: true } : {}) };
}
// A team on another machine is in this Studio's workstreams by the same rule (a workstream is the reader's theme, across machines): its
// rig, its team, its rows' tags. Its links still stay words (they'd open nothing here).

// ---- the front page as a default duty -----------------------------------------------------------------------------------------
// Every team gets its front page with no extra setup step: the duty is installed and kept by this skill, which reaches fresh and running
// teams alike. OpenRig's reminders have no time of day, so registration and each firing set the interval to the next 07:00 in the
// owner's time zone (rig watchdog update). One per location: any active front-page reminder, whoever it targets, is the duty.
const DAY = 86400;
/** A time zone as a person says it: "Pacific Time", else the zone's own name. */
export function zoneWords(tz) {
  try { return new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "longGeneric" }).formatToParts(new Date()).find((p) => p.type === "timeZoneName")?.value || tz; } catch { return tz; }
}
/**
 * Seconds from `now` to the next hh:mm (the front page's 07:00 by default) in the zone `tz` (strictly more than a minute ahead), daylight saving included: the offset is read at
 * the local time itself, and the next day is the next calendar date, never now + 24 h (which skips a date in the hour before spring-forward).
 */
export function secondsToLocal(tz, now = Date.now(), hh = FRONT_AT.hh, mm = FRONT_AT.mm) {
  const day = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
  const offMin = (t) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(t)).map((x) => [x.type, x.value])); return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t) / 60000; };
  const hm = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  const at = (d) => {
    const g = Date.parse(`${d}T${hm}:00Z`);
    const guess = g - offMin(g) * 60000;
    // A clock change can fall between hh:mm UTC and the owner's hh:mm.
    return g - offMin(guess) * 60000;
  };
  const next = (d) => { const [y, m, dd] = d.split("-").map(Number); return new Date(Date.UTC(y, m - 1, dd + 1)).toISOString().slice(0, 10); };
  const today = day(now);
  let t = at(today);
  if (t <= now + 60000) t = at(next(today));
  return Math.round((t - now) / 1000);
}
/** The Press's times (press-pieces.mjs PRESS_TIMES): posts at 05:00, journals at 06:00, the front page at 07:00, in the owner's zone. */
export const POST_AT = PRESS_TIMES.post, JOURNAL_AT = PRESS_TIMES.journal, FRONT_AT = PRESS_TIMES.front;
/** "07:00" for a time of day. */
export const hhmm = (/** @type {{ hh: number, mm: number }} */ t) => `${String(t.hh).padStart(2, "0")}:${String(t.mm).padStart(2, "0")}`;
/** Seconds to the next front-page time (07:00) in the owner's zone. */
export const secondsToFront = (/** @type {string} */ tz, now = Date.now()) => secondsToLocal(tz, now, FRONT_AT.hh, FRONT_AT.mm);
/** The location's active front-page reminders ([{ jobId, target, interval }]), or null when the watchdog list can't be read. */
export function frontPageReminders(run) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return null; }
  if (!Array.isArray(jobs)) return null;
  return jobs.filter((j) => j?.policy === "periodic-reminder" && j?.state === "active" && /digests\.mjs draft front-page(?![\w.-])/.test(String(j.specYaml ?? "")))
    .map((j) => ({ jobId: j.jobId, target: j.targetSession, interval: Number(j.intervalSeconds) || null, fired: !!j.lastFireAt, lastFireAt: j.lastFireAt,
      // The zone this reminder was set for (its own `draft front-page --tz <zone>`), null for one registered without (e.g. by hand), and what
      // rig watchdog update measures a new interval from: the last evaluation, else the registration.
      zone: /digests\.mjs draft front-page --tz ([A-Za-z0-9_+\-\/]+)/.exec(String(j.specYaml ?? ""))?.[1] ?? null,
      base: j.lastEvaluationAt ?? j.registeredAt ?? j.lastFireAt ?? null }));
}
/**
 * The team's saved zone changed (an owner's deliberate change, applied on this machine): the one front-page reminder set for another zone is
 * re-timed in place to the next front-page time in `tz` and its spec names `tz`, so its band and its timing follow the saved setting. Never a second
 * job; a reminder with no zone of its own (registered by hand) is left as it is. update(jobId, intervalSeconds, specPath) runs rig.
 */
export function rezoneFrontPage({ have, update, lead, me, tz, specDir, now = Date.now(), config = null }) {
  const changed = [];
  for (const h of have) {
    const base = Date.parse(h.base);
    if (!h.zone || h.zone === tz || !Number.isFinite(base)) continue;
    const due = now + secondsToFront(tz, now) * 1000;
    const r = reminder({ kind: "front-page", name: tz, lead: h.target || lead, me, specDir, config });
    fs.mkdirSync(specDir, { recursive: true }); fs.writeFileSync(r.spec, r.yaml);
    update(h.jobId, Math.max(60, Math.round((due - base) / 1000)), r.spec);
    changed.push(h.jobId);
  }
  return changed;
}
/** The words when the duty is added. */
export const DUTY_WORDS = (/** @type {string} */ tz) => `Your team's daily front page is now set up: the reminder comes at ${hhmm(FRONT_AT)} ${zoneWords(tz)} each morning.`;
/** The words when a saved zone change moved the duty. */
export const REZONE_WORDS = (/** @type {string} */ tz) => `Your team's daily front page now starts at ${hhmm(FRONT_AT)} ${zoneWords(tz)} each morning.`;
/**
 * Make sure the location has its one front-page duty: kept when one is active (never a second), else registered for `lead`, due at the
 * next front-page time in `tz`. { kept: [ids] } | { added: jobId, words } | { unread: true }. `register(args)` runs rig with the given args.
 */
export function ensureFrontPage({ run, register, update = null, lead, me, tz, specDir, now = Date.now(), config = null }) {
  const have = frontPageReminders(run);
  if (!have) return { unread: true };
  if (have.length) {
    const rezoned = update ? rezoneFrontPage({ have, update, lead, me, tz, specDir, now, config }) : [];
    return { kept: have.map((h) => h.jobId), ...(rezoned.length ? { rezoned, words: REZONE_WORDS(tz) } : {}) };
  }
  const r = reminder({ kind: "front-page", name: tz, lead, me, specDir, interval: secondsToFront(tz, now), config });
  fs.mkdirSync(specDir, { recursive: true }); fs.writeFileSync(r.spec, r.yaml);
  const out = register(r.args);
  return { added: out?.jobId ?? out?.job?.jobId ?? null, words: DUTY_WORDS(tz) };
}
/** The environment a registration runs under for a registrar that isn't a seat: Core records the CLI's caller (OPENRIG_SESSION_NAME) ahead
 *  of --registered-by, so the child runs as that name, without the calling seat's node or occupant identity. */
export function registrarEnv(registrar, env = process.env) {
  const out = { ...env };
  for (const k of ["OPENRIG_NODE_ID", "RIGGED_NODE_ID", "RIGGED_SESSION_NAME", "OPENRIG_OCCUPANT_GENERATION"]) delete out[k];
  out.OPENRIG_SESSION_NAME = registrar;
  return out;
}
/** Who owns this pod's standing post reminder when that owner isn't a seat (an installer's duty: no occupant generation, so a lead handover
 *  never stops it), else null. Anything unreadable is null: the caller then registers as itself, as before. */
export function standingRegistrar(run, { pod, lead, rig = null, host = null }) {
  try {
    const d = run(["watchdog", "list", "--json", "--full"]), jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? []);
    const re = { test: (/** @type {string} */ spec) => { const t = teamOfSpec(spec); return !!t && t.kind === "post" && sameTeam(t, { pod, rig, host }); } };
    for (const j of jobs) {
      if (j?.policy !== "periodic-reminder" || j?.targetSession !== lead || j?.state !== "active" || !re.test(String(j.specYaml ?? ""))) continue;
      const full = "registeredBySession" in j && "registeredByGeneration" in j ? j : (run(["watchdog", "show", String(j.jobId), "--json"])?.job ?? {});
      const by = full.registeredBySession;
      if (typeof by === "string" && by && by !== lead && !full.registeredByGeneration) return by;
    }
  } catch { /* unreadable: register as the caller */ }
  return null;
}
/** draft post's part: when the pod's lead drafts its post on a Studio with the Press, the location's front-page duty is made sure of.
 *  A missing front page is registered by whoever owns the team's standing post when that isn't a seat (an installer), so a handover of the
 *  lead never stops it; otherwise by the lead, as a team that set its own Press up has it. The words when it was just added,
 *  else null. Never a stop: the post never waits on the duty. `config`: the Studio config draft post was run with (--config), so the
 *  front page it registers or moves reaches the same Studio. */
export function postFrontPage({ press, pod, run, register, registerAs = null, update = null, tz, saved = null, specDir, now = Date.now(), config = null }) {
  if (!press || !pod?.me || pod.me !== leadOf(pod)) return null;
  try {
    const owner = registerAs ? standingRegistrar(run, { pod: pod.pod, lead: pod.me }) : null;
    // A reminder moves only to a SAVED zone (`saved`: --tz or Studio's owner zone), never to this machine's own.
    const got = ensureFrontPage({ run, register: owner ? (args) => registerAs(owner, args) : register, update: saved ? update : null, lead: pod.me, me: owner ?? pod.me, tz: saved ?? tz, specDir, now, config });
    return got.words ?? null;
  } catch { return null; }
}

/** After each firing, keep the next front-page time (07:00) in the owner's zone (23/25 hours across a clock change, otherwise a day). */
export function settleFrontPage({ run, update, lead, tz = Intl.DateTimeFormat().resolvedOptions().timeZone }) {
  // The watchdog measures its interval from the last evaluation. Never move a job before its first firing.
  const changed = [];
  for (const h of frontPageReminders(run) ?? []) {
    const at = Date.parse(h.lastFireAt);
    if (h.target !== lead || !h.fired || !Number.isFinite(at)) continue;
    const interval = secondsToFront(tz, at);
    if (h.interval === interval) continue;
    update(h.jobId, interval);
    changed.push(h.jobId);
  }
  return changed;
}

/** Seconds to the next journal time (06:00) in the owner's zone: a journal reminder's first due (Studio's Press duties look for this
 *  skill's journalDue). */
export const journalDue = (/** @type {string} */ tz, now = Date.now()) => secondsToLocal(tz, now, JOURNAL_AT.hh, JOURNAL_AT.mm);
/** The next daily time, measured from this job's base. */
function dailyDue(tz, now, base, { hh, mm }) {
  let due = now + secondsToLocal(tz, now, hh, mm) * 1000;
  // After a zone change, today's draft may run just before the new time: a same-day due would then repeat through the day,
  // so it goes to the following local day. A late-evening settle keeps tomorrow's time, however soon it is.
  if (dayIn(tz, new Date(due)) === dayIn(tz, new Date(base))) due += secondsToLocal(tz, due, hh, mm) * 1000;
  return due;
}
/**
 * Keep this workstream's journal reminder for this lead at the next journal time (06:00) in the owner's zone, measured as rig watchdog update measures
 * (from its last evaluation, else its registration), as settlePost does for a post. If that falls on the same local day as the base, use the following
 * local day's journal time instead, so a zone change doesn't leave a reminder repeating through the day. update(jobId, intervalSeconds) runs rig.
 */
export function settleJournal({ run, update, workstream, lead, tz, now = Date.now() }) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return []; }
  if (!Array.isArray(jobs)) return [];
  const re = journalSpec(workstream);
  const changed = [];
  for (const j of jobs) {
    if (j?.policy !== "periodic-reminder" || j?.state !== "active" || j?.targetSession !== lead || !re.test(String(j.specYaml ?? ""))) continue;
    const base = Date.parse(j.lastEvaluationAt ?? j.registeredAt ?? "");
    if (!Number.isFinite(base)) continue;
    const due = dailyDue(tz, now, base, JOURNAL_AT);
    const interval = Math.max(60, Math.round((due - base) / 1000));
    if (Math.abs(interval - Number(j.intervalSeconds)) < 60) continue;
    update(j.jobId, interval); changed.push(j.jobId);
  }
  return changed;
}

/**
 * Keep this pod's daily post reminder at the next post time (05:00) in the owner's zone: the interval measured from the job's last evaluation
 * (else its registration), as rig watchdog update measures, so a reminder registered at another time (14:00, say) moves there on its next post.
 * If that falls on the same local day as the base, use the following local day's post time instead, so a zone change doesn't leave a reminder repeating through the day.
 * Only this pod's post reminders for this lead; a change under a minute is none. update(jobId, intervalSeconds) runs rig.
 */
export function settlePost({ run, update, pod, lead, tz, now = Date.now(), rig = null, host = null }) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return []; }
  if (!Array.isArray(jobs)) return [];
  const re = { test: (/** @type {string} */ spec) => { const t = teamOfSpec(spec); return !!t && t.kind === "post" && sameTeam(t, { pod, rig, host }); } };
  const changed = [];
  for (const j of jobs) {
    if (j?.policy !== "periodic-reminder" || j?.state !== "active" || j?.targetSession !== lead || !re.test(String(j.specYaml ?? ""))) continue;
    const base = Date.parse(j.lastEvaluationAt ?? j.registeredAt ?? "");
    if (!Number.isFinite(base)) continue;
    const due = dailyDue(tz, now, base, POST_AT);
    const interval = Math.max(60, Math.round((due - base) / 1000));
    if (Math.abs(interval - Number(j.intervalSeconds)) < 60) continue;
    update(j.jobId, interval); changed.push(j.jobId);
  }
  return changed;
}

// ---- workstreams, set up by asking an agent ----------------------------------------------------------------------------------------
// A person asks their agent ("set up a workstream for payments, led by pay-lead, covering the shop rig"); the agent runs these,
// which call the same Studio routes the Workstreams page uses, so who asked is recorded beside the person (by: the agent).
//   workstream list
//   workstream add <id> --name "<name>" [--code ABC] [--lead member@rig] [--about "…"] [--rigs a,b] [--teams pod@rig,…] [--missions …] [--slices …] [--services …] [--tags …]
//   workstream edit <id> [--name …] [--lead …] [--about …] [any of the lists: a list sent replaces that list; "" clears it]
//   workstream retire <id>
const COVER_FLAGS = ["rigs", "teams", "missions", "slices", "services", "tags"];
/** A code from a name, not in `used`: its words' first letters, else its first three or four letters. */
export function codeFor(name, used = []) {
  const words = String(name).toUpperCase().replace(/[^A-Z ]/g, " ").split(/\s+/).filter(Boolean);
  return [words.map((w) => w[0]).join("").slice(0, 4), (words[0] ?? "").slice(0, 3), (words[0] ?? "").slice(0, 4)].find((c) => /^[A-Z]{2,4}$/.test(c) && c !== "GEN" && !used.includes(c)) ?? null;
}
/** The request body for add / edit from the flags (only what's given). */
export function workstreamBody(id, flags, by = null) {
  const b = { id };
  if (flags.name !== undefined) b.name = String(flags.name);
  if (flags.code !== undefined) b.code = String(flags.code).toUpperCase();
  if (flags.lead !== undefined) b.coordinator = String(flags.lead) || null;
  if (flags.about !== undefined) b.about = String(flags.about) || null;
  for (const k of COVER_FLAGS) if (flags[k] !== undefined) b[k] = String(flags[k]).split(",").map((x) => x.trim()).filter(Boolean);
  if (by) b.by = by;
  return b;
}
export async function workstreamVerb(what, id, { flags, cfg, say, post = studioPost, get = studioGet, me = () => rigRun(["whoami", "--json"])?.identity?.sessionName ?? null }) {
  if (!cfg?.port) { console.error("digests: Studio's port isn't known (pass --config <studio-ui.json>)."); process.exit(1); }
  const at = { port: cfg.port, ...(cfg.localSocket ? { socket: cfg.localSocket } : {}), alone: studioHostsRunning() === 1 };
  // Studio's list: { streams, retiredCodes } (retired codes are never reused, so a code made from a name skips them too).
  const read = async () => { try { return (await get("/api/places/needs/workstreams", at)) ?? {}; } catch (e) { console.error(`digests: Studio couldn't be reached (${String(e.message).slice(0, 80)}).`); process.exit(75); } };
  if (what === "list") {
    const streams = (await read()).streams ?? [];
    return say(streams.length ? streams.map((s) => `${s.id} · ${s.name} (${s.code}) · lead ${s.coordinator ?? "none"}${COVER_FLAGS.some((k) => s[k]?.length) ? ` · covers ${COVER_FLAGS.filter((k) => s[k]?.length).map((k) => `${k} ${s[k].join(", ")}`).join("; ")}` : ""}`).join("\n") : "No workstreams yet.");
  }
  if (!["add", "edit", "retire"].includes(what) || !id) { console.error("usage: workstream list | add <id> --name N [--code C] [--lead S] [--about A] [--rigs …] | edit <id> […] | retire <id>"); process.exit(2); }
  const body = what === "retire" ? { id, by: me() } : workstreamBody(id, flags, me());
  if (what === "add" && !body.code) {
    const got = await read(), same = (got.streams ?? []).find((s) => s.id === id);
    // Asked again for a workstream that exists: its own code, so the same add is the same (Studio answers it as nothing changed).
    body.code = same?.code ?? codeFor(body.name ?? id, [...(got.streams ?? []).map((s) => s.code), ...(Array.isArray(got.retiredCodes) ? got.retiredCodes : [])]) ?? undefined;
  }
  const route = `/api/places/needs/workstreams${what === "add" ? "" : `/${what}`}`;
  let r; try { r = await post(route, body, at); } catch (e) { console.error(`digests: Studio couldn't be reached (${String(e.message).slice(0, 80)}). Nothing was changed.`); process.exit(75); }
  if (r.status !== 200 || !r.body?.ok) { console.error(`digests: not changed: ${r.body?.why ?? `Studio answered ${r.status}`}`); process.exit(1); }
  const s = r.body.stream ?? r.body.retired;
  return say(what === "retire" ? `Retired the ${s.name} workstream; its journals stay in the Press.` : `${what === "add" ? "Set up" : "Changed"} the ${s.name} workstream (${s.id}, ${s.code}), led by ${s.coordinator ?? "no one yet"}. Its page: /home/workstreams/${s.id}`);
}

function flagsOf(argv) {
  const flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { const k = a.slice(2); if (["register", "json", "front-page", "through-now"].includes(k)) flags[k] = true; else flags[k] = argv[++i]; } else rest.push(a);
  }
  return { flags, rest };
}

async function main(argv) {
  const { flags, rest } = flagsOf(argv);
  const [verb, what, arg] = rest;
  const where = findStudio({ flags });
  const studio = await loadStudio(where.dir), rule = await loadRule(where.dir);
  // The running host's working folder: its config's relative folders are resolved against it, as the host resolves them.
  const at = hostCwd(where);
  const folders = foldersOf(studio, where.config, flags, os.homedir(), at);
  // One read of Studio's config for the whole run: a zone recorded while this runs can't give the draft one day and its content another.
  const cfg0 = configOf(where.config, os.homedir(), at);
  const date = flags.date || dayIn(zoneOf(flags, cfg0), new Date(nowOf()));
  // --out <file>: a draft goes to that file and one line says where, so the writer runs ONE plain command, absolute paths, no `cd` and no
  // shell redirect. Claude Code stops for "cd with output redirection" every time, so a team without auto mode would stall its nightly
  // post there.
  const say = (o) => {
    if (typeof o !== "string" && flags.out) { fs.writeFileSync(flags.out, JSON.stringify(o, null, 2) + "\n"); return console.log(`Draft written to ${flags.out}.`); }
    console.log(typeof o === "string" ? o : JSON.stringify(o, null, 2));
  };
  const need = () => {
    if (where.notRunning) { console.error(`digests: ${STUDIO_NOT_RUNNING}`); process.exit(75); }   // EX_TEMPFAIL: run it again shortly
    if (!folders.editions) { console.error(`digests: ${folders.why}`); process.exit(1); } };
  if (where.why) console.error(`digests: ${where.why}`);
  else if (where.notRunning) console.error(`digests: ${STUDIO_NOT_RUNNING}`);
  else if (!studio) console.error(`digests: ${notFoundWhy(where)}${folders.editions ? " Files are written unchecked, and Studio shows a wrong one as unreadable, with every reason." : ""}`);

  // ---- the Press ----
  if (["post", "journal", "front-page"].includes(what) && (verb === "draft" || verb === "write")) {
    const press = await loadPress(where.dir);
    // No Studio found is a lookup miss, not an old Studio: a post is still saved as today's team digest where its folder is known, and said
    // as unchecked and not on the Press, with what was looked for and the remedy. Never "from before the Press" for a lookup miss.
    const missed = !press && !studio ? `${where.why || notFoundWhy(where)}` : "";
    const cfg = cfg0, pf = pressFolderOf(press, cfg, flags);
    // The daily posts' records: in Studio's data folder, never in a Files root. Unknown data folder: none (windows start at the last post).
    const records = dailyRecordsOf(folders.data);
    // Open Needs you items from the running Studio; an unreadable Studio is a note, never a stop.
    const openNeeds = async () => { if (!press || !cfg.port) return { needs: [], why: "Studio's port isn't known, so what's waiting on people wasn't read." };
      try { return await readNeeds(press, { port: cfg.port, ...(cfg.localSocket ? { socket: cfg.localSocket } : {}), alone: studioHostsRunning() === 1 }); } catch (e) { return { needs: [], why: `What's waiting on people couldn't be read from Studio (${String(e.message).slice(0, 80)}).` }; } };
    const me = () => rigRun(["whoami", "--json"])?.identity?.sessionName ?? null;
    const say1 = (got) => { if (got.invalid) { console.error(`digests: not written:\n- ${got.invalid.join("\n- ")}`); process.exit(1); } say(`Written: ${got.file} (checked with Studio's Press rules). Its link: ${got.link}`);
      if (got.cards?.unchecked) say("This Studio can't read story marks yet, so they weren't checked; the page shows as written.");
      else if (got.cards) say(got.cards.stories ? `Cards: ${got.cards.stories} stor${got.cards.stories === 1 ? "y" : "ies"}${got.cards.lead ? ", one the lead" : ""}, ${got.cards.briefs} in brief.` : "No story is marked, so this page opens as Page only (no Cards)."); };
    // A machine whose Advisor is its network's default Advisor writes no front page of its own: the network's one Press has it, written
    // from the network's daily check (the Advisor closes that check with the page). Connecting a machine creates no competing local Press.
    // Other seats' posts and journals stay here, as the edition's sources. Anything unreadable: the page is written here, as before.
    // The network's daily check carries its project, changed work, notes and answers, not this machine's band: so the stand-down answer
    // carries this machine's draft (its figures, Needs you, the work since each team's last post, its journals and posts) for the Advisor
    // to write the network's page from. With no Press here to draft from, the stand-down alone.
    const standDown = what === "front-page" && verb === "draft" && networkBound() ? NETWORK_FRONT_PAGE : null;
    if (standDown && !(press && pf.dir)) {
      if (flags.out) fs.writeFileSync(String(flags.out), `${JSON.stringify({ schema: SCHEMA, kind: "front-page", standDown: true, why: standDown }, null, 2)}\n`);
      say(standDown);
      return;
    }
    if (what === "post" && verb === "draft") {
      need();
      // Another rig's team (--rig <name>), on this machine or another (--host <id>, a machine `rig ps --host` reaches): one writer posts for
      // every team. Its records are read where they live; the post is filed here, under an id that names its rig (and machine), so two
      // teams with the same pod name never share a post or a window.
      const host = flags.host == null ? null : String(flags.host), rig = flags.rig == null ? null : String(flags.rig);
      if (host !== null && !NAMED.test(host)) { console.error("digests: --host takes a machine's id, as rig ps --host does"); process.exit(2); }
      if (rig !== null && !NAMED.test(rig)) { console.error("digests: --rig takes a rig's name, as rig ps --rig does"); process.exit(2); }
      if (host && !(rig && flags.pod)) { console.error("digests: with --host, name the team's rig and pod: --rig <rig> --pod <pod>"); process.exit(2); }
      if (rig && !flags.pod) { console.error("digests: with --rig, name the team's pod: --pod <pod>, or --pod @rig for the whole rig"); process.exit(2); }
      if (flags.pod === WHOLE_RIG && !rig) { console.error("digests: --pod @rig is a whole rig: name it with --rig <rig>"); process.exit(2); }
      // Who's writing is always this machine's own (whoami); every read of the team goes where the team is.
      const run = runOn(rigRun, host);
      // The team's seats out of reach (its machine, or Core, slow to answer): said plainly, and a temporary failure, so its reminder's
      // writer runs it again shortly, never a stack trace.
      // DIGESTS_SEAT_RETRY_DELAYS_MS (comma-separated waits) replaces the default backoff: 0,0 in tests, longer on a slow machine.
      // After the last retry, the last failure's cause is said on the second line.
      const delaysMs = seatRetryDelaysFrom(process.env.DIGESTS_SEAT_RETRY_DELAYS_MS);
      let p; try { p = await podSeatsWithRetries(() => podSeats(run, flags.pod, rig), delaysMs ? { delaysMs } : {}); }
      catch (e) {
        console.error(`digests: couldn't read the seats of ${flags.pod ?? "this team"}${rig ? ` in ${rig}` : ""}${host ? ` on ${host}` : ""} just now. Run it again in a minute.`);
        console.error(`digests: why: ${causeOf(e)}`);
        process.exit(75);
      }
      if (!p.seats.length) { console.error(`digests: no seats found in pod ${p.pod}${rig ? ` of rig ${rig}` : ""}${host ? ` on ${host}` : ""}`); process.exit(1); }
      // Another rig's team; --rig naming the writer's own rig on this machine is its own team, with its one id and window.
      // A whole rig is always named as one (its own id and label), even the writer's own rig.
      const other = !!rig && (!!host || rig !== p.myRig || p.pod === WHOLE_RIG);
      // The post's window: the work since the end of this team's previous daily post (else the last 24 hours), so the 05:00 post
      // leaves nothing between two posts; another post written in the day doesn't cut it short. An explicit --date keeps that owner day.
      // The team's id names its rig, the writer's own too (its rig from whoami), so a same-named pod in another rig here never shares it.
      const tm = other ? { pod: p.pod, rig, host } : { pod: p.pod, rig: p.myRig ?? null, host: null };
      const tz = zoneOf(flags, cfg), nowMs = nowOf(), filedId = teamIdOf(tm);
      const legacy = legacyOf(tm, !other);
      // The post's day from the same clock its window ends at, read after the seat read (whose retries can cross midnight).
      // An explicit --date keeps its day.
      const postDate = flags.date || dayIn(tz, new Date(nowMs));
      // A correction on the day of the switch: while this team's post under its old id is the one that day shows, correct that one,
      // never a second copy beside it. Only the version the day shows: one hidden behind another rig's newer version under that old id
      // gets the team's own id instead.
      const shown = legacy.length && press && pf.dir ? readDay(pf.dir, postDate, "posts", press).pieces.filter((x) => isTeams(x, filedId, legacy)) : [];
      const teamId = shown.length && shown.every((x) => x.slug !== filedId) ? shown.at(-1).slug : filedId;
      let since = null, others = null;
      if (!flags.date && press && pf.dir) {
        since = unpostedSince(pf.dir, { team: filedId, now: nowMs, timeZone: tz, records, date: postDate, legacy }, press).since;
        // Other agents' posts in the same window: this post links the ones that matter, so the team's day reads as one.
        const w = postsInWindow(pf.dir, { since, until: nowMs, timeZone: tz }, press);
        others = { posts: w.pieces.filter((x) => !isTeams(x, filedId, legacy)).map((x) => brief(x, press)), broken: w.broken };
      }
      // A team on another machine: its Work items, files and workstreams aren't this Studio's, so its lines link only what's outside any
      // Studio (a pull request, a preview); everything else stays words, never a link that opens nothing here or the wrong file.
      const draft = draftTeam(run, { pod: p.pod === WHOLE_RIG ? String(rig) : p.pod, ...(p.pod === WHOLE_RIG ? { brief: WHOLE_RIG_LINES } : {}), date: postDate, timeZone: tz, ...(since != null ? { since, until: nowMs } : {}), seats: p.seats, author: p.me, registry: registryOf(folders.data, rule), ...(press && !host ? { places: { roots: cfg.roots } } : {}), ...(host ? { remote: true } : {}) });
      // The pod's label is read from this machine's Core: another machine's rig isn't there, so its team goes by its pod and rig.
      const named = host || p.pod === WHOLE_RIG ? teamWords({ pod: p.pod, rig }) : await podLabel(daemonGet, p.rigId, p.pod);
      // The writer's own team, when another rig here has a pod of its name: its label names its rig too.
      const label = !other && tm.rig && sharedPod(postingTeams(rigRun), { pod: p.pod, rig: tm.rig }, (x) => x.rig ?? x.readRig ?? null) ? `${named ?? p.pod} (${tm.rig})` : named;
      const waiting = await openNeeds();
      const wl = waitingLines(waiting.needs, p.seats);
      const { schema, kind, empty, ...rest } = { ...draft, lines: [...draft.lines, ...wl], ...(waiting.why ? { notes: [...(draft.notes ?? []), waiting.why] } : {}) };
      // The front page is a default duty: every team gets its front page with no extra setup step, as the daily post reminder makes sure
      // the location has its one front-page reminder. Only the pod's lead, only on a Studio with the Press, and
      // never a stop: anything that can't be read or registered leaves the post as it was.
      // A front-page reminder moves only to a SAVED zone (--tz or Studio's owner zone: its config's, else the one a browser recorded),
      // never to this machine's own.
      const saved = [flags.tz, cfg?.timeZone].find((z) => typeof z === "string" && z && validZone(z)) ?? null;
      // The reminders (the location's front page, this pod's 05:00 post) are the writer's own team's matter, never another rig's.
      const frontPage = other ? null : postFrontPage({ press: !!press && cfg.pressDuties !== false, pod: p, run: rigRun, register: (args) => rigRun(args), registerAs: (who, args) => rigRun(args, registrarEnv(who)), update: (id, secs, spec) => rigRun(["watchdog", "update", String(id), "--interval-seconds", String(secs), "--spec", spec, "--json"]), tz, saved, specDir: digestSpecDir(flags), config: flags.config ?? null });
      // This pod's post reminder stays at 05:00 in the owner's zone (a reminder registered at another time moves there on its next post).
      // Another rig's team: its reminder (naming it whole) reminds the writer, so the writer's own reminder for it is the one settled.
      try { if (p.me && (other || p.me === leadOf(p))) settlePost({ run: rigRun, update: (id, secs) => rigRun(["watchdog", "update", String(id), "--interval-seconds", String(secs), "--json"]), pod: p.pod, lead: p.me, tz, now: nowMs, ...(other ? { rig, host } : {}) }); } catch { /* next time */ }
      if (since != null) { try { keepDraft(records, { team: teamId, pod: p.pod === WHOLE_RIG ? WHOLE_RIG : slugOf(p.pod), rig: tm.rig ?? null, date: postDate, author: p.me, since: new Date(since).toISOString(), until: new Date(nowMs).toISOString() }); } catch { /* the draft's own `daily` still records it */ } }
      return say({ kind: "post", ...(frontPage ? { frontPage } : {}), id: teamId, title: "", summary: "", ...rest, rules: POST_RULES, ...(label ? { label } : {}),
        ...(other ? { rig } : {}), ...(host ? { host } : {}),
        // daily: this is the team's daily post and the window it covers; write post records it in Studio's data folder, so the next window starts there.
        // A --date draft gathers that owner day, not a window: `daily: false` says so, and write post never gives it another draft's window.
        ...(since != null ? { since: new Date(since).toISOString(), daily: { since: new Date(since).toISOString(), until: new Date(nowMs).toISOString() } } : flags.date ? { daily: false } : {}),
        ...(others?.posts.length ? { otherPosts: others.posts, otherPostsNote: "Other agents posted these since your team's last post. Link each one that matters in a line of this post." } : {}),
        // A quiet day still gets its post: the quiet-day lines, with every decision waiting on the person linked (not only this team's:
        // the waiting decisions may belong to another pod than the lead's, and a "nothing waits" that only counted this pod skipped the post).
        ...(empty && !wl.length ? { quiet: waiting.why ? `Nothing your team finished or moved today. Whether anything waits on a person isn't known (see notes): write the quiet-day post and say "Needs you wasn't checked for this post: open Needs you to see what's waiting on you." in place of the waiting line. ${QUIET_WORDS.howTo}`
          : `Nothing your team finished or moved today. Write the quiet-day post: ${QUIET_WORDS.howTo}`,
          waitingOnYou: (waiting.needs ?? []).map((n) => ({ ...(n.ref ? { ref: n.ref } : {}), title: n.title ?? n.ref ?? n.kind ?? "A question", link: n.link })) } : {}),
        ...(press ? {} : { notes: [...(rest.notes ?? []), missed ? `Studio wasn't found here (${missed}), so write post will save it as today's team digest, unchecked, and it won't be on the Press.` : "This Studio is from before the Press: write post will file it as today's team digest."] }) });
    }
    if (verb === "write" && !arg) { console.error(`write ${what} <file>`); process.exit(2); }
    if (what === "post") {
      const draft = JSON.parse(fs.readFileSync(arg, "utf8"));
      // Any other post (no draft post behind it) gives its words only. Its day is today in the owner's zone, its author is the seat writing
      // it, and its id comes from its title, so a second post the same day is a post of its own, never a new version of the first.
      // A daily draft rewritten without its `daily` block: the window draft post kept is its window, under its team's id and day.
      // A --date draft (`daily: false`) told its owner day, so it has no window to find.
      if (!draft.daily && draft.daily !== false) {
        // `team` is a pod's name, not a post's id: another rig can have a pod of that name.
        const id = press && press.SLUG.test(draft.id ?? "") ? draft.id : slugOf(draft.id);
        const kept = keptDraft(records, { id, pod: id ? null : slugOf(draft.team), rig: draft.rig ?? null, date: String(draft.date ?? "").trim() || null, author: String(draft.author ?? "").trim() || me(), now: nowOf() });
        if (kept) {
          Object.assign(draft, { daily: { since: kept.since, until: kept.until }, id: kept.team, date: kept.date, author: kept.author });
          console.error(`digests: this draft had no "daily" block; using the window its draft gathered, ${kept.since} to ${kept.until}.`);
        }
      }
      if (!draft.daily) {
        if (!String(draft.date ?? "").trim()) draft.date = date;
        if (!String(draft.author ?? "").trim()) draft.author = me();
        if (!slugOf(draft.id) && !slugOf(draft.team)) draft.id = slugOf(draft.title) ?? undefined;
      }
      const why = [...postGaps(draft), ...unmarked(draft)]; if (why.length) { console.error(`digests: not written:\n- ${why.join("\n- ")}`); process.exit(1); }
      if (!press) {   // an older Studio version without the Press: the same day, as its team digest
        need(); console.error(missed ? `digests: ${missed} The post is saved as today's team digest instead, unchecked; it isn't on the Press.` : "digests: this Studio is from before the Press, so the post is filed as today's team digest.");
        // A manual post needn't name a team: it's filed under the id it would have on the Press (from its title; Studio's team ids are at
        // most 40), else "team", and the line says so.
        const named = typeof draft.team === "string" && draft.team.trim() !== "";
        const home = named ? draft.team : slugOf(draft.id)?.slice(0, 40).replace(/-+$/, "") ?? "team";
        const team = { schema: SCHEMA, kind: "team", date: draft.date, team: home, author: draft.author, lines: draft.lines, ...(draft.label ? { label: draft.label } : {}) };
        const got = writeNext(path.join(folders.editions, "teams", home), team, { studio });
        if (got.invalid) { console.error(`digests: not written:\n- ${got.invalid.join("\n- ")}`); process.exit(1); }
        return say(`Written: ${got.file}${got.checked ? " (checked with Studio's own rules)" : " (unchecked)"}${missed ? ". It's a team digest, not a Press post: Studio wasn't found, so the Press wasn't reached." : ""}${named ? "" : `${missed ? " " : ". "}The post names no team, so it's filed as team "${home}".`}`);
      }
      if (!pf.dir) { console.error(`digests: ${pf.why}`); process.exit(1); }
      // An id that's already a valid name stays as it is: slugOf would fold a rig-named team's "--", with or without the draft's `daily`.
      const id = (press.SLUG.test(draft.id ?? "") ? draft.id : slugOf(draft.id)) ?? slugOf(draft.team) ?? "team";
      const got = fileNext(pf.dir, { kind: "post", date: draft.date, slug: id }, renderPost(draft, { press, streams: registryOf(folders.data, rule).streams }), press);
      // A daily post's window is recorded in Studio's data folder, so the next window starts where this one ends. Never a stop.
      if (got.file && draft.daily) { try { recordDaily(records, got.rel, { team: id, ...draft.daily }); } catch { /* the next window starts at the edge recorded before */ } }
      return say1(got);
    }
    // No Studio chosen (several run and none was named) isn't an old Studio: that's said above, and nothing is claimed about the Press.
    if (!press && where.why) { console.error("digests: nothing was read or written."); process.exit(1); }
    if (!press) { console.error(missed ? `digests: ${missed} Nothing was written.` : "digests: this Studio is from before the Press, so it has no journals or front page. Nothing was written."); process.exit(1); }
    if (!pf.dir) { console.error(`digests: ${pf.why}`); process.exit(1); }
    if (verb === "write") return say1(filePage(pf.dir, fs.readFileSync(arg, "utf8"), what, press));
    if (what === "journal") {
      if (!arg) { console.error("draft journal <workstream>"); process.exit(2); }
      const tz = zoneOf(flags, cfg), author = me();
      // After a firing, keep this workstream's journal at the next journal time (06:00) in the owner's zone. Never a stop.
      try { if (author) settleJournal({ run: rigRun, update: (id, secs) => rigRun(["watchdog", "update", String(id), "--interval-seconds", String(secs), "--json"]), workstream: arg, lead: author, tz }); } catch { /* next time */ }
      return say(draftJournal(pf.dir, { workstream: arg, date, author, timeZone: tz, streams: registryOf(folders.data, rule).streams }, press));
    }
    const tz = zoneOf(flags, cfg);
    const author = me();
    // Which page this run writes (frontPageDay): always one whose 24 hours have ended. Before this morning's front-page time (a reminder
    // that came late, after a restart) that's the previous page, never this morning's for a window with hours still to run. From the time
    // on, today's, up to now (a late run, or one written by hand later in the day, misses nothing); an earlier day's (a backfill, --date)
    // ends at that day's front-page time. --through-now is a hand run's "up to now".
    // The daily reminder can fire a moment before 07:00: it waits for the time (at most FRONT_WAIT_MS) and writes the morning's whole page.
    // A pinned clock (OPENRIG_DIGESTS_NOW, for tests and walks) moves on by the wait instead of sleeping through it; with it,
    // OPENRIG_DIGESTS_WAIT_REAL_MS (at most 5000) is how long it really sleeps in the wait's place, so a test can change things meanwhile.
    let nowMs = nowOf();
    const choice = { date: flags.date ?? null, throughNow: !!flags["through-now"] };
    const wait = frontWaitMs(tz, nowMs, choice);
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    if (wait > 0) {
      if (process.env.OPENRIG_DIGESTS_NOW) { const real = Math.min(5000, Math.max(0, Number(process.env.OPENRIG_DIGESTS_WAIT_REAL_MS) || 0)); if (real) await sleep(real); nowMs += wait; }
      else { await sleep(wait); nowMs = nowOf(); }
    }
    // What's waiting on people, read once the wait is over: a question asked or answered during it is on the page as it stands at 07:00.
    const waiting = await openNeeds();
    const day = frontPageDay(tz, nowMs, choice);
    const b = band(day.date, tz, day.until);
    // The work teams finished after their last daily post, to this page's cutoff: no piece tells it yet.
    const unposted = await unpostedWork(rigRun, { pressDir: pf.dir, press, from: Date.parse(b.from), until: Math.min(nowMs, Date.parse(b.to)), timeZone: tz, records,
      registry: registryOf(folders.data, rule), places: { roots: cfg.roots }, label: (rigId, pod) => podLabel(daemonGet, rigId, pod) });
    // The band's figures: this machine's finished work in the 24 hours, from its own records, read once (figuresOf). A read that fails
    // gives no figures, never made-up ones.
    const figures = (() => { try {
      const from = Date.parse(b.from), to = Math.min(nowMs, Date.parse(b.to));
      const rows = list(rigRun(["queue", "list", "-a", "-A", "--updated-since", new Date(from).toISOString(), "--limit", String(BATCH_LIMIT), "--json"]), "items", "rows");
      // A network answer's closing note (who answered it) isn't on a list row: the list's own shown answers are read one by one.
      return figuresOf(rows, { from, until: to, place: registryOf(folders.data, rule).place, partial: rows.length >= BATCH_LIMIT, skip: systemRow,
        closingOf: (r) => rigRun(["queue", "show", r.qitemId, "--full", "--json"])?.closingTransition ?? null });
    } catch { return null; } })();
    const fp = draftFrontPage(pf.dir, { date: day.date, author, timeZone: tz, open: waiting.needs, needsUnread: waiting.why ?? null, sinceLastPost: unposted.sinceLastPost, teamsUnread: [...unposted.couldnt, ...(figures && unposted.sharedUnread ? ["the work in other rigs on this machine"] : [])], until: day.until, figures, now: nowMs, early: day.early }, press);
    // After a firing, keep the next local front-page time (07:00), including clock changes. Never a stop. A network's Advisor keeps it
    // too: each morning it brings this machine's draft for the network's page.
    try { if (author) settleFrontPage({ run: rigRun, update: (id, interval) => rigRun(["watchdog", "update", String(id), "--interval-seconds", String(interval), "--json"]), lead: author, tz }); } catch { /* next time */ }
    // The network's page: this machine's draft, for the Advisor; nothing is written here.
    if (standDown) return say({ ...fp, standDown: true, why: standDown, ...(waiting.why ? { notes: [waiting.why] } : {}) });
    return say(waiting.why ? { ...fp, notes: [waiting.why] } : fp);
  }
  if (verb === "draft" && what === "team") {
    need();
    const p = podSeats(rigRun, flags.pod);
    if (!p.seats.length) { console.error(`digests: no seats found in pod ${p.pod}`); process.exit(1); }
    const dir = path.join(folders.editions, "teams", p.pod);
    const draft = draftTeam(rigRun, { pod: p.pod, date, timeZone: zoneOf(flags, cfg0), seats: p.seats, author: p.me, previous: previousOf(dir, date, studio), registry: registryOf(folders.data, rule) });
    const label = await podLabel(daemonGet, p.rigId, p.pod);
    return say(label ? { ...draft, label } : draft);
  }
  if (verb === "draft" && what === "edition") {
    need(); if (!arg) { console.error("draft edition <workstream>"); process.exit(2); }
    const me = rigRun(["whoami", "--json"])?.identity?.sessionName ?? null;
    return say(draftEdition({ teamsDir: path.join(folders.editions, "teams"), workstream: arg, date, author: me, studio }));
  }
  if (verb === "write" && (what === "team" || what === "edition")) {
    need(); if (!arg) { console.error(`write ${what} <draft.json>`); process.exit(2); }
    const draft = JSON.parse(fs.readFileSync(arg, "utf8"));
    if ((what === "team") !== (draft.kind === "team")) { console.error(`digests: that draft is a ${draft.kind}, not a ${what}`); process.exit(1); }
    const dir = what === "team" ? path.join(folders.editions, "teams", draft.team) : path.join(folders.editions, "workstreams", draft.workstream);
    const got = writeNext(dir, draft, { studio });
    if (got.invalid) { console.error(`digests: not written:\n- ${got.invalid.join("\n- ")}`); process.exit(1); }
    return say(`Written: ${got.file}${got.checked ? " (checked with Studio's own rules)" : " (unchecked)"}`);
  }
  if (verb === "workstream") return workstreamVerb(what, arg, { flags, cfg: cfg0, say });
  if (verb === "setup") {
    const me = rigRun(["whoami", "--json"])?.identity?.sessionName ?? null;
    // An installer owns a standing team duty, not the lead's current occupant. Core stops a retiring occupant's own reminders;
    // a non-seat registrar has no occupant generation. Keep whoami for choosing the writer and for an ordinary person's setup.
    const registeredBy = flags["registered-by"] || me;
    // Core records its CLI caller ahead of --registered-by. Only the registration child runs as the explicit registrar;
    // discovery, writer selection, kept-job updates and an ordinary setup keep the calling seat's identity.
    const registrationEnv = flags["registered-by"] ? registrarEnv(registeredBy) : { ...process.env };
    const specDir = digestSpecDir(flags);
    let r;
    // Another rig's team (--rig, --host): its reminder names it whole, and its posts are written by the seat named here.
    const host = flags.host == null ? null : String(flags.host), rig = flags.rig == null ? null : String(flags.rig);
    if (host !== null && !NAMED.test(host)) { console.error("digests: --host takes a machine's id, as rig ps --host does"); process.exit(2); }
    if (rig !== null && !NAMED.test(rig)) { console.error("digests: --rig takes a rig's name, as rig ps --rig does"); process.exit(2); }
    if (host && !(rig && flags.pod && flags.lead)) { console.error("digests: with --host, name the team and its writer here: --rig <rig> --pod <pod> --lead <seat>"); process.exit(2); }
    // A whole rig has no lead of its own: its writer is always named, never the first seat of its first pod.
    if (flags.pod === WHOLE_RIG && !(rig && flags.lead)) { console.error("digests: --pod @rig is a whole rig: name it and its writer here: --rig <rig> --lead <seat>"); process.exit(2); }
    let team = null, journalLead = null;
    if (flags.pod) {
      const p = podSeats(runOn(rigRun, host), flags.pod, rig);
      const lead = flags.lead || leadOf(p);
      if (!lead) { console.error(`digests: no seats in pod ${flags.pod}; name one with --lead`); process.exit(1); }
      // Whose team it is, as the seat the reminder reminds will see it when it runs draft post (its own rig, from its address): a lead
      // inside the named rig posts for its own team (--pod only); a writer elsewhere posts for another rig's team (named whole).
      team = rig && (host || rig !== rigOfSession(lead) || p.pod === WHOLE_RIG) ? { pod: p.pod, rig, host } : { pod: p.pod, rig: null, host: null };
      // First due at the next post time (05:00) in the owner's zone (POST_AT); draft post keeps it there after each firing.
      r = reminder({ kind: "post", name: p.pod, team, lead, me: registeredBy, folder: flags.folder, specDir, config: flags.config ?? null, interval: secondsToLocal(zoneOf(flags, cfg0), Date.now(), POST_AT.hh, POST_AT.mm) });
      say(`Team ${teamWords(team)}: ${lead} writes its daily post (${flags.lead ? "named here" : "its lead seat, else the pod's first; name another with --lead"}), covering ${p.seats.join(", ")}.`);
    } else if (flags.workstream) {
      let lead = flags.lead;
      if (!lead) lead = registryOf(folders.data).streams?.find((s) => s.id === flags.workstream)?.coordinator;
      if (!lead) { console.error(`digests: no lead for ${flags.workstream} in Studio's workstreams; name the workstream's lead with --lead`); process.exit(1); }
      // First due at the next journal time (06:00) in the owner's zone (JOURNAL_AT); draft journal keeps it there after each firing.
      const tz = zoneOf(flags, cfg0);
      journalLead = lead;
      r = reminder({ kind: "journal", name: flags.workstream, lead, me: registeredBy, specDir, config: flags.config ?? null, interval: journalDue(tz) });
      say(`Workstream ${flags.workstream}: ${lead} writes its journal every morning at ${hhmm(JOURNAL_AT)} ${zoneWords(tz)}, from the posts since its last journal, before the ${hhmm(FRONT_AT)} front page.`);
    } else if (flags["front-page"]) {
      const lead = flags.lead || me;
      if (!lead) { console.error("digests: name the location's top lead with --lead"); process.exit(1); }
      const tz = zoneOf(flags, cfg0);
      r = reminder({ kind: "front-page", name: tz, lead, me: registeredBy, specDir, interval: secondsToFront(tz), config: flags.config ?? null });
      say(`The front page: ${lead} writes it every morning at ${hhmm(FRONT_AT)} ${zoneWords(tz)} (${tz}). It's registered due at the next ${hhmm(FRONT_AT)} and settles to a day once it has fired; an existing front-page reminder is kept, never doubled.`);
      if (flags.register) {
        const got = ensureFrontPage({ run: rigRun, register: (args) => rigRun(args, registrationEnv), update: (id, secs, spec) => rigRun(["watchdog", "update", String(id), "--interval-seconds", String(secs), "--spec", spec, "--json"]), lead, me: registeredBy, tz, specDir, config: flags.config ?? null });
        if (got.unread) { console.error("digests: the watchdog list couldn't be read, so nothing was registered (a second reminder would ask for two pages a day)."); process.exit(1); }
        say(got.added !== undefined || got.rezoned ? got.words : `The location already has its front-page reminder (${got.kept.join(", ")}); nothing registered.`);
        return;
      }
    } else { console.error("setup --pod <pod> | --workstream <id> | --front-page"); process.exit(2); }
    say(`Spec (${r.spec}):\n${r.yaml}\nRegister:\n${r.command}`);
    if (flags.register && flags.pod) {
      // One daily reminder per pod: an existing post reminder is kept; an older one (draft team) is stopped once the post
      // reminder is in place, so an upgraded machine moves to the Press without two reminders a day.
      const p = podSeats(runOn(rigRun, host), flags.pod, rig), lead = flags.lead || leadOf(p);
      const have = podReminders(rigRun, { pod: p.pod, lead, rig: team?.rig ?? null, host: team?.host ?? null });
      if (!have) { console.error("digests: the watchdog list couldn't be read, so nothing was registered or stopped (a second reminder would nag twice a day)."); process.exit(1); }
      if (have.post.length) say(`A daily post reminder for ${teamWords(team ?? { pod: p.pod })} already exists (${have.post.join(", ")}); nothing registered.`);
      else { fs.mkdirSync(specDir, { recursive: true }); fs.writeFileSync(r.spec, r.yaml); say(execFileSync(RIG, r.args, { encoding: "utf8", env: registrationEnv })); }
      for (const id of have.team) { execFileSync(RIG, ["watchdog", "stop", String(id)], { encoding: "utf8" }); say(`Stopped the reminder from before the Press: ${id}.`); }
    } else if (flags.register && journalLead) {
      // One journal reminder per workstream and lead: one Studio (or an earlier setup) registered is kept; another Studio's isn't this one's.
      // The effective Studio, named or found (`where`), so another Studio's reminder on this machine isn't taken for this one's.
      const have = journalReminders(rigRun, { workstream: flags.workstream, lead: journalLead, config: flags.config ?? where.config ?? null });
      if (!have) { console.error("digests: the watchdog list couldn't be read, so nothing was registered (a second reminder would ask for two journals a day)."); process.exit(1); }
      if (have.length) say(`A journal reminder for ${flags.workstream} already exists (${have.join(", ")}); nothing registered.`);
      else { fs.mkdirSync(specDir, { recursive: true }); fs.writeFileSync(r.spec, r.yaml); say(execFileSync(RIG, r.args, { encoding: "utf8", env: registrationEnv })); }
    } else if (flags.register) { fs.mkdirSync(specDir, { recursive: true }); fs.writeFileSync(r.spec, r.yaml); say(execFileSync(RIG, r.args, { encoding: "utf8", env: registrationEnv })); }
    return;
  }
  console.error("usage: draft post [--pod P] | write post <draft> | draft journal <ws> | write journal <page.html> | draft front-page [--tz Z] | write front-page <page.html> | draft team [--pod P] | write team <file> | draft edition <workstream> | write edition <file> | setup (--pod P | --workstream W) [--lead S] [--registered-by NAME] [--register]  (+ --date, --folder, --studio, --config; a draft: --out <file>)");
  process.exit(2);
}

const isMain = (() => { try { return !!process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) main(process.argv.slice(2));
