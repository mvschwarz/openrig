// @ts-check
// Live Talk with a seat on a paired machine, from the home Studio.
// home's Core makes the call itself (domain/hosts/remote-talk.ts): POST /api/transport/send with `host`, through the pairing's
// bearer, and that machine's own transport routes and guards decide. The reply is that seat's transcript after the message's own 'Sent:'
// line, read on its machine (GET /api/transcripts/<seat>/tail?host=<id>, read-through). No hosted or hub relay; nothing here makes a queue row.
// The honest rules:
//   - Sent once per click: Core takes no delivery id across machines, so nothing here ever retries; an answer that may have reached the
//     seat (Core's 202 'unconfirmed', a timeout, a 5xx) is "unknown", and the page keeps the words until the person checks the reply.
//   - An older home Core is refused BEFORE any send: its send route ignores `host` and would deliver to a LOCAL seat of
//     the same name. The Core change that fixed that also added the transcript tail to the read-through, so that read decides.
//   - The machine and seat are the ones home's registry and that machine list now (machines.mjs), and the sender is the verified person
//     (the same actor Ask and Needs you use), sent as Core's x-openrig-session, never a body claim.
//   POST /<machine>/<seat>/talk         { text }  -> { ok, outcome: "delivered" | "unknown" | "refused" | "auth" | "unavailable" | "older" | ..., sentLine?, stamp? }
//   POST ... -> also { match, before }: this message's echo key and how many such echoes the seat's tail held just before the send
//   GET  /<machine>/<seat>/talk?sent=…&match=…&before=…&app=…  -> { ok, canSend, typing?, state: "reply" | "unseparated" | "waiting" | "unreadable" | "gone" | "older", text?, done? }
//   GET  /<machine>/<seat>/talk?only=typing                    -> { ok, typing: "on" | "off" | "unknown" }
// A protected seat (lib/protected-seats.mjs: watched and sent work, never typed into) gets no Talk: Talk types into its terminal through
// transport/send. Its send is refused before anything reaches Core (outcome "typing-off"), and its read says typing "off", so the page
// offers Ask (machineask.mjs, a work item the agent picks up) instead. While this Studio can't read the machine's list, typing is off
// too ("unknown"; a send's outcome "unchecked"). A Core that enforces the list at its relay refuses the same send itself, and its answer
// reads "typing-off" too.
// The reply view shows only the agent's own words: for Claude Code its reply blocks, never the echoed
// message, its prompt suggestions, status lines or survey. An app whose reply Studio can't pick out of its terminal is "unseparated":
// the page says it replied and where to read it, never the raw tail.
// A reply is this send's only after this send's own echo: Core's Sent line is to the minute and names no
// sender, so the echo must also come From this person, carry this message's text, and be newer than what the tail held before the send.
import { DOOR_SOMEONE } from "./lib/door-someone.mjs";
import machinesDefault from "./machines.mjs";
import { PROTECTED_CODE } from "./lib/protected-seats.mjs";

const HOST_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
export const MAX_TALK = 4000;
// An older Core ends a relayed person's message with a queue-reply command to their machine, which a
// one-way link can't reach, so the agent answers with transport plumbing instead of the answer. This line, added to what the person
// sent, has the agent answer in its conversation, which this place reads back. It stays true on a newer Core, since the person does
// read it here.
export const ANSWER_HERE = "(Answer here in this conversation; I read it from my Studio. No reply command is needed.)";
export const sentText = (/** @type {string} */ text, /** @type {string | null} */ from = null) => `${from ? `${fromLine(from)}\n` : ""}${text}\n\n${ANSWER_HERE}`;
/** The message's first line when it goes as someone else: who actually wrote it, so the agent on the other machine has it. */
export const fromLine = (/** @type {string} */ who) => `From ${who}, through Studio:`;
export const MAX_REPLY = 6000;
// eslint-disable-next-line no-control-regex
const VT = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07]*(\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f]/g;
/** Who a write goes as (needs.mjs's rule): the verified person, or the local desk's own seat; anyone else admitted (no person of their own
 *  here) writes as the viewed person, or Core's person at the terminal, never refused. Behind a door (actorLocal false) the view never
 *  decides who acts: someone with no person writes as Core's person at the terminal, with who wrote it beside (actedByOf). */
