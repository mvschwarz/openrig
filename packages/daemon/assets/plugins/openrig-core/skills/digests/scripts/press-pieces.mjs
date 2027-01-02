// The Press side of the digests skill: a team's daily post, a workstream's journal, the location's front page. The format and every rule
// are Studio's own (server/places/lib/press.mjs, imported, never copied); this file only gathers drafts, renders a post, and files a
// piece as its next version. Journals and front pages are pages the lead writes (HTML); the skill checks and files them, it doesn't
// write them. Link shapes come from press.mjs's header comment.
import { createHash } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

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

/** The skill's starter front pages (templates/): the default page a writer fills, or sets aside for its own. */
export const TEMPLATES = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates");
/** The starter page for a day, with the draft's header, band and dateline (the day and its writer) in: busy or quiet. null when the
 *  template can't be read. */
export function startPage({ quiet, header, bandWords, date = null, author = null, figures = "" }) {
  let t; try { t = fs.readFileSync(path.join(TEMPLATES, quiet ? "front-page-quiet.html" : "front-page.html"), "utf8"); } catch { return null; }
  const esc = (/** @type {string} */ x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // A function replacer: a "$&" or "$'" in the header or band is put in as written.
  const day = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? new Intl.DateTimeFormat("en-GB", { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" }).format(new Date(`${date}T12:00:00Z`)) : "";
  const by = author ? String(author).split("@")[0] : "";
  const dateline = [day, by ? `written by ${by}` : ""].filter(Boolean).join(" · ");
  return t.replace("<!--header-->", () => header).replace("<!--band-->", () => esc(bandWords)).replace("<!--dateline-->", () => esc(dateline))
    .replace("<!--figures-->", () => figures);
}

/** A finished row: done, and not closed as canceled, denied or superseded (that's not work the team did). */
const finished = (/** @type {any} */ r) => r?.state === "done" && !["canceled", "denied", "superseded"].includes(r.closureReason ?? r.closingTransition?.closureReason ?? "");
/** A person's queue, never an agent: <name>@external, or a person: address. */
const isPerson = (/** @type {string} */ s) => /@external$/.test(s) || s.startsWith("person:");
const PR_LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g, RELEASE_LINK = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/releases\/tag\/[\w.+-]+/g;
/**
 * The band's figures for the 24 hours (from, until], counted from the machine's own records (its queue rows), never written by hand:
 * the work finished, the agents that finished it and their rigs, and the workstreams it was in (Studio's rule, place(row)). Pull
 * requests and releases can't be told from a row alone (a review links a pull request too), so they're the links the finished work
 * carries, for the writer to check before saying "merged" or "shipped". partial: the read stopped at its page size (the numbers are at least).
 * closingOf: a row's closing transition from its own read, for the network answers the list shows (a list row carries none); it may throw.
 * @param {any[]} rows @param {{ from: number, until: number, place?: ((row: any) => { workstream: string | null }) | null, partial?: boolean, skip?: ((row: any) => boolean) | null,
 *   closingOf?: ((row: any) => any) | null }} o
 */
export function figuresOf(rows, { from, until, place = null, partial = false, skip = null, closingOf = null }) {
  // skip: OpenRig's own notices (the team's draft leaves them out too), so the figures count the work the page can tell.
  const done = (rows ?? []).filter((r) => { const t = Date.parse(r?.tsUpdated ?? ""); return finished(r) && t > from && t <= until && typeof r.destinationSession === "string" && !isPerson(r.destinationSession) && !(skip && skip(r)); });
  const agents = new Set(done.map((r) => r.destinationSession)), rigs = new Set([...agents].map((a) => a.slice(a.indexOf("@") + 1)).filter(Boolean));
  const streams = new Set(place ? done.map((r) => { try { return place(r)?.workstream ?? null; } catch { return null; } }).filter(Boolean) : []);
  const linksIn = (/** @type {RegExp} */ re) => [...new Set(done.flatMap((r) => [r.evidenceRef, r.resolution, r.closingTransition?.transitionNote].filter((x) => typeof x === "string").flatMap((x) => x.match(re) ?? [])))];
  // What finished, so the count can be checked (a bare "4 things finished" can't be): each one's own words and who finished it, oldest first.
  const list = done.slice().sort((a, b) => Date.parse(a.tsUpdated) - Date.parse(b.tsUpdated))
    .slice(0, FINISHED_LISTED).map((r) => { const net = netWords(r.summary);
      // A network answer's finisher is in its closing note, which a list row doesn't carry: read from the row itself, the shown ones only.
      let row = r;
      if (net && "to" in net && !r.closingTransition && closingOf) { try { const c = closingOf(r); if (c) row = { ...r, closingTransition: c }; } catch { /* unread: no name */ } }
      const who = finisherOf(row);
      return { what: finishedWords(net ? (net.summary ?? (net.from ? `A request from ${net.from}` : `A request to ${net.to}`)) : r.summary), who: who ? String(who).split("@")[0] : null, at: r.tsUpdated }; });   // the page's 30; the rest are counted
  return { finished: done.length, agents: agents.size, rigs: rigs.size, workstreams: place ? streams.size : null, pullRequests: linksIn(PR_LINK), releases: linksIn(RELEASE_LINK), list, ...(partial ? { partial: true } : {}) };
}
/** A network row's envelope ("From <address> via network hub: …", "To requester of … via network hub", "Answered: …"): who it came from or
 *  went to, and its own words. Not a network row: null. One parser, for the team's draft and the band's list. */
export const netWords = (/** @type {unknown} */ s) => { const m = /^(?:Answered: )?(From|To) (.+?) via network hub(?:: ([\s\S]*))?$/.exec(String(s ?? ""));
  return m ? { [m[1] === "From" ? "from" : "to"]: m[2].replace(/^requester of \S+$/, "the asker"), summary: m[3]?.trim() || null } : null; };
/** Who finished a row, for the band's list: an outbound network row closes on this machine's own daemon, so its finisher is the one its
 *  closing note records ("Answered by <who> via network hub …"), or nobody when that note can't be read (never the daemon); every other
 *  row, the seat it was for. */
const finisherOf = (/** @type {any} */ r) => /^(?:Answered|Canceled|Refused) by (\S+) via network hub\b/.exec(String(r?.closingTransition?.transitionNote ?? ""))?.[1]
  ?? (((n) => n && "to" in n)(netWords(r?.summary)) ? null : r.destinationSession);
/** A finished row's words for the band's list: its summary's first line, without row ids, at most 140 characters. */
const finishedWords = (/** @type {unknown} */ s) => { const t = String(s ?? "").split("\n")[0].replace(/\s*\(?\bqitem-[\w-]+\)?/g, "").replace(/\s+/g, " ").trim();
  return t.length > 140 ? `${t.slice(0, 139)}…` : t || "Untitled work"; };
/** How many finished things the band lists by name before "and N more". */
export const FINISHED_LISTED = 30;
/** A <details> tag, opening (with its attributes) or closing, for finding the band's generated list of what finished (figuresHtml's
 *  <details data-finished>). The mark must be a real attribute: text in a quoted value (title="data-finished") isn't one. */
const DETAILS_TAG = /<(\/?)details\b([^>]*)>/gi;
const isFinishedList = (/** @type {string} */ attrs) => /(?:^|\s)data-finished(?=[\s=/]|$)/.test(attrs.replace(/"[^"]*"|'[^']*'/g, '""'));
/** The page without the band's list of what finished: each marked <details> up to its own close (blocks nest, so it's found by depth),
 *  wherever it sits, inside a block of the writer's too; everything else stays, to be checked. */
const withoutFinishedList = (/** @type {string} */ html) => {
  const text = String(html); let out = "", from = 0, depth = 0, start = -1;
  for (const m of text.matchAll(DETAILS_TAG)) {
    const at = m.index ?? 0;
    if (start < 0) { if (!m[1] && isFinishedList(m[2])) { out += text.slice(from, at) + " "; start = at; depth = 1; } continue; }
    depth += m[1] ? -1 : 1;
    if (depth === 0) { from = at + m[0].length; start = -1; }
  }
  // A list never closed isn't the generated one (it always closes): what follows its mark stays, and is checked.
  return start < 0 ? out + text.slice(from) : out + text.slice(start);
};
/** The line under the band's figures: what they count, and over how many hours (the band's own: 24, or 23 or 25 on a clock change, or
 *  more for a page written after its time). */
export const FIGURES_FROM = (/** @type {number} */ hours) => `Counted from this computer's own work records, for these ${hours} hours.`;
/** The band's figures as the page shows them (the template's figures list): workstreams and rigs, the agents doing work, the things
 *  finished, and what waits on the person. "" when nothing was counted. @param {any} f @param {number} waiting */
export function figuresHtml(f, waiting = 0, hours = 24) {
  if (!f) return "";
  const n = (/** @type {number} */ x) => `${x.toLocaleString("en-US")}${f.partial ? "+" : ""}`;
  const li = (/** @type {number} */ x, /** @type {string} */ one, /** @type {string} */ many) => `<li><b>${n(x)}</b>${x === 1 ? one : many}</li>`;
  const items = [...(f.workstreams ? [li(f.workstreams, "workstream", "workstreams")] : []), ...(f.rigs ? [li(f.rigs, "rig", "rigs")] : []),
    ...(f.agents ? [li(f.agents, "agent doing work", "agents doing work")] : []), li(f.finished, "thing finished", "things finished"),
    ...(waiting > 0 ? [`<li><b>${waiting.toLocaleString("en-US")}</b>${waiting === 1 ? "thing needs you" : "things need you"}</li>`] : [])];
  // What was counted, said on the page: this computer's own work records, the band's 24 hours (the line above names them).
  // The things finished, by name, under the figures (closed by default, so the band stays short): the count can be checked.
  const h = (/** @type {string} */ x) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const shown = (f.list ?? []).slice(0, FINISHED_LISTED), more = Math.max(0, (Number(f.finished) || 0) - shown.length);
  const list = shown.length ? `\n    <details class="finished" data-finished><summary>What finished</summary><ul>${shown.map((x) => `<li>${h(x.what)}${x.who ? ` <span class="who">${h(x.who)}</span>` : ""}</li>`).join("")}${
    more > 0 ? `<li class="more">and ${more.toLocaleString("en-US")} more</li>` : ""}</ul></details>` : "";
  return `<ul class="figures" data-figures>\n      ${items.join("\n      ")}\n    </ul>\n    <p class="figures-from" data-figures-from>${FIGURES_FROM(hours)}</p>${list}`;
}
/** The starter's own sample sentences (in templates/), whole, so a real page's own words never match by chance: a page that still has
 *  one isn't filled, even with its data-fill gone. Cards reads
 *  data-title and data-summary, so a placeholder there would name a card. */
export const STARTER_WORDS = Object.freeze(["The Harbor Morning",
  "until the last photo is in", "New booking is live in all 12 cafés", "Four cafés on Monday, all twelve by Wednesday afternoon",
  "Opening-hours questions halved once the hours led the FAQ", "The menu page loads in half the time", "Nightly backups ran clean",
  "The spring menu is ready, bar one photo", "Putting the opening hours at the top of the FAQ", "Also filed overnight: two posts in Other posts",
  "The cafés open again on Monday at 7:00 AM", "ND-0001", "ND-0002"]);
/** The starter's words left in a page. */
export const starterWords = (/** @type {string} */ html) => STARTER_WORDS.filter((w) => String(html ?? "").includes(w));
/** A template part still to fill (data-fill), left in a page. */
export const unfilled = (/** @type {string} */ html) => /<[a-z][^>]*\sdata-fill(?=[\s>=\/])/i.test(String(html ?? ""));

/** Studio's Press module (the one validator and folder rule), or null on an older Studio version without it. */
export async function loadPress(dir) {
  const file = dir && path.join(dir, "server", "places", "lib", "press.mjs");
  if (!file || !fs.existsSync(file)) return null;
  const press = await import(pathToFileURL(file).href);
  // Story marks (press.mjs "STORY MARKS"): press-read.mjs's storyMarks() reads them the way the frame does. A Studio before them has none.
  const reader = path.join(dir, "server", "places", "lib", "press-read.mjs");
  let storyMarks = null;
  try { if (fs.existsSync(reader)) storyMarks = (await import(pathToFileURL(reader).href)).storyMarks ?? null; } catch { storyMarks = null; }
  return { ...press, storyMarks };
}

/** The Press folder, the way Studio reads it from its config ({ dir } or { why }); --press-folder overrides it. */
export function pressFolderOf(press, cfg, flags = {}) {
  if (flags["press-folder"]) return { dir: path.resolve(flags["press-folder"]) };
  if (!press?.pressDir) return { why: "This Studio is from before the Press." };
  return press.pressDir(cfg);
}

/** A post or journal id from a name: lowercase letters, digits and -, at most 64 (press.mjs's SLUG). */
export function slugOf(name) {
  const s = String(name ?? "").toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64).replace(/-+$/, "");
  return /^[a-z0-9]/.test(s) ? s : null;
}

/**
 * Where a record's link goes in a page a person reads (press.mjs's link shapes): an https address as it is, a change (a code result's
 * <repo>@<base>..<revision>, hosted or local) as its page in Studio, /work/change/<target>, which reads it from the checkout here and
 * offers the forge's own page beside it, a Needs you ref as /needs?ref=<ref>, a Studio path as it is. Anything else (a decision id) has
 * no address a reader can open, so it stays words. Returns the href or null.
 */
// Characters that would end or break a Markdown link's (href) are percent-encoded.
const safe = (u) => u.replace(/[\s()<>]/g, (c) => ({ " ": "%20", "(": "%28", ")": "%29", "<": "%3C", ">": "%3E" })[c] ?? encodeURIComponent(c));
export function hrefOf(link, press = null) {
  const t = String(link?.target ?? "");
  // A change made on another machine (changeLink's `elsewhere`) isn't in any folder this Studio reads: a hosted repo's goes to the
  // forge's own compare page, and a local-only one has no address a reader here can open, so it stays words.
  if (link?.elsewhere === true) {
    const hosted = /^([\w.-]+\.[a-z]{2,})\/([\w.-]+)\/([\w.-]+)@([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})$/i.exec(t);
    // GitLab's compare page is under /-/, as Studio's own forge links have it (briefing.mjs FORGES, change.mjs); other hosts' isn't.
    const compare = /^gitlab\.com$/i.test(hosted?.[1] ?? "") ? "/-/compare/" : "/compare/";
    return hosted ? `https://${hosted[1]}/${hosted[2]}/${hosted[3]}${compare}${hosted[4]}...${hosted[5]}` : null;
  }
  if (/^https:\/\/\S/.test(t)) return safe(t);
  if (t.startsWith("/") && !t.startsWith("//")) return safe(t);
  // A Needs you ref by Studio's own rule (press.NEED_REF, never a copy here).
  if (press?.NEED_REF?.test(t)) return `/needs?ref=${t}`;
  // A repo on another forge host keeps its own compare page (Studio links only GitHub's and GitLab's from the Change page).
  const other = /^([\w.-]+\.[a-z]{2,})\/([\w.-]+)\/([\w.-]+)@([0-9a-f]{7,64})\.\.([0-9a-f]{7,64})$/i.exec(t);
  if (other && !/^(?:github|gitlab)\.com$/i.test(other[1])) return `https://${other[1]}/${other[2]}/${other[3]}/compare/${other[4]}...${other[5]}`;
  if (/^[A-Za-z0-9][\w.-]{0,80}(?:\/[A-Za-z0-9][\w.-]{0,80}){0,2}@(?:[0-9a-f]{7,64}\.\.)?[0-9a-f]{7,64}$/.test(t)) return `/work/change/${t}`;
  return null;
}

/** A sentence with [words](mention:N) turned into [words](href), or just words where the link has no address. */
export function linkWords(text, links, press = null) {
  return String(text ?? "").replace(/\[([^\]]+)\]\(mention:(\d{1,3})\)/g, (all, words, n) => {
    const href = hrefOf(links?.[Number(n) - 1], press);
    return href ? `[${words}](${href})` : words;
  });
}

const q = (v) => JSON.stringify(String(v));
/** At most this many workstreams in a post's header (press.mjs LIMITS.workstreams). */
export const POST_STREAMS_MAX = 12;
export const OTHER_WORK = "Other work";
/** A workstream's name from the registry, else its id in words ("gift-cards" -> "Gift cards"), as Studio names a journal. */
export const nameOf = (id, streams) => (Array.isArray(streams) ? streams.find((x) => x?.id === id)?.name : null) || (String(id).charAt(0).toUpperCase() + String(id).slice(1).replace(/-/g, " "));
/** A post's section for one workstream: the lines under "## <its name>" up to the next heading; null when the post has no such section. */
export function sectionOf(body, name) {
  const lines = String(body ?? "").split("\n"), at = lines.findIndex((l) => l.trim() === `## ${name}`);
  if (at < 0) return null;
  const end = lines.findIndex((l, i) => i > at && /^##\s/.test(l));
  return lines.slice(at + 1, end < 0 ? undefined : end).join("\n").trim() || null;
}
const qlist = (xs) => `[${xs.map(q).join(", ")}]`;

/**
 * A finished post draft as the file Studio reads: front matter with only the Press fields, then one line per piece of work. The draft's
 * facts, rules and notes never reach the file. A post whose every line names one workstream names it; a post across several lists them all
 * (Studio reads a list, the first its main one) and tells each workstream's lines under its name ("## Payments"), then the rest
 * under "## Other work", so each workstream's journal takes its own section. `streams`: the registry's, for the names.
 */
export function renderPost(draft, { press = null, at = new Date(), streams = null } = {}) {
  const lines = (draft.lines ?? []).filter((l) => String(l.what ?? "").trim());
  const ws = [...new Set(lines.map((l) => l.workstream).filter(Boolean))];
  const whole = ws.length === 1 && lines.every((l) => l.workstream === ws[0]);
  const needs = press?.NEED_REF ? [...new Set(lines.flatMap((l) => (l.links ?? []).map((x) => String(x.target ?? ""))).filter((t) => press.NEED_REF.test(t)))] : [];
  const head = ["---", "kind: post", `date: ${draft.date}`, `author: ${draft.author}`, `title: ${q(String(draft.title ?? "").trim())}`];
  if (String(draft.summary ?? "").trim()) head.push(`summary: ${q(String(draft.summary).trim())}`);
  if (whole) head.push(`workstream: ${ws[0]}`);
  else if (ws.length) head.push(`workstream: ${qlist(ws.slice(0, POST_STREAMS_MAX))}`);
  if (needs.length) head.push(`needs: ${qlist(needs)}`);
  head.push(`at: ${at.toISOString().replace(/\.\d{3}Z$/, "Z")}`, "---", "");
  const item = (l) => `- ${linkWords(String(l.what).trim(), l.links, press)}`;
  if (whole || !ws.length) return head.join("\n") + lines.map(item).join("\n") + "\n";
  // A section for each workstream the header lists (at most POST_STREAMS_MAX); any beyond go with the rest, so no section is left where no
  // journal looks for it.
  const listed = ws.slice(0, POST_STREAMS_MAX), rest = lines.filter((l) => !l.workstream || !listed.includes(l.workstream));
  const parts = [...listed.map((w) => [`## ${nameOf(w, streams)}`, ...lines.filter((l) => l.workstream === w).map(item)].join("\n")),
    ...(rest.length ? [[`## ${OTHER_WORK}`, ...rest.map(item)].join("\n")] : [])];
  return head.join("\n") + parts.join("\n\n") + "\n";
}

/** What a post draft still lacks before it can be written (every reason), beyond the links its words leave unmarked. */
export function postGaps(draft) {
  const why = [];
  if (!String(draft.title ?? "").trim()) why.push("Give the post a title: the most important thing, in plain words.");
  if (!(draft.lines ?? []).some((l) => String(l.what ?? "").trim())) why.push("No line has its sentence yet: write each `what` (drop a line that isn't worth a reader's time).");
  why.push(...speakGaps([["The title", draft.title], ["The summary", draft.summary], ...(draft.lines ?? []).map((l, i) => [`Line ${i + 1}`, l.what])]));
  return why;
}

// Checks the plain-words rules (no row ids, the words 'qitem' or 'handoff', commit ids, test counts or command flags) so they don't rest
// on the writer's memory. Names what to change; the person reads names and plain words instead.
const BY_NAME = "say it in plain words, naming the agent or the person.", BY_RESULT = "say what was done or made, in plain words; link the work instead.";
const SPEAK = [[/\bqitem(?:-[\w-]+)?/i, "a row id or the word 'qitem'", BY_NAME], [/\bhand-?offs?\b/i, "'handoff'", BY_NAME],
  // A commit id: 7 to 40 hex characters with at least one digit and one letter, so words like "defaced" and numbers like 2030011 pass.
  [/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/, "a commit id", BY_RESULT],
  [/\b\d+\s+(?:tests?|checks?)\s+(?:pass(?:ed|es)?|fail(?:ed|s)?|green|red)\b/i, "a test count", BY_RESULT],
  [/(?:^|\s)--[a-z][\w-]*/, "a command flag", BY_RESULT]];
export function speakGaps(parts) {
  const why = [];
  for (const [where, text] of parts) for (const [re, what, fix] of SPEAK) {
    const m = re.exec(String(text ?? ""));
    if (m) why.push(`${where} has ${what} ("${m[0].trim()}"): ${fix}`);
  }
  return why;
}
/** A page's words as a person reads them: tags, the inert header block and styles removed. */
const pageWords = (html) => String(html).replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]*>/g, " ");

/** The versions of one piece already in a day: numbers 1 (the plain name), 2 (.r2), … */
function versions(dir, slug, ext) {
  const re = new RegExp(`^${slug.replace(/[-]/g, "\\-")}(?:\\.r([1-9]\\d{0,3}))?\\.${ext}$`);
  return (fs.existsSync(dir) ? fs.readdirSync(dir) : []).map((n) => re.exec(n)).filter(Boolean).map((m) => (m[1] ? Number(m[1]) : 1));
}

/**
 * File a piece as its next version in the Press: checked with Studio's own parsePiece first, never over a published file (a correction
 * is the next .rN). Returns { file, rel } or { invalid: reasons } (nothing written).
 */
export function fileNext(pressDir, { kind, date, slug }, text, press) {
  // Studio's own name rules before anything else, so an id never reaches a file pattern or a path unchecked.
  if (!press.realDate(date)) return { invalid: [`the date must be a real date, YYYY-MM-DD (got ${JSON.stringify(date)})`] };
  if (kind !== "front-page" && !(typeof slug === "string" && press.SLUG.test(slug))) return { invalid: [`its name must be lowercase letters, digits and -, at most 64 (got ${JSON.stringify(slug)})`] };
  const sub = kind === "front-page" ? "" : kind === "journal" ? "journals" : "posts";
  const ext = kind === "post" ? "md" : "html", base = kind === "front-page" ? "front-page" : slug;
  const dir = path.join(pressDir, date, sub);
  const next = Math.max(0, ...versions(dir, base, ext)) + 1;
  const name = next === 1 ? `${base}.${ext}` : `${base}.r${next}.${ext}`;
  const rel = path.join(date, sub, name);
  const got = press.parsePiece(rel, text, { size: Buffer.byteLength(text) });
  if (!got.ok) return { invalid: got.reasons };
  fs.mkdirSync(dir, { recursive: true });
  // A writer's temporary name starts with "." (press.mjs doesn't read those), then one rename, so Studio never sees half a file.
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  fs.writeFileSync(tmp, text, { flag: "wx" });
  try { fs.linkSync(tmp, path.join(dir, name)); } finally { fs.rmSync(tmp, { force: true }); }
  return { file: path.join(dir, name), rel, link: press.pieceLink({ date, kind, slug: kind === "front-page" ? null : slug }) };
}

// ---- a page's colours ----------------------------------------------------------------------------------------------------------
/** How a page's colours are written, said once for both notes and SKILL.md: Studio shows a page in the person's light or dark scheme. */
export const COLOUR_WORDS = Object.freeze({
  rule: "Write no page colours: Studio's frame then shows the page in the person's light or dark scheme. If you do set colours, set both: :root { color-scheme: light dark } with your dark colours in @media (prefers-color-scheme: dark) { … }.",
  gap: (/** @type {string} */ value) => `The page sets a light background (${value}) with no dark version, so it shows white in a dark Studio. Write no page colours (Studio then follows the person's light or dark), or add the dark ones: :root { color-scheme: light dark } and @media (prefers-color-scheme: dark) { … }.`,
  ink: (/** @type {string} */ value) => `The page sets dark text (${value}) with no dark version, so in a dark Studio it's dark text on a dark page. Write no page colours (Studio then follows the person's light or dark), or add the dark ones: :root { color-scheme: light dark } and @media (prefers-color-scheme: dark) { … }.`,
});
const LIGHT_NAMES = new Set(["white", "snow", "ivory", "ghostwhite", "whitesmoke", "floralwhite", "linen", "beige", "seashell", "oldlace", "mintcream", "azure", "aliceblue", "honeydew", "lavenderblush", "cornsilk", "lightyellow"]);
const DARK_NAMES = new Set(["black"]);
/** A colour's channels [r, g, b] from #rgb[a], #rrggbb[aa], rgb()/rgba() or a known name; null when it isn't one of those. */
function channels(v) {
  const t = String(v).trim().toLowerCase();
  if (LIGHT_NAMES.has(t)) return [255, 255, 255];
  if (DARK_NAMES.has(t)) return [0, 0, 0];
  let m = /^#([0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(t);
  if (m) { const h = m[1].length <= 4 ? [...m[1].slice(0, 3)].map((c) => c + c).join("") : m[1].slice(0, 6); return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16)); }
  if ((m = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/.exec(t))) return [m[1], m[2], m[3]].map((x) => Math.min(255, Number(x)));
  return null;
}
/** Relative lightness 0..1 of [r, g, b]. */
const lightnessOf = (rgb) => { const lin = rgb.map((c) => { const x = c / 255; return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4; }); return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2]; };
/** The colour tokens in a CSS value, with var(--name[, fallback]) read through the page's own custom properties (one level). */
function colourTokens(value, vars) {
  const v = String(value).replace(/var\(\s*(--[\w-]+)\s*(?:,\s*([^)]*))?\)/gi, (_m, name, fb) => ` ${vars.get(name.toLowerCase()) ?? ""} ${fb ?? ""} `);
  return v.match(/#[0-9a-f]{3,8}\b|rgba?\([^)]*\)|[a-z]+/gi) ?? [];
}
/**
 * A page that sets its own colours with no dark rule doesn't follow a dark Studio: a light background shows white, and dark text with no
 * background of its own is dark on dark. Returns the reasons it isn't filed: [] when it sets neither, or has a prefers-color-scheme: dark
 * rule. Colours are read from <style> and style="", directly or through the page's custom properties (--bg: #fff; background: var(--bg)).
 * Dark text means a near-neutral grey or black (an accent like a blue link is left alone).
 */
export function colourGaps(html) {
  const s = String(html ?? "");
  if (/@media[^{]*prefers-color-scheme\s*:\s*dark/i.test(s)) return [];
  const css = [...s.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).concat([...s.matchAll(/\sstyle\s*=\s*("([^"]*)"|'([^']*)')/gi)].map((m) => m[2] ?? m[3] ?? "")).join(";");
  const vars = new Map([...css.matchAll(/(--[\w-]+)\s*:\s*([^;}]+)/g)].map((m) => [m[1].toLowerCase(), m[2].trim()]));
  for (const d of css.matchAll(/background(?:-color)?\s*:\s*([^;}]+)/gi))
    for (const tok of colourTokens(d[1], vars)) { const c = channels(tok); if (c && lightnessOf(c) > 0.8) return [COLOUR_WORDS.gap(tok)]; }
  for (const d of css.matchAll(/(?<![\w-])color\s*:\s*([^;}]+)/gi))
    for (const tok of colourTokens(d[1], vars)) { const c = channels(tok); if (c && lightnessOf(c) < 0.2 && Math.max(...c) - Math.min(...c) < 40) return [COLOUR_WORDS.ink(tok)]; }
  return [];
}

/** A lead's own page (journal or front page): where it goes, from its header; checked and filed as the next version. */
export function filePage(pressDir, text, want, press) {
  const hd = press.htmlHeader(text);
  if (!hd.ok) return { invalid: hd.reasons };
  const h = hd.header;
  if (h.kind !== want) return { invalid: [`its header says kind ${JSON.stringify(h.kind)}, so it isn't a ${want}`] };
  const slug = want === "journal" ? h.workstream : null;
  if (want === "journal" && !(typeof slug === "string" && press.SLUG.test(slug))) return { invalid: ["a journal's header names its workstream (lowercase letters, digits and -)"] };
  if (!press.realDate(h.date)) return { invalid: ["its header's date must be a real date, YYYY-MM-DD"] };
  // The band's list of what finished quotes the rows' own words (a change id, a flag): it's the records, not the writer's prose, so the
  // speak check reads the page without it.
  const speak = speakGaps([["The page", pageWords(withoutFinishedList(text))], ["Its title", h.title], ["Its summary", h.summary]]);
  if (speak.length) return { invalid: speak };
  // A page painted light with no dark version reads white in a dark Studio: fixed before it's written.
  const colours = colourGaps(text);
  if (colours.length) return { invalid: colours };
  // A front page's story marks feed its Cards view: a mark Cards would leave out is fixed before it's written. Every front page keeps
  // its band (which 24 hours it covers) and marks its stories, or its quiet line on a quiet day; a starter page's parts are all filled.
  let cards = null;
  if (want === "front-page") {
    if (unfilled(text)) return { invalid: ["the page still has a starter part marked data-fill: fill it and remove its data-fill, or delete the part"] };
    const left = starterWords(text);
    if (left.length) return { invalid: [`the page still has the starter's words (${left.map((w) => JSON.stringify(w)).join(", ")}): put the day's own words in their place, in the text and in data-title, data-summary and data-workstream, or delete the part`] };
    if (typeof press.storyMarks !== "function") cards = { unchecked: true };
    else {
      const m = press.storyMarks(text);
      if (m.why.length) return { invalid: m.why.map((w) => `Cards would leave out ${w}`) };
      const gaps = [...(m.band ? [] : ["the page has no band: mark the line that names its 24 hours data-band"]),
        ...(m.stories.length || m.quiet ? [] : ["no story is marked for Cards: put each story in an <article data-story data-title=\"…\" data-summary=\"…\">, or, on a quiet day, mark the quiet line data-quiet"])];
      if (gaps.length) return { invalid: gaps };
      cards = { stories: m.stories.length, briefs: m.briefs, lead: m.stories.some((x) => x.lead), band: m.band };
    }
  }
  const got = fileNext(pressDir, { kind: want, date: h.date, slug }, text, press);
  return got.file && cards ? { ...got, cards } : got;
}