const actorOf = (v) => (v?.actorEntityId ? `${v.actorEntityId}@external` : v?.actorSession
  || (v?.actorLocal !== false && typeof v?.entityId === "string" && v.entityId && !v.unattributed ? `${v.entityId}@external` : "human@host"));
/** Who actually sent it when the write goes as someone else (carried in the request, so the other machine has it): the admitted person's
 *  verified email, or on the local route this computer's person (human@host); null when the write already goes as them. */
export const actedByOf = (/** @type {any} */ v, /** @type {string} */ actor) => {
  if (v?.actorEntityId || v?.actorSession) return null;
  // Behind a door, someone with no person and no email is named as that, never left as whoever the write goes as.
  const who = typeof v?.admittedEmail === "string" && v.admittedEmail ? v.admittedEmail : v?.actorLocal ? "human@host" : v?.actorLocal === false ? DOOR_SOMEONE : null;
  return who && who !== actor ? who : null;
};
const older = (r) => r?.status === 403 && r?.body?.error === "read_through_path_not_allowed";
/** A probe that proves home's Core forwarded the tail read to that machine: its answer, or Core's own JSON 404 there (no
 *  such session, transcripts off), which only comes once the read-through let the path through. Anything else (a timeout, a 5xx) proves
 *  nothing, and an older Core would send to a LOCAL seat of the same name, so nothing is sent. */