/**
 * The newest readable version of each piece in a day folder's sub-folder, parsed by Studio's rules; unreadable ones with their reasons.
 * `until` (ms): only versions written by then count, so a window's reader gets the newest version inside it. A correction filed just after
 * the window would otherwise stand in for the version it corrects and then fall outside, and the piece would be missing altogether.
 */
export function readDay(pressDir, date, sub, press, { until = undefined, all = false } = {}) {
  const dir = path.join(pressDir, date, sub), best = new Map(), broken = [];
  for (const name of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (name.startsWith(".")) continue;
    const file = path.join(dir, name);
    let st; try { st = fs.lstatSync(file); } catch { continue; }
    if (!st.isFile()) continue;
    const got = press.parsePiece(path.join(date, sub, name), fs.readFileSync(file, "utf8"), { size: st.size, mtimeMs: st.mtimeMs });
    if (!got.ok) { broken.push({ file: path.join(date, sub, name), reasons: got.reasons }); continue; }
    if (until !== undefined) { const t = Date.parse(got.piece.at ?? ""); if (Number.isFinite(t) && t > until) continue; }
    const key = all ? name : got.piece.slug ?? got.piece.kind;
    if (!best.has(key) || best.get(key).rev < got.piece.rev) best.set(key, got.piece);
  }
  return { pieces: [...best.values()].sort((a, b) => String(a.slug).localeCompare(String(b.slug))), broken };
}

/**
 * Posts written in (since, until] (ms), across the owner days that window touches, each the newest version of its slug: the 05:00 post's
 * window (its own day's posts, linked from the team's post).
 */
export function postsInWindow(pressDir, { since, until, timeZone, all = false }, press) {
  const pieces = [], broken = [];
  for (const d of daysOf(since, until, timeZone)) {
    const r = readDay(pressDir, d, "posts", press, { until, all });   // the newest version inside the window, never one written after it
    broken.push(...r.broken);
    for (const x of r.pieces) { const t = Date.parse(x.at ?? ""); if (Number.isFinite(t) && t > since && t <= until) pieces.push(x); }
  }
  return { pieces: pieces.sort((a, b) => String(a.at).localeCompare(String(b.at))), broken };
}

/** The owner days a window (since, until] (ms) touches, oldest first. */
function daysOf(since, until, timeZone) {
  const day = (t) => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(t));
  const days = new Set([day(until)]);
  for (let t = since; t < until; t += 3 * 3600000) days.add(day(t));
  return [...days].sort();
}

// ---- a team's daily post and the work after it ------------------------------------------------------------------------------------
// A team's daily post (the one `draft post` drafts) is told apart from any other post by a record `write post` keeps of it: the team,
// the post and the window the post covered ({ team, post, since, until }). The records live in Studio's data folder
// (<data folder>/press-daily/<team>.json, newest first, the last few weeks), outside every Files root, so Files never shows them. A
// missing or unreadable file is no record. The window's end (until) is when the draft gathered the work, not when the post was written,
// so work finished between the two is in the next window, never in neither.
const DAY_MS = 86400000, KEEP_MS = 28 * DAY_MS, KEEP_MAX = 60, TEAM = /^[a-z0-9][a-z0-9._-]*$/i;

/** Where the daily posts' records live: <Studio's data folder>/press-daily, or null when the data folder isn't known. */
export const dailyRecordsOf = (dataDir) => (dataDir ? path.join(dataDir, "press-daily") : null);

/** A team's records, newest first ([] when there's no file or it can't be read). */
function teamRecords(file) {
  try { const j = JSON.parse(fs.readFileSync(file, "utf8")); return Array.isArray(j) ? j.filter((r) => r && typeof r === "object") : []; } catch { return []; }
}

/**
 * Record a daily post in the records folder (`records`, from dailyRecordsOf), keeping the team's last few weeks. Written atomically (a
 * temporary file, then a rename). Returns the record file's path, or null when there's no records folder, no usable team name, or the
 * window isn't two real times.
 */
export function recordDaily(records, rel, { team, since, until }) {
  const s = Date.parse(since ?? ""), u = Date.parse(until ?? "");
  if (!records || typeof team !== "string" || !TEAM.test(team) || !rel || !Number.isFinite(s) || !Number.isFinite(u) || s >= u) return null;
  fs.mkdirSync(records, { recursive: true });
  const file = path.join(records, `${team}.json`);
  const rec = { team, post: rel, since: new Date(s).toISOString(), until: new Date(u).toISOString() };
  const kept = [rec, ...teamRecords(file).filter((r) => r.post !== rel && Date.parse(r.until ?? "") > u - KEEP_MS)]
    .sort((a, b) => Date.parse(b.until) - Date.parse(a.until)).slice(0, KEEP_MAX);
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(kept, null, 1) + "\n"); fs.renameSync(tmp, file); } catch (e) { fs.rmSync(tmp, { force: true }); throw e; }
  return file;
}

// What `draft post` last gathered for each team and writer (<data folder>/press-daily-drafts/, one file per save, never rewritten by another's), so a daily post still records its window when the writer
// rewrote the draft file and lost its `daily` block.
const draftsOf = (records) => `${records}-drafts`;
function draftsKept(records) {
  let names = []; try { names = fs.readdirSync(draftsOf(records)).filter((n) => n.endsWith(".json")); } catch { return []; }
  const saved = names.map((n) => { try { return JSON.parse(fs.readFileSync(path.join(draftsOf(records), n), "utf8")); } catch { return null; } })
    .filter((d) => d && typeof d.team === "string" && TEAM.test(d.team) && Number.isFinite(Date.parse(d.since ?? "")) && Number.isFinite(Date.parse(d.until ?? "")))
    .sort((a, b) => Date.parse(a.until) - Date.parse(b.until));
  // A team's drafts by one writer on one day are one window: the earliest start and end saved, so whichever is posted, nothing is skipped.
  const days = new Map();
  for (const d of saved) {
    const key = JSON.stringify([d.team, d.author, d.date]), had = days.get(key);
    days.set(key, had ? { ...d, since: Date.parse(had.since) < Date.parse(d.since) ? had.since : d.since, until: had.until } : d);
  }
  return [...days.values()];
}

/** Keep a daily draft's window (draftsKept answers a day's earliest).
 *  Another day's draft never replaces it (the earlier one may still be unposted); this writer's month-old ones are cleared. */
export function keepDraft(records, { team, pod, rig, date, author, since, until }) {
  // A digest of the exact address: seats may differ only in "_", "-" or case, and each keeps its own.
  const who = author ? createHash("sha256").update(String(author)).digest("hex").slice(0, 16) : "";
  if (!records || !who || !/^\d{4}-\d{2}-\d{2}$/.test(date ?? "") || typeof team !== "string" || !TEAM.test(team)) return;
  // Each window saved has its own file, so drafts saved at once can't undo each other: nothing is read before writing.
  const dir = draftsOf(records), file = path.join(dir, `${team}.${who}.${date}.${Date.parse(since)}-${Date.parse(until)}.json`);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ team, pod, ...(rig ? { rig } : {}), date, author, since, until }) + "\n");
  fs.renameSync(tmp, file);
  for (const n of fs.readdirSync(dir)) {
    const day = n.startsWith(`${team}.${who}.`) ? Date.parse(n.slice(team.length + who.length + 2, team.length + who.length + 2 + "YYYY-MM-DD".length)) : NaN;
    if (day < Date.parse(date) - KEEP_MS) fs.rmSync(path.join(dir, n), { force: true });
  }
}

/** The window of a post with no `daily` block that is a kept draft's: this writer's, under the team's id (or its bare pod name, when only
 *  one team fits), gathered in the last 7 days. A post that says its day gets that day's. One that doesn't could be any draft not yet
 *  posted, so it takes the newest one's day and the earliest one's window: work is told twice rather than never. With none left unposted,
 *  only a post that says its day is a draft's (a correction). `pod`: the post named only its team's pod (and perhaps its `rig`), which
 *  fits only when one team does. null: some other post. */