const forwarded = (r) => (r?.status === 200 && typeof r.body?.content === "string") || (r?.status === 404 && typeof r.body?.error === "string");
/** A machine read that isn't current (kept as last seen, or unreachable with nothing kept) confirms no seat. */
const current = (agents) => agents?.status === 200 && !agents.body?.readAt && !agents.body?.why;
// The message's echo key: its text with all whitespace removed (the terminal wraps it), hashed, so the page carries no copy of the text.
// Three FNV-1a passes with different seeds (24 hex): it's matched together with this person and this minute, so it needn't be cryptographic.
export const echoKey = (/** @type {string} */ text) => {
  // Whitespace (the terminal wraps it) and markdown's marks: Claude Code draws `code`, **bold**, _em_ and ~~strike~~ as formatting, so the
  // echo in its transcript drops the backticks and stars a message was typed with (otherwise a message with a
  // command in backticks would never find its reply). Both sides go through this, and the match still needs this person, minute and newer echo.
  const t = String(text).replace(/[\s`*_~]+/g, "");
  return [0x811c9dc5, 0x01000193, 0x9e3779b9].map((seed) => {
    let h = seed >>> 0;
    for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
    return h.toString(16).padStart(8, "0");
  }).join("");
};

/**
 * Core's Talk answer, as the person should read it (remote-talk.ts sendToRemoteSeat's outcomes). Only Core's outcome codes reach the page.
 * @param {{ status?: number, body?: any } | null} r
 */
export function talkOutcome(r) {
  const b = r?.body;
  if (!r || !r.status || r.status >= 500 && b?.outcome === undefined) return "unknown";
  if (r.status === 202 || b?.outcome === "unconfirmed") return "unknown";
  // Held by the agent's typing guard on its machine (Core's 200, ok, outcome retained, sent false): not typed, so never "delivered".
  if (r.status === 200 && (b?.outcome === "retained" || b?.remote?.outcome === "retained")) return "held";
  // Refused at a prompt with nothing typed, and kept as a queue row there for the seat's next turn (#5108): not delivered.
  if (r.status === 200 && b?.outcome === "queued") return "queued";
  if (r.status === 200 && b?.ok === true) return "delivered";
  if (b?.outcome === "auth-failed") return "auth";
  if (b?.outcome === "unavailable") return "unavailable";
  // The seat is at a prompt (a permission or selection dialog): Core refuses so a message can't answer it, and nothing was sent.
  if (b?.remote?.reason === "target_needs_input" || b?.reason === "target_needs_input") return "busy";
  // The seat's session is gone there (Core: session_missing, "No text was sent"): not something a retry fixes.
  if (b?.remote?.reason === "session_missing" || b?.reason === "session_missing") return "gone";
  if (r.status === 404 && b?.error === "unknown_host") return "machine";
  // Core's relay refused: the seat is protected on this Studio's machine (watch and send work only).
  if ([b?.code, b?.error, b?.reason, b?.remote?.reason].includes(PROTECTED_CODE)) return "typing-off";
  if (r.status === 409 && b?.error === "unsupported_transport") return "ssh";
  return "refused";
}

/** The guard's reasons under which Core types a held message by itself once the agent's own input clears (its draft-aware delivery). */
const HELD_WAITS = new Set(["draft_input_busy", "draft_input_changed", "draft_input_unknown", "draft_held_behind_earlier"]);
/** A held send's one fact the page needs: whether it goes by itself there. @param {{ body?: any } | null} r */
export const heldWaits = (r) => HELD_WAITS.has(String(r?.body?.reason ?? r?.body?.remote?.reason ?? ""));
/** Why it's held there (Core's reason code), so the page can say which; null when Core named none. @param {{ body?: any } | null} r */
export const heldCode = (r) => { const c = String(r?.body?.reason ?? r?.body?.remote?.reason ?? ""); return /^[a-z_]{1,60}$/.test(c) ? c : null; };

const promptLine = (/** @type {string} */ l) => /^(?:[❯›]|>)\s+\S/.test(l);
const bare = (/** @type {string} */ l) => l.replace(/^\s*(?:[❯›>]\s*)?/, "").replace(/\s+$/, "");

/** Each place in a transcript where THIS message was typed: Core's envelope (From, To, Sent, ---, the text, ---, ↩) with this Sent line,
 *  From this person (or their origin triple) and this text. Each is the line index just after its "↩" line, oldest first.
 *  @param {string[]} lines @param {{ sentLine: string, actor: string, match: string }} m */
export function echoesIn(lines, { sentLine, actor, match }) {
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    if (!bare(lines[i]).startsWith(sentLine)) continue;
    // A From line that's there must be this person's. Claude Code may not draw it at all: a long envelope (Core 0.7.30's no-route reply
    // line made it ~15 lines) loses its first lines on screen, From and To included (the raw transcript held no
    // From for any message, so every reply read "No reply yet"). Then the Sent line, this text's key and "newer than before" still bind it.
    const from = lines.slice(Math.max(0, i - 3), i).map(bare).reverse().find((l) => l.startsWith("From: "))?.slice(6).trim();
    if (from !== undefined && from !== actor && !from.startsWith(`${actor}@`)) continue;
    const open = lines.slice(i + 1, i + 4).findIndex((l) => bare(l) === "---");
    if (open < 0) continue;
    const start = i + 2 + open, end = lines.findIndex((l, j) => j > start && bare(l).startsWith("↩"));
    if (end < 0 || bare(lines[end - 1]) !== "---") continue;
    if (echoKey(lines.slice(start, end - 1).map(bare).join("\n")) === match) out.push(end + 1);
  }
  return out;
}

/** The terminal's lines, control codes stripped. */
const linesOf = (/** @type {string} */ content) => content.replace(VT, "").replace(/\r/g, "").split("\n");

/** What the seat printed after this message's own echo, up to the next thing at its prompt (another message, a command, or Claude Code's
 *  suggestion once it's idle: "❯ …"). null until that echo is there and newer than the `before` echoes the tail held before the send. */
export function replyAfter(content, { sentLine, actor, match, before = 0 }) {
  if (typeof content !== "string" || !sentLine || !actor || !match) return null;
  const lines = linesOf(content), at = echoesIn(lines, { sentLine, actor, match });
  if (at.length <= before) return null;
  const rest = lines.slice(at[before]), next = rest.findIndex(promptLine);
  return (next < 0 ? rest : rest.slice(0, next)).join("\n");
}

// Claude Code's terminal: a reply is a block starting "⏺ " ("● " on Linux) and its lines indented two spaces. A block whose first words
// are a tool call ("Bash(", "mcp__x__y(") is the agent working, not talking. Everything else is the terminal's own: the echoed message,
// the "❯" prompt and its suggestion, rules and boxes, status ("✻ Puttering…", "⏵⏵ accept edits on"), and the feedback survey.
const MARK = /^[⏺●] (.*)$/;
const TOOL = /^[A-Za-z_][\w.:-]*\(/;
const SURVEY = /^How is Claude doing/;
const CHROME = /^\s*(?:[⎿⏵✻✶✳✢✽─━│┃╭╮╰╯]|.*\besc to interrupt\b|.*\bshift\+tab\b|.*\(ctrl\+o to expand\))/;
// Its collapsed tool groups, on their own line inside a reply: "Ran 5 shell commands", "Read 2 files, listed 1 directory".
const TOOLS_RAN = /^(?:Ran|Read|Searched|Listed|Wrote|Edited|Updated|Fetched|Called|Created|Deleted)\b[^.]*\d/;

/** Claude Code's reply text in a transcript stretch: its text blocks, each once (a repaint can draw one again, or draw it part-way first). */
export function claudeReply(text) {
  /** @type {string[][]} */ const blocks = [];
  /** @type {string[] | null} */ let cur = null;
  for (const raw of String(text ?? "").split("\n")) {
    const line = raw.replace(/\s+$/, ""), m = MARK.exec(line);
    if (m) { cur = TOOL.test(m[1]) || SURVEY.test(m[1]) ? null : [m[1]]; if (cur) blocks.push(cur); continue; }
    if (!cur) continue;
    if (line === "") cur.push("");
    else if (/^ {2}/.test(line) && !CHROME.test(line) && !(cur.at(-1) === "" && TOOLS_RAN.test(line.slice(2).trim()))) cur.push(line.slice(2));
    else cur = null;
  }
  const all = blocks.map((b) => b.join("\n").replace(/\n{3,}/g, "\n\n").trim()).filter(Boolean);
  const kept = all.filter((t, i) => all.indexOf(t) === i && !all.some((u, j) => j > i && u !== t && u.startsWith(t)));
  return kept.join("\n\n").slice(-MAX_REPLY);
}

/** Anything an app printed after the echo (its "↩" line's wrapped rest runs up to a blank line). */
function afterEcho(text) {
  const lines = String(text ?? "").split("\n"), gap = lines.findIndex((l) => l.trim() === "");
  return gap < 0 ? "" : lines.slice(gap).filter((l) => l.trim() && !CHROME.test(l)).join("\n").trim();
}
// Claude Code's line once a turn is over ("✻ Baked for 14s · done 10:21 PM"); while it works it reads "✻ Puttering… (esc to interrupt)".
const TURN_DONE = /^[✻✶✳✢✽·*]\s+\S+ for \d+(?:\.\d+)?[smh]\b/m;

/** The reply as the page shows it: Claude Code's own words (done once its turn is over), or "unseparated" for an app Studio can't read
 *  them from; "waiting" until this message's echo and something after it are there.
 *  @param {string} content @param {{ sentLine: string, actor: string, match: string, before?: number }} m @param {string} app */
export function replyOf(content, m, app) {
  const after = replyAfter(content, m);
  if (!after) return { state: "waiting" };
  // This message joined a turn the agent was already in for someone else (it arrived mid-turn, and Claude Code queued it into that turn),
  // so the one reply that follows answers both: never show it as this person's reply (a seat that asked first,
  // and the page showed another agent's answer to THEM). Say it replied, and point to its terminal.
  if (joinedTurn(content, m)) return { state: "unseparated" };
  if (app === "claude-code") { const text = claudeReply(after); return text ? { state: "reply", text, ...(TURN_DONE.test(after) ? { done: true } : {}) } : { state: "waiting" }; }
  return afterEcho(after) ? { state: "unseparated" } : { state: "waiting" };
}

/** Whether this message's echo sits inside another sender's open turn: the envelope just before it is someone else's and has no "turn done" line
 *  between it and this one. @param {string} content @param {{ sentLine: string, actor: string, match: string, before?: number }} m */
export function joinedTurn(content, m) {
  const lines = linesOf(content), at = echoesIn(lines, m);
  if (at.length <= (m.before ?? 0)) return false;
  const ends = at[m.before ?? 0];
  // This envelope's own From line, then the envelope before it.
  const from = (/** @type {number} */ to) => { for (let i = to; i >= 0; i--) if (bare(lines[i]).startsWith("From: ") && lines.slice(i + 1, i + 4).some((l) => bare(l).startsWith("Sent: "))) return i; return -1; };
  const mine = from(ends - 2);
  if (mine < 0) return false;
  const prev = from(mine - 1);
  if (prev < 0) return false;
  // Only ANOTHER sender's turn: joining your own earlier turn still answers you.
  const who = bare(lines[prev]).slice(6).trim();
  if (who === m.actor || who.startsWith(`${m.actor}@`)) return false;
  return !lines.slice(prev, mine).some((l) => TURN_DONE.test(l.replace(/^\s+/, "")));
}

/** @param {{ machines?: any, now?: () => number, protect?: { state: (hostId: string, seat: string) => Promise<"protected" | "open" | "unknown"> } | null, log?: (line: string) => void }} [o] */
export function createMachineTalk({ machines = machinesDefault, now = Date.now, protect: own = null, log = (/** @type {string} */ l) => console.error(l) } = {}) {
  // Whether a seat is the machine's own now, for the reply reads (a poll every few seconds): the POST always reads it fresh.
  const listed = new Map();   // "<machine>|<seat>" -> at
  return async function handle(req, res, { path: p, viewer, daemon, json, readBody, cfg, protect: hostProtect = null }) {
    // The host's one reader of Core's protected lists (host.mjs), unless this server was made with its own (tests).
    const protect = own ?? hostProtect;
    const m = /^\/([^/]{1,64})\/([^/]{1,250})\/talk$/.exec(String(p ?? ""));
    if (!m) return false;
    let seat; try { seat = decodeURIComponent(m[2]); } catch { return json(400, { ok: false, outcome: "refused", why: "seat" }), true; }
    if (!HOST_ID.test(m[1]) || !SEAT.test(seat)) return json(404, { ok: false, outcome: "machine" }), true;
    const get = (x) => daemon.get(x);
    const list = await machines.machines(get).catch(() => ({ machines: [] }));
    const mach = (list.machines ?? []).find((x) => x.id === m[1]);
    if (!mach) return json(404, { ok: false, outcome: "machine" }), true;
    const enc = encodeURIComponent, tail = `/api/transcripts/${enc(seat)}/tail?lines=200&host=${enc(mach.id)}`, key = `${mach.id}|${seat}`;
    // A Studio that doesn't make changes doesn't send to agents (host.mjs's local Talk rule).
    const canSend = cfg?.writes === true;
    const actor = actorOf(viewer), actedBy = actedByOf(viewer, actor);
    /** The seat as that machine lists it now: "yes", "no", or "unavailable" when the machine can't be read now. */
    const seatNow = async () => {
      const agents = await machines.agents(get, mach.id).catch(() => null);
      if (!current(agents)) return "unavailable";
      if (!(agents.body?.agents ?? []).some((a) => a?.seat === seat)) return "no";
      listed.set(key, now());
      return "yes";
    };

    /** A read that failed for a seat its machine lists as not running (its session ended there: detached, exited or stopped) is that seat,
     *  not the machine: Talk says so, never "couldn't be reached" for a machine that answers. */
    const stoppedNow = async () => {
      const agents = await machines.agents(get, mach.id).catch(() => null);
      if (!current(agents)) return false;
      const st = (agents.body?.agents ?? []).find((a) => a?.seat === seat)?.state;
      return st === "detached" || st === "exited" || st === "stopped" || st === "released";
    };
    /** Whether this Studio may type into the seat: "on", "off" (on its machine's protected list) or "unknown" (that list can't be read). */
    const typing = async () => { const g = protect ? await protect.state(mach.id, seat) : "open"; return g === "protected" ? "off" : g === "unknown" ? "unknown" : "on"; };
    if (req.method === "GET") {
      let only = "";
      try { only = new URL(String(req.url ?? ""), "http://studio.invalid").searchParams.get("only") ?? ""; } catch { only = ""; }
      // typedAs: the name this viewer's own sends carry on their From line (null when they go as the viewer themself), so the page draws
      // its own sends as its own and anyone else's with their name.
      if (only === "typing") return json(200, { ok: true, typing: await typing(), typedAs: actedBy ?? null }), true;
      let sent = "", match = "", before = 0, app = "";
      try {
        const q = new URL(String(req.url ?? ""), "http://studio.invalid").searchParams;
        sent = (q.get("sent") ?? "").slice(0, 400); match = /^[0-9a-f]{24}$/.test(q.get("match") ?? "") ? String(q.get("match")) : "";
        before = Math.min(Math.max(Number.parseInt(q.get("before") ?? "0", 10) || 0, 0), 1000);
        app = /^[a-z0-9-]{1,40}$/.test(q.get("app") ?? "") ? String(q.get("app")) : "";
      } catch { sent = ""; }
      if (!(now() - (listed.get(key) ?? -Infinity) < 60_000) && (await seatNow()) !== "yes") return json(200, { ok: true, canSend, state: "unreadable" }), true;
      const t = await typing();
      if (t !== "on") return json(200, { ok: true, canSend: false, typing: t, state: "waiting" }), true;
      const r = await daemon.get(tail).catch(() => null);
      if (older(r)) return json(200, { ok: true, canSend, state: "older" }), true;
      if (r?.status !== 200 || typeof r.body?.content !== "string") return json(200, { ok: true, canSend, state: (await stoppedNow()) ? "gone" : "unreadable" }), true;
      return json(200, { ok: true, canSend, ...(actor ? replyOf(r.body.content, { sentLine: sent, actor, match, before }, app) : { state: "waiting" }) }), true;
    }
    if (req.method !== "POST") return json(405, { ok: false, outcome: "refused", why: "method" }), true;
    if (!canSend) return json(403, { ok: false, outcome: "refused", why: "writes" }), true;
    let b; try { b = JSON.parse((await readBody()) || "{}"); } catch { return json(400, { ok: false, outcome: "refused", why: "empty" }), true; }
    const text = typeof b?.text === "string" ? b.text.trim() : "";
    if (!text) return json(400, { ok: false, outcome: "refused", why: "empty" }), true;
    if (sentText(text, actedBy).length > MAX_TALK) return json(400, { ok: false, outcome: "refused", why: "long" }), true;
    // The seat as that machine lists it now; one it doesn't list (or can't be read now) is never sent to.
    const there = await seatNow();
    if (there === "unavailable") return json(200, { ok: false, outcome: "unavailable" }), true;
    if (there === "no") return json(409, { ok: false, outcome: "refused", why: "seat" }), true;
    // A protected seat is never typed into from here; while this Studio can't read its machine's list, nothing is sent either.
    const t = await typing();
    if (t === "off") return json(403, { ok: false, outcome: "typing-off", why: PROTECTED_CODE }), true;
    if (t === "unknown") return json(200, { ok: false, outcome: "unchecked" }), true;
    // An older home Core first, before anything is sent (above: it would deliver to a local seat of the same name). Only a probe that
    // proves the forward lets the send go.
    const probe = await daemon.get(tail).catch(() => null);
    if (older(probe)) return json(200, { ok: false, outcome: "older" }), true;
    if (!forwarded(probe)) return json(200, { ok: false, outcome: "unavailable" }), true;
    const sent = sentText(text, actedBy), match = echoKey(sent);   // the echo in that agent's conversation is what was sent, the line included
    const r = await daemon.post("/api/transport/send", { host: mach.id, session: seat, text: sent, author: actor, readsBack: true }, 75_000).catch(() => null);
    const outcome = talkOutcome(r);
    const sentLine = typeof r?.body?.sentLine === "string" ? r.body.sentLine.slice(0, 400) : null;
    // How many echoes of this same message (this person, this minute, this text) the tail held before the send: the reply is after the next.
    const before = sentLine && typeof probe?.body?.content === "string" ? echoesIn(linesOf(probe.body.content), { sentLine, actor, match }).length : 0;
    const facts = { ...(sentLine ? { sentLine, match, before } : {}), ...(typeof r?.body?.stamp === "string" ? { stamp: r.body.stamp } : {}) };
    // The message carries who it went as, and who typed it when that's someone else (its first line); this host's log keeps it too.
    if (actedBy && (outcome === "delivered" || outcome === "unknown" || (outcome === "held" && heldWaits(r)))) log(`studio-ui talk: to ${seat} on ${mach.id} sent as ${actor}, typed by ${actedBy}`);
    return json(200, { ok: outcome === "delivered", outcome, ...facts, ...(outcome === "held" ? { waits: heldWaits(r), ...(heldCode(r) ? { code: heldCode(r) } : {}) } : {}) }), true;
  };
}

export default createMachineTalk();