export function keptDraft(records, { id = null, pod = null, rig = null, date, author, now }) {
  if (!records || !(id || pod)) return null;
  const mine = draftsKept(records).filter((d) => d.author === author && (!date || d.date === date) && Date.parse(d.until) > now - 7 * DAY_MS)
    .sort((a, b) => Date.parse(a.until) - Date.parse(b.until));
  let fits = id ? mine.filter((d) => d.team === id) : [];
  if (!fits.length) {
    // A whole rig's draft names its rig as its team, so that name can mean it or a pod of the same name.
    const name = id ?? pod;
    fits = mine.filter((d) => (d.pod === name || (d.pod === "@rig" && slugOf(d.rig) === name)) && (!rig || d.rig === rig));
    if (new Set(fits.map((d) => d.team)).size > 1) return null;
  }
  if (!fits.length) return null;
  const posted = Math.max(0, ...teamRecords(path.join(records, `${fits[0].team}.json`)).map((r) => Date.parse(r.until ?? "") || 0));
  const open = fits.filter((d) => Date.parse(d.until) > posted);
  if (!date && !open.length) return null;
  return { ...(open[0] ?? fits.at(-1)), date: fits.at(-1).date };
}

/** The daily posts' records in a window (since, until] of their own `until`, each whose post is still in the Press: [{ team, post, since,
 *  until }], oldest first. No records folder, or none readable: []. */
export function dailyPosts(pressDir, { since, until, records = null }) {
  if (!records) return [];
  let names = []; try { names = fs.readdirSync(records).filter((n) => n.endsWith(".json")); } catch { return []; }
  const out = [];
  for (const n of names) for (const r of teamRecords(path.join(records, n))) {
    const t = Date.parse(r.until ?? "");
    if (typeof r.team !== "string" || typeof r.post !== "string" || !Number.isFinite(t) || t <= since || t > until || !fs.existsSync(path.join(pressDir, r.post))) continue;
    out.push({ team: r.team, post: r.post, since: r.since ?? null, until: t });
  }
  return out.sort((a, b) => a.until - b.until);
}

/** The writer of the very post version `rel` names in the Press (its header's author), or null when it can't be read. */
export function postAuthor(pressDir, rel, press) {
  try { const text = fs.readFileSync(path.join(pressDir, rel), "utf8"); const got = press.parsePiece(rel, text, { size: Buffer.byteLength(text) }); return got?.ok ? got.piece?.author ?? got.header?.author ?? null : null; } catch { return null; }
}

/** The rig of a seat's address (member@rig, or member@rig@host for a seat on another machine). */
export const rigOf = (seat) => String(seat ?? "").split("@")[1] ?? null;

/**
 * Where a team's unposted work starts (ms): the end of the window its last daily post covered, within 7 days of `now`, from the records
 * folder (`records`). Another post the team or anyone writes later (a story about one finished piece) doesn't move it. No record (none
 * kept, or no records folder): the team's last post by when it was written; none at all: the last 24 hours. Returns { since, post (its
 * Press path, or null), from: "daily" | "post" | "day" }. `legacy` ([{ id, rig }]): the ids this team's posts had before every id named
 * its rig; one filed under such an id is this team's when its author is of that rig (or the id was another rig's own), and every version
 * of such an id is read, so one hidden behind another rig's newer version still counts.
 */
export function unpostedSince(pressDir, { team, now, timeZone, records = null, date = null, legacy = [] }, press) {
  const week = now - 7 * DAY_MS;
  // legacy: the ids this team's posts had before (digests.mjs legacyIdsOf), each with the rig its writer must be in (null: any; an id
  // that already names the rig). Its window and its versions carry on under the new id, never from another rig's same-named pod.
  const old = (Array.isArray(legacy) ? legacy : []).filter((x) => x && typeof x.id === "string" && x.id !== team);
  // A post's writer, from the very version named (a record names the one it wrote; two rigs' posts under one old id are versions of
  // one name, so the newest says nothing about an older one).
  const authors = new Map();
  const authorOf = (/** @type {string} */ rel) => {
    if (!authors.has(rel)) authors.set(rel, postAuthor(pressDir, rel, press));
    return authors.get(rel);
  };
  const ours = (/** @type {string} */ id, /** @type {string} */ rel) => id === team || old.some((x) => x.id === id && (x.rig == null || rigOf(authorOf(rel)) === x.rig));
  // `date`: the owner day the new post files under. The team's post already in that day's slot is the post this one corrects (a .r2), so
  // the window never starts at its end (a correction would narrow to "since this morning" and replace the day's post with less): it starts
  // where the team's last post from an EARLIER day ended, or, with none, where this day's own post started.
  const sameDay = (/** @type {string} */ rel) => !!date && String(rel ?? "").startsWith(`${date}/`);
  const all = dailyPosts(pressDir, { since: week, until: now, records }).filter((r) => ours(r.team, r.post));
  const daily = all.filter((r) => !sameDay(r.post)).at(-1);
  if (daily) return { since: daily.until, post: daily.post, from: "daily" };
  const today = all.find((r) => sameDay(r.post) && Number.isFinite(Date.parse(r.since ?? "")));
  if (today) return { since: Date.parse(today.since), post: today.post, from: "daily" };
  const prev = postsInWindow(pressDir, { since: week, until: now, timeZone, all: old.length > 0 }, press).pieces.filter((x) => ours(x.slug, x.rel) && !sameDay(x.rel)).at(-1);
  // A last post under an old id with no record of its window (filed before records were kept, or its record lost): it may have waited
  // hours after its draft, and a same-named team in another rig may have filed over it, so the window starts a day before it was
  // written: work is told twice rather than never.
  const early = prev && records && prev.slug !== team ? DAY_MS : 0;
  return prev ? { since: Date.parse(prev.at) - early, post: prev.rel, from: "post" } : { since: now - DAY_MS, post: null, from: "day" };
}

/** The addresses a post's words link to (its Markdown links and bare https addresses). */
const linkedFrom = (body) => [...String(body ?? "").matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]).concat(String(body ?? "").match(/https:\/\/[^\s)"'<>\]]+/g) ?? []);
/** Where a team's line points, as a post would link it: its links (a decision or a Needs you item is shared by many, so not those) and
 *  its own Work item. */
const lineHrefs = (l, press) => [...(l.links ?? []).filter((x) => !["decision", "need"].includes(x.kind)), ...(l.facts?.item ? [{ target: `/work/item/${encodeURIComponent(l.facts.item)}` }] : [])]
  .map((x) => hrefOf(x, press)).filter(Boolean);

export const brief = (p, press) => ({ id: p.slug, title: p.title, summary: p.summary, author: p.author, workstream: p.workstream, at: p.at,
  link: press.pieceLink({ date: p.date, kind: p.kind, slug: p.slug }), needs: p.needs, ...(p.body != null ? { text: p.body.trim() } : {}) });

/** The header block a lead's page starts from: the exact fields, to fill in (title, summary) and keep (the rest). */
export function headerBlock(press, fields) {
  return `<script type="${press.MEDIA_TYPE}">${JSON.stringify(fields)}</script>`;
}

/**
 * The notes a workstream's lead writes the journal from (not the page): today's posts about the workstream, the posts that name no
 * workstream (read them and decide), and the header to start the page with.
 */
export function draftJournal(pressDir, { workstream, date, author, timeZone = "UTC", until = Date.now(), at = PRESS_TIMES.journal, streams = null }, press) {
  // The journal's window starts where this workstream's previous journal was written (as a post's starts at the team's last post), else at
  // the day before's journal time (06:00), so consecutive journals tile and none counts a post twice or misses one. It runs up to now, and
  // for an earlier day (a backfill) to that day's own journal time. The morning's posts (05:00) are in it, and so are the day before's
  // posts written after its journal: drewOn names those as <the day before>/<id> when Studio reads that (press.mjs dayBeforeId), so they
  // nest under this journal and lead up to this morning; an older Studio's rules refuse that form, so there they're linked in the words.
  const today = dayIn(timeZone, new Date(Number(until)));
  const end = date < today ? Math.min(Number(until), localAt(date, timeZone, at.hh, at.mm)) : Number(until);
  const last = lastJournalAt(pressDir, { workstream, before: end, date, press });
  const since = last ?? localAt(dayBack(date), timeZone, at.hh, at.mm);
  const { pieces, broken } = postsInWindow(pressDir, { since, until: end, timeZone }, press);
  // A post is about this workstream when it lists it (a post across several lists each, with a section per workstream: the journal gets
  // that section only).
  const listed = (p) => (Array.isArray(p.workstreams) && p.workstreams.length ? p.workstreams : p.workstream ? [p.workstream] : []);
  const mine = pieces.filter((p) => listed(p).includes(workstream)), unfiled = pieces.filter((p) => !listed(p).length);
  // A post with a section for this workstream (one across several, or one with an "Other work" part) gives this journal that section only.
  // The heading is looked up by the workstream's current name: renamed since the post, the journal gets the whole post.
  const withDay = (p) => { const sec = sectionOf(p.body, nameOf(workstream, streams));
    return { ...brief(p, press), date: p.date, link: press.pieceLink({ date: p.date, kind: "post", slug: p.slug }), ...(sec ? { section: sec } : {}) }; };
  return { kind: "journal", date, workstream, author,
    posts: mine.map(withDay), unfiledPosts: unfiled.map(withDay),
    header: headerBlock(press, { kind: "journal", date, author, workstream, title: "", summary: "", drewOn: [...mine.filter((p) => p.date === date).map((p) => p.slug),
      ...(typeof press.dayBeforeId === "function" ? mine.filter((p) => p.date === dayBack(date)).map((p) => `${p.date}/${p.slug}`) : [])] }),
    links: { post: press.pieceLink({ date, kind: "post", slug: "<id>" }), needs: "/needs?ref=<ref>" },
    ...(broken.length ? { unreadable: broken } : {}),
    ...(mine.length || unfiled.length ? {} : { empty: "No post about this workstream today. A quiet day is a few lines, or no journal." }),
    note: "These are your notes, not the page: the posts since yesterday morning, last night's included. Write the journal as the story of the workstream's day in your own words, with the header above at the top (fill title and summary; drewOn lists the posts it draws on, the day before's as <that day>/<id>: take out any you don't use; link each post you lean on in the words), then write journal <your page>. " + COLOUR_WORDS.rule };
}

/** How far the day's front page tells (ms: its newest version's header `at`, the band's end its draft recorded, else the file's time for
 *  an older page without one), or null when there's none.
 *  A version that can't be read still counts as written, at its file's time. */
function frontPageWritten(pressDir, date, press) {
  const dir = path.join(pressDir, date);
  let names = []; try { names = fs.readdirSync(dir).filter((n) => /^front-page(?:\.r\d+)?\.html$/.test(n)); } catch { return null; }
  if (!names.length) return null;
  const rev = (n) => Number(/\.r(\d+)\.html$/.exec(n)?.[1] ?? 1), newest = names.sort((a, b) => rev(b) - rev(a))[0], file = path.join(dir, newest);
  let st; try { st = fs.statSync(file); } catch { return null; }
  let at = NaN; try { const got = press.parsePiece(path.join(date, newest), fs.readFileSync(file, "utf8"), { size: st.size, mtimeMs: st.mtimeMs }); at = Date.parse(got.piece?.at ?? ""); } catch { /* the file's time */ }
  return Number.isFinite(at) ? at : st.mtimeMs;
}
/** A time as a person reads it on a page, in the owner's zone ("Sat 00:44"). */
const fmtAt = (/** @type {number} */ t, /** @type {string} */ timeZone) => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(new Date(t));

/** A day's hh:mm in a zone, as a UTC instant (ms), daylight saving included (the offset read at the instant itself, twice). */
export function localAt(date, timeZone, hh, mm) {
  const offMin = (t) => { const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(t)).map((x) => [x.type, x.value])); return (Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t) / 60000; };
  const g = Date.parse(`${date}T${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}:00Z`);
  return g - offMin(g - offMin(g) * 60000) * 60000;
}
const dayBack = (/** @type {string} */ d) => new Date(Date.parse(`${d}T12:00:00Z`) - 86400000).toISOString().slice(0, 10);
const dayIn = (/** @type {string} */ tz, /** @type {Date} */ t) => new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
/** When this workstream's last journal before `before` was written (its header's at, else the file's time), from the three days before
 *  `date` (never `date`'s own: that's this edition's journal, which a second draft the same morning revises, so its window stays); null when
 *  there's none. */
function lastJournalAt(pressDir, { workstream, before, date, press }) {
  let best = null;
  for (let d = dayBack(date), i = 0; i < 3; i++, d = dayBack(d)) for (const j of readDay(pressDir, d, "journals", press).pieces) {
    const t = Date.parse(j.at ?? "");
    if (j.slug === workstream && Number.isFinite(t) && t < before && (best === null || t > best)) best = t;
  }
  return best;
}

/** A quiet day's entry, post or front page: one line that nothing's new; the decisions waiting
 *  on the person, linked to their Needs you cards, only if any; when work picks up, only when that's known. No reminder of its own and
 *  no new question: the questions stay in Needs you. A run that failed or couldn't read isn't a quiet day and never writes this. */
export const QUIET_WORDS = Object.freeze({
  head: "A quiet day: nothing new since yesterday.",
  waiting: (/** @type {number} */ n) => `${n} decision${n === 1 ? " is" : "s are"} waiting on you:`,
  howTo: `"A quiet day: nothing new since yesterday." Then, only if any decisions wait on the person, "<n> decisions are waiting on you:" with a link to each one's Needs you card (the needs list below). Then, only when you know it, when work picks up: "Work picks up again when you answer <the question>." or "…on Monday at 9:00 AM." Nothing else; no new question.`,
});

/** The front page's words before any writing. */
export const FRONT_WORDS = Object.freeze({
  already: "Today's front page is already written. Write a correction only if something in it is wrong; it keeps the earlier version.",
  // A run before the morning's front-page time (a reminder that came late, after a restart): the page whose 24 hours have ended.
  notYet: (/** @type {string} */ to) => `This morning's front page isn't due yet, so this run is for the page whose 24 hours have ended (to ${to}), and that page is already written. Nothing to write now: this morning's page is written at its own time.`,
  early: (/** @type {string} */ to) => `This morning's front page isn't due yet, so these notes are for the page whose 24 hours have ended (to ${to}). Write that page now; this morning's is written at its own time.`,
  // A page for this day was written before its 24 hours ended: the whole page now, as its next version.
  earlier: (/** @type {string} */ at) => `A page for this day was written at ${at}, before its 24 hours ended. Write the whole page now from these notes: it's filed as a new version, and the Press shows it in place of the early one.`,
  // A quiet day still gets its page (a missing page reads as broken; the morning brief is a promise).
  quiet: (/** @type {string} */ from, /** @type {string} */ to) => `Nothing happened since yesterday morning (no posts, journals, work finished since a team's last post or new waiting items between ${from} and ${to}). Write the short quiet-day page: ${QUIET_WORDS.howTo}`,
  // Work a team finished after its last daily post: no piece tells it yet, so the page does, from the team's own records.
  sinceLastPost: "sinceLastPost is work each team finished after its last daily post, read from the team's records: no post tells it yet. Write it as you would a post's stories, under the team's name (its label), as finished since its last post, each line linked down to the work (its links), as a post's lines are. Work a post in the band already links is left out, so it's told once, from that post. A team marked noPost writes no daily post: its lines are its work in the band, told the same way.",
  startPage: "Start from `page`: the starter front page, with your header, band and dateline already in. Keep its style. Put this location's paper name in the masthead, then fill each part marked data-fill with today's words and remove its data-fill, or delete the part; give the header a title and summary. Or write your own page by the same rules: it works in light and dark, it keeps the band (data-band), and it marks its stories for Cards (data-story), or its quiet line (data-quiet) on a quiet day.",
  couldnt: (/** @type {string} */ what) => `Couldn't read ${what}. That doesn't mean the day was quiet: write what you can, and say near the top, in the person's words, what they should check (for Needs you: "Needs you wasn't checked for this page: open Needs you to see what's waiting on you.").`,
});

/** The Press's times of day in the owner's zone: the teams' posts at 05:00 (they tell the night), the workstreams' journals at 06:00, the
 *  front page at 07:00, for catching up each morning on what agents did overnight. Each piece's window ends at its own run. */
export const PRESS_TIMES = Object.freeze({ post: Object.freeze({ hh: 5, mm: 0 }), journal: Object.freeze({ hh: 6, mm: 0 }), front: Object.freeze({ hh: 7, mm: 0 }) });
const hm = (/** @type {{ hh: number, mm: number }} */ t) => `${String(t.hh).padStart(2, "0")}:${String(t.mm).padStart(2, "0")}`;

/** The window the front page's band names: the 24 hours to the front page's time (07:00) on the day, in the owner's time zone.
 *  `until` (ms): a page written by hand at another time covers from the same start up to then, and says so: later in its day ("…to Wed
 *  13:10"), or before its 24 hours have ended ("…to Wed 00:44"), never a cutoff it didn't reach. */
export function band(date, timeZone, until = null) {
  const fmt = (d) => new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
  // The front page's time on a day in that zone: the UTC instant whose local time there is that (localAt reads the offset at the candidate
  // instant itself, so a morning the clocks change is right too); the band starts at the day before's, so it holds 23 or 25 hours then.
  const cutoff = (/** @type {string} */ d) => localAt(d, timeZone, PRESS_TIMES.front.hh, PRESS_TIMES.front.mm);
  const from = cutoff(dayBack(date));
  const to = Number.isFinite(until) && Number(until) > from ? Math.floor(Number(until) / 60000) * 60000 : cutoff(date), hours = Math.round((to - from) / 3600000);
  return { from: new Date(from).toISOString(), to: new Date(to).toISOString(), fromWords: fmt(new Date(from)), toWords: fmt(new Date(to)), timeZone, words: `SINCE YESTERDAY MORNING · ${hours} hours · ${fmt(new Date(from))} to ${fmt(new Date(to))}` };
}

/** How long before its time (07:00) the daily reminder's run waits for it instead of writing the page before: a reminder can fire a moment
 *  before its minute. Short enough for an agent's command to wait through (under a two-minute command limit). */
export const FRONT_WAIT_MS = 90_000;
/**
 * Which front page a run writes, and up to when it counts: { date, until (ms, or null for the band's own cutoff), early }.
 * A page always covers a window that has ended. A run before this morning's front-page time (a reminder delivered late, after a restart or
 * a machine that was off) writes the previous page, whose 24 hours are complete (early: true), never this morning's for a window with hours
 * still to run: an early page would stand as "today's", unfinished. From the time on (a late run, or one by hand later in the day) it's
 * today's, up to now. A reminder that fires a moment early waits for the time first (frontWaitMs), so it writes this morning's whole page.
 * `date` (--date) and `throughNow` (--through-now) are a person's explicit choice: kept, with the band honest about where it ends.
 */
export function frontPageDay(timeZone, now, { date = null, throughNow = false } = {}) {
  const today = dayIn(timeZone, new Date(now)), at = localAt(today, timeZone, PRESS_TIMES.front.hh, PRESS_TIMES.front.mm);
  if (date) return { date, until: throughNow || date === today ? now : null, early: false };
  if (throughNow || now >= at) return { date: today, until: now, early: false };
  return { date: dayBack(today), until: null, early: true };
}
/** How long the daily run waits before choosing its page: up to FRONT_WAIT_MS when it's that close before this morning's time, so the
 *  reminder that fires a moment early writes the morning's whole page; 0 otherwise, and always for a person's own choice (date,
 *  throughNow). */
export function frontWaitMs(timeZone, now, { date = null, throughNow = false } = {}) {
  if (date || throughNow) return 0;
  const at = localAt(dayIn(timeZone, new Date(now)), timeZone, PRESS_TIMES.front.hh, PRESS_TIMES.front.mm);
  return now < at && at - now <= FRONT_WAIT_MS ? at - now : 0;
}

/**
 * The notes the location's top lead writes the front page from (not the page): today's journals, the posts no journal used, the Needs
 * you refs today's pieces link, the band's exact words, and the header to start from.
 */
export function draftFrontPage(pressDir, { date, author, timeZone, open = [], needsUnread = null, sinceLastPost = [], teamsUnread = [], until = null, figures = null, now = Date.now(), early = false }, press) {
  // The page covers its own window (the band: the 24 hours to its time on the day, 07:00 in the owner's time zone, or up to its run when it
  // runs later). That window spans the day before's folder and this morning's, and a piece written after it isn't in it.
  // So the notes take both days' pieces and keep those written within the band (by the header's `at`, else the file's time).
  const b = band(date, timeZone, until), from = Date.parse(b.from), to = Date.parse(b.to);
  const prev = new Date(Date.parse(`${date}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  const inBand = (x) => { const t = Date.parse(x.at ?? ""); return Number.isFinite(t) && t > from && t <= to; };   // (from, to]: a piece at the cutoff is on one page
  // Each piece's newest version written within the band (a correction filed after the page's time never hides the version it corrects).
  const read = (d, sub) => readDay(pressDir, d, sub, press, { until: to });
  const jd = [read(prev, "journals"), read(date, "journals")], pd = [read(prev, "posts"), read(date, "posts")];
  const inBandJournals = jd.flatMap((r) => r.pieces).filter(inBand), posts = pd.flatMap((r) => r.pieces).filter(inBand);
  // One journal per workstream: the newest day's (this morning's over the day before's), then the newest written that day. The day
  // before's journal corrected just after its own page closed falls in this band too, and must never stand beside today's, or in its place.
  const desk = new Map();
  for (const j of inBandJournals) { const had = desk.get(j.slug); if (!had || j.date > had.date || (j.date === had.date && Date.parse(j.at ?? "") > Date.parse(had.at ?? ""))) desk.set(j.slug, j); }
  const journals = [...desk.values()];
  // A journal's drewOn names its own day's posts by id and the day before's as <that day>/<id>. Only the journals shown count: a post only
  // the set-aside one drew on (the day before's correction) is in no journal on this page, and today's journal starts after that
  // correction, so it's told here as another post or nowhere.
  const used = new Set(journals.flatMap((x) => (x.drewOn ?? []).map((id) => (String(id).includes("/") ? String(id) : `${x.date}/${id}`))));
  const other = posts.filter((x) => !used.has(`${x.date}/${x.slug}`));
  // What's waiting on people: every open Needs you item (its title and workstream), plus any ref the band's pieces link that isn't open now.
  // From every journal in the band, not only the one shown per workstream: a ref only the day before's in-band correction links still counts.
  const linked = [...new Set([...inBandJournals, ...posts].flatMap((x) => x.needs ?? []))].filter((ref) => !open.some((n) => n.ref === ref));
  // A front page's drewOn names its own day's pieces only (press.mjs); the day before's are linked in the words, not listed there.
  const today = (x) => x.date === date;
  // What was written after the cutoff counts from every version, newest first (the band's reads stop at the cutoff): a correction filed
  // after it is one of these, for tomorrow's page.
  const all = (d, sub) => readDay(pressDir, d, sub, press);
  const late = [all(prev, "journals"), all(date, "journals"), all(prev, "posts"), all(date, "posts")].flatMap((r) => r.pieces)
    .filter((x) => Date.parse(x.at ?? "") > to).length;
  // The three answers that come before any writing:
  // - today's page already written: a re-fired reminder, a restart or a second lead never publishes twice; a correction keeps .rN;
  // - a quiet day (no pieces in the band, nothing new waiting): the short quiet-day page, never no page and never an empty one;
  // - something couldn't be read: that isn't a quiet day, so it's said, and the page says what it couldn't read.
  const unreadable = [...jd, ...pd].flatMap((r) => r.broken);
  // A page already written for this day counts only when it was written once its 24 hours had ended (at or after its time).
  // One written before (an early run of an older skill, or a page asked for by hand in the night) told part of the window: the run at or
  // after the time writes the whole page as its next version, which the Press then shows, so nobody is left with the early one.
  const written = frontPageWritten(pressDir, date, press);
  const full = localAt(date, timeZone, PRESS_TIMES.front.hh, PRESS_TIMES.front.mm);
  const earlier = written !== null && written < full && now >= full;
  const already = written !== null && !earlier;
  const newWaiting = open.filter((n) => { const t = Date.parse(n.asked ?? ""); return Number.isFinite(t) && t > from && t <= to; });
  // Work teams finished after their last daily post (sinceLastPost: [{ team, label, since, lines }], each line as draftTeam gives it),
  // less any line whose work a post in the band already links: that post tells it.
  const told = new Set(posts.flatMap((x) => linkedFrom(x.body)));
  const unposted = sinceLastPost.map((t) => ({ ...t, lines: (t.lines ?? []).filter((l) => !lineHrefs(l, press).some((h) => told.has(h))) })).filter((t) => t.lines.length);
  const couldnt = [...(unreadable.length ? [`${unreadable.length} piece(s) in the Press folder`] : []), ...(needsUnread ? ["what's waiting on people in Needs you"] : []), ...teamsUnread];
  // Work the band's figures count as finished is never a quiet day, whatever else the notes hold: the band and the page agree.
  const quiet = !journals.length && !other.length && !newWaiting.length && !unposted.length && !couldnt.length && !(figures?.finished > 0);
  // `at` is the band's end, the time the page tells up to, not when its file is written: a page drafted before its time and filed
  // after it is still a part-day page (frontPageWritten reads this, and falls back to the file's time for a page without it).
  const header = headerBlock(press, { kind: "front-page", date, author, title: "", summary: "", drewOn: [...journals.filter(today).map((x) => `journal:${x.slug}`), ...other.filter(today).map((x) => x.slug)],
    at: new Date(to).toISOString().replace(/\.\d{3}Z$/, "Z") });
  // The starter page (the skill's template, its header and band in): the default the writer fills, quiet or busy, or sets aside.
  const page = already ? null : startPage({ quiet, header, bandWords: b.words, date, author, figures: figuresHtml(figures, open.length, Math.round((to - from) / 3600000)) });
  return { kind: "front-page", date, author, band: b, ...(figures ? { figures: { ...figures, waiting: open.length } } : {}),
    ...(already ? { already: early ? FRONT_WORDS.notYet(b.toWords) : FRONT_WORDS.already } : quiet ? { quiet: FRONT_WORDS.quiet(b.fromWords, b.toWords) } : {}),
    ...(early && !already ? { early: FRONT_WORDS.early(b.toWords) } : {}),
    ...(earlier ? { earlier: FRONT_WORDS.earlier(fmtAt(written, timeZone)) } : {}),
    ...(couldnt.length ? { couldntRead: FRONT_WORDS.couldnt(couldnt.join(" and ")) } : {}),
    journals: journals.map((x) => ({ ...brief(x, press), date: x.date, drewOn: x.drewOn })), otherPosts: other.map((x) => ({ ...brief(x, press), date: x.date })),
    ...(unposted.length ? { sinceLastPost: unposted } : {}),
    // Every card waiting in Needs you (by its ref, or its own key when Studio hasn't numbered it), then a ref the band's pieces link that
    // isn't waiting now (an old page's link opens it as Answered).
    needs: [...open.map((n) => ({ ...(n.ref ? { ref: n.ref } : {}), link: n.link ?? `/needs?ref=${n.ref}`, title: n.title || untitledNeed(n.kind), ...(n.workstream ? { workstream: n.workstream } : {}) })),
      ...linked.map((ref) => ({ ref, link: `/needs?ref=${ref}` }))],
    header, ...(page ? { page } : {}),
    links: { journal: press.pieceLink({ date, kind: "journal", slug: "<workstream>" }), post: press.pieceLink({ date, kind: "post", slug: "<id>" }), needs: "/needs?ref=<ref>" },
    ...(unreadable.length ? { unreadable } : {}),
    ...(late ? { later: `${late} piece(s) were written after this page's cutoff (after ${b.toWords}); they belong to tomorrow's front page.` } : {}),
    note: `These are your notes, not the page: the band's pieces only (written within its 24 hours)${unposted.length ? `, and the work teams finished since their last post. ${FRONT_WORDS.sinceLastPost}` : "."} Write it as an editor writes a front page: the band's words above it; on a busy day one At risk line, then up to three stories, then a line per workstream; on a quiet day, less. Mark each story <article data-story data-title="…" data-summary="…" data-workstream="<ws>">, the lead story data-lead, the band data-band, the At risk line data-at-risk, each In brief item data-brief, the quiet line data-quiet (SKILL.md, "Marks for Cards"). Link a piece from the day before by its own link; drewOn lists only today's. ${COLOUR_WORDS.rule} ${page ? `${FRONT_WORDS.startPage} ` : ""}Then write front-page <your page>.` };
}

// ---- what's waiting on people (Needs you) ---------------------------------------------------------------------------------------
/** The default local socket paths, in the order they're tried: where a Studio with a sign-in listens when its config names none, then
 *  <home>/.openrig/studio/run/local.sock, where a Studio started with that environment listens. */
const DEFAULT_SOCKETS = (home = userHomeOf()) => [path.join(home, ".studio-ui", "local.sock"), path.join(home, ".openrig", "studio", "run", "local.sock")];
/**
 * How a script reaches the running Studio. A local socket the caller names (Studio's config names one only behind a door, whose TCP port
 * the door answers) comes first once it's there: { socket, port: false }, and whatever it answers is the answer, never the port after it
 * (reach: only a read the socket never answered goes to the port). Named but not there: the port, { socket: null, port: true }, never a
 * default socket. None named: the port, with the default sockets that are there (DEFAULT_SOCKETS) as `fallbacks`, used only when there's
 * no port, the port can't be reached, or it refuses a Studio that is this user's only one (reach's `alone`): on a machine running several
 * Studios that path is whichever Studio took it last, so reading it first answered with another Studio's Needs you (empty while the
 * person's own questions waited).
 */
export function studioRouteOf(socket, { exists = fs.existsSync, home = userHomeOf() } = {}) {
  if (socket) return exists(socket) ? { socket, port: false } : { socket: null, port: true };
  const fallbacks = DEFAULT_SOCKETS(home).filter((p) => exists(p));
  return fallbacks.length ? { socket: null, port: true, fallbacks } : { socket: null, port: true };
}

/** An error that came with Studio's answer (a status, or a body that isn't JSON), not from failing to reach it. */
const answered = (/** @type {any} */ e) => Object.assign(e, { answered: true });
/**
 * The way in studioRouteOf gives, with `once` making one request. On the named socket, an answer of any kind is final; one that never
 * came goes to the port only for a read (`read`, safe to repeat), or for a write when the socket couldn't be reached at all (one that
 * timed out or reset may already have been made). After the port refuses (401/403, a port behind a sign-in door) a default socket is read
 * only when this user runs exactly one Studio (`alone`): then a live socket in this user's home can only be that Studio's. Otherwise the
 * refusal stands, and the page says it couldn't read.
 */
function reach(once, { port, socket, alone = false }, { read = false } = {}) {
  const route = studioRouteOf(socket), byPort = () => once({ host: "127.0.0.1", port });
  if (route.socket) {
    return once({ socketPath: route.socket }).catch((/** @type {any} */ e) => (!e?.answered && port && (read || e?.code === "ENOENT" || e?.code === "ECONNREFUSED") ? byPort() : Promise.reject(e)));
  }
  // Each default socket that's there, in order (the next only when the one before couldn't be reached, or for a read); none answers:
  // the port's own refusal, which says what happened, never a socket's error.
  const fallback = (/** @type {unknown} */ e) => (route.fallbacks ?? []).reduce((tried, p) => tried.catch((/** @type {any} */ x) => (x === e || read || x?.code === "ENOENT" || x?.code === "ECONNREFUSED" ? once({ socketPath: p }) : Promise.reject(x))),
    Promise.reject(e)).catch(() => Promise.reject(e));
  if (!port) return fallback(new Error("Studio's port isn't known"));
  // A port behind a sign-in door refuses a request with no person's sign-in, yet it's this machine's Studio all the same: read through its
  // trusted local socket instead, so the front page doesn't say it "couldn't read" Needs you, when that socket can only be this Studio's.
  return byPort().catch((/** @type {any} */ e) => (e?.code === "ECONNREFUSED" || e?.code === "ENOTFOUND" || ((e?.status === 401 || e?.status === 403) && alone) ? fallback(e) : Promise.reject(e)));
}

/**
 * The running Studio's open Needs you items: GET /api/places/needs/items?layer=current the way studioRouteOf gives (the local socket, else
 * 127.0.0.1:<port>), with the port as Host either way. Resolves the parsed JSON or rejects.
 */
export function studioGet(pathname, { port, socket = null, timeoutMs = 8000, alone = false } = {}) {
  const once = (opts) => new Promise((resolve, reject) => {
    const req = http.request({ ...opts, path: pathname, method: "GET", headers: { Host: `127.0.0.1:${port}`, Accept: "application/json" }, timeout: timeoutMs }, (res) => {
      let b = ""; res.setEncoding("utf8"); res.on("data", (c) => { b += c; if (b.length > 8 << 20) req.destroy(new Error("too large")); });
      res.on("end", () => { if (res.statusCode !== 200) return reject(answered(Object.assign(new Error(`Studio answered ${res.statusCode}`), { status: res.statusCode }))); try { resolve(JSON.parse(b)); } catch (e) { reject(answered(e)); } });
    });
    req.on("timeout", () => req.destroy(new Error("Studio didn't answer in time"))); req.on("error", reject); req.end();
  });
  return reach(once, { port, socket, alone }, { read: true });
}

/**
 * A write to the running Studio, as this machine's own page makes it (its origin and JSON): POST <pathname> with `body` the way
 * studioRouteOf gives (the local socket, else 127.0.0.1:<port>). Resolves { status, body } (Studio's answer, its why included); rejects
 * only when Studio can't be reached.
 */
export function studioPost(pathname, body, { port, socket = null, timeoutMs = 8000 } = {}) {
  const data = JSON.stringify(body ?? {});
  const once = (opts) => new Promise((resolve, reject) => {
    const req = http.request({ ...opts, path: pathname, method: "POST", timeout: timeoutMs,
      headers: { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}`, "Content-Type": "application/json", Accept: "application/json", "Content-Length": Buffer.byteLength(data) } }, (res) => {
      let b = ""; res.setEncoding("utf8"); res.on("data", (c) => { b += c; if (b.length > 1 << 20) req.destroy(new Error("too large")); });
      res.on("end", () => { let j = null; try { j = JSON.parse(b); } catch { j = null; } resolve({ status: res.statusCode ?? 0, body: j }); });
    });
    req.on("timeout", () => req.destroy(new Error("Studio didn't answer in time"))); req.on("error", reject); req.end(data);
  });
  return reach(once, { port, socket });
}

/** A Needs you card with no title, in words the Advisor can write from (never its raw kind): a sign-in, else a question. */
const untitledNeed = (kind) => (/sign-?in/i.test(String(kind ?? "")) ? "A sign-in is waiting" : "A question is waiting");
/**
 * Every card waiting in Needs you's Current view, as Studio's own list gives it (the same read its page and badge make): { ref (its Needs
 * you ref, or null), key, title, kind, workstream, asked, from (the asking seat), link }. A card has a ref once Studio numbers it; one it
 * hasn't numbered (a card in a workstream that has no code yet, a team's condition like a sign-in) is still waiting on the person, so it's
 * kept, linked by its own key (/needs?open=<key>, the form Needs you opens), never left out.
 */
export function needsOf(data, press) {
  const items = Array.isArray(data?.items) ? data.items : [];
  const out = [];
  for (const x of items) {
    if (!x || (x.layer && x.layer !== "current") || x.open === false) continue;
    const r = x.reference?.ref ?? (typeof x.reference === "string" ? x.reference : null);
    const ref = typeof r === "string" && press?.NEED_REF?.test(r) ? r : null;
    // Needs you's own key for a card: its id, with its machine for another machine's (keyOf on the page, itemKey on the server).
    const key = typeof x.id === "string" && x.id ? (typeof x.machine === "string" && x.machine && x.machine !== "local" ? `${x.machine}/${x.id}` : x.id) : null;
    if (!ref && !key) continue;
    out.push({ ref, key, title: typeof x.title === "string" ? x.title.slice(0, 200) : null, ...(typeof x.kind === "string" && !x.title ? { kind: x.kind } : {}), workstream: x.workstream ?? null,
      asked: typeof (x.createdAt ?? x.updatedAt) === "string" ? x.createdAt ?? x.updatedAt : null,
      from: x.from?.kind === "agent" ? x.from.address ?? null : x.asker?.address ?? null, link: ref ? `/needs?ref=${ref}` : `/needs?open=${encodeURIComponent(key)}` });
  }
  return out;
}

/**
 * Studio's answer as { needs } or { needs: [], why }. Studio answers 200 { known: false, why } when it can't say whose Needs you this is
 * (several people and none configured, a Core without the read, a failed daemon read): that's "not known", never "nothing waits".
 */
export function needsResult(data, press) {
  if (data?.known === false) return { needs: [], why: `Studio couldn't say what's waiting on people${data.why ? `: ${String(data.why).slice(0, 160)}` : ""}.` };
  return { needs: needsOf(data, press) };
}

const NEEDS_PATH = "/api/places/needs/items?layer=current";

/**
 * What's waiting on people, from the running Studio: Needs you is ONE team-wide read (everyone on the team sees what's waiting), every
 * open item whoever it's routed to. Routing says whose attention an item needs; it never limits who sees it. So it's one read, never a
 * per-person loop. Returns { needs } or { needs: [], why } when Studio can't say; never "nothing waits" for a read that didn't happen.
 */
export async function readNeeds(press, { port, socket, alone = false, get = studioGet } = {}) {
  return needsResult(await get(NEEDS_PATH, { port, ...(socket ? { socket } : {}), alone }), press);
}

/** A post draft's lines for what the team's seats are waiting on from a person: one per open ask, its Needs you card as the line's link
 *  (its ref, else its own key's link). */
export function waitingLines(needs, seats, at = new Date()) {
  const mine = new Set(seats);
  return needs.filter((n) => n.from && mine.has(n.from)).map((n) => ({ who: n.from, at: at.toISOString().replace(/\.\d{3}Z$/, "Z"), what: "",
    workstream: n.workstream, links: [{ kind: "need", target: n.ref ?? n.link, text: n.title ?? n.ref ?? "The question" }], facts: { waitingOnAPerson: n.title, ...(n.ref ? { ref: n.ref } : {}) } }));
}
