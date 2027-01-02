#!/usr/bin/env node
// The needs-notes skill's script: who's due a distill of their Needs you notes, and what they did with their cards since the last one
// (gather); and the one daily reminder that asks the Operator to do it (setup --register). Reads only through `rig`: the participants
// view, each person's notes and their signals (titles and their own words, never a card's body).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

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

const RIG = process.env.RIG_BIN || "rig";
const rig = (args) => JSON.parse(execFileSync(RIG, args, { encoding: "utf8", maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] }));
const SKILL_DIR = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT = path.join(SKILL_DIR, "scripts", "needs-notes.mjs");

export const DUE_SIGNALS = 10;
export const DUE_AFTER_MS = 7 * 86_400_000;
export const OPERATOR = "operator-agent@kernel";
const REMINDER_SPEC = /needs-notes\.mjs gather(?![\w.-])/;
const SIGNAL_KINDS = ["more", "fewer", "later", "declined", "already-done"];

/** How many new signals a person's read holds: one per card they answered, closed, gave a signal on, or left open a week. One act is one
 *  signal: "Already done" or a Decline (an answer and a signal both) counts once. */
export function signalCount(read) {
  const cards = Array.isArray(read?.cards) ? read.cards : [];
  return cards.filter((c) => c.answer || (c.closed && c.acts?.length) || c.stale || c.signals?.length).length;
}
/** The lines of their notes now that they wrote: a line a version they saved added (not in the version before it), or, past the
 *  versions kept, a line of their last own edit. Errs toward keeping: a version whose predecessor isn't kept counts all its lines. */
export function ownLines(n) {
  const versions = [...(Array.isArray(n?.history) ? n.history : []), ...(n?.last ? [{ ...n.last, text: n.text ?? "" }] : [])];
  const own = new Set();
  versions.forEach((v, i) => {
    if (v?.kind !== "person") return;
    const before = new Set(String(versions[i - 1]?.text ?? "").split("\n"));
    for (const l of String(v.text ?? "").split("\n")) if (l.trim() && !before.has(l)) own.add(l);
  });
  if (n?.own?.text && !versions.some((v) => v?.kind === "person" && v.revision === n.own.revision)) {
    for (const l of String(n.own.text).split("\n")) if (l.trim()) own.add(l);
  }
  return String(n?.text ?? "").split("\n").filter((l) => own.has(l));
}
/** When the notes were last looked at: the later of their last change and the last distill that kept them as they were. */
const lastLook = (notes) => [notes?.last?.at, notes?.observedAt].map((t) => (typeof t === "string" ? Date.parse(t) : NaN)).filter(Number.isFinite).sort((a, b) => b - a)[0] ?? null;

/** Whether a distill is due: DUE_SIGNALS or more new signals, or a week since the notes were last looked at (since the oldest card,
 *  before the first distill) with at least one, or any left of a read cut at its limit (the notes keep its card cursor, observedAfter,
 *  until a distill saves the rest), or a read cut at its limit now with none in what it holds (the cards past the cut aren't read yet). */
export function isDue(read, notes, now = Date.now()) {
  const n = signalCount(read);
  if (n >= DUE_SIGNALS) return { due: true, signals: n, why: `${n} new signals` };
  // A read cut at its limit holds the oldest cards: with no signal among them, the newer ones past the cut are still unread, so it's due
  // (a distill that keeps the notes as they are moves the read on past the cut), never "nothing new".
  if (n === 0) return read?.truncated ? { due: true, signals: 0, why: "no signals in the cards read so far, and more past the read's limit" } : { due: false, signals: 0, why: "nothing new" };
  if (typeof notes?.observedAfter === "string" && notes.observedAfter) return { due: true, signals: n, why: `${n} new signal${n === 1 ? "" : "s"}, the rest of a read cut at its limit` };
  const last = lastLook(notes);
  const oldest = Math.min(...(read.cards ?? []).map((c) => Date.parse(c.createdAt)).filter(Number.isFinite));
  const from = last ?? (Number.isFinite(oldest) ? oldest : now);
  if (now - from >= DUE_AFTER_MS) return { due: true, signals: n, why: `${n} new signal${n === 1 ? "" : "s"} over ${Math.floor((now - from) / 86_400_000)} days` };
  return { due: false, signals: n, why: `${n} new signal${n === 1 ? "" : "s"}, fewer than ${DUE_SIGNALS} and under a week` };
}

/** Each person's notes, signals and whether they're due: [{ person, due, signals, why, notes, policy, read }], or { error }. */
export function gather(run = rig, { person = null, now = Date.now() } = {}) {
  let view;
  try { view = run(["gateway", "participants", "--json"]); } catch (e) { return { error: `the participants couldn't be read: ${firstLine(e)}` }; }
  const people = (view?.participants ?? []).filter((p) => p?.kind === "person" && (!person || p.id === person));
  if (person && !people.length) return { error: `${person} isn't a registered person` };
  return { people: people.map((p) => {
    let notes = null, read = null, error = null;
    try { notes = run(["gateway", "human", "notes", "show", p.id, "--json"]); } catch (e) { error = `notes unreadable: ${firstLine(e)}`; }
    try { read = run(["gateway", "human", "signals", p.id, "--json"]); } catch (e) { error = `${error ? `${error}; ` : ""}signals unreadable: ${firstLine(e)}`; }
    const due = read && notes ? isDue(read, notes, now) : { due: false, signals: 0, why: error ?? "unreadable" };
    return { person: p.id, name: p.displayName ?? p.id, ...due, ...(error ? { error } : {}), policy: p.policy ?? [], notes, read };
  }) };
}

const firstLine = (e) => String(e?.stderr || e?.message || e).trim().split("\n")[0].slice(0, 300);
const q = (s) => JSON.stringify(String(s));

/** One card as a line: its title, kind, asker and area, then what the person did. */
export function cardLine(c) {
  const area = ["project", "mission", "slice", "workstream"].map((k) => c.tags?.[k] ? `${k}:${c.tags[k]}` : null).filter(Boolean).join(" ");
  const did = [];
  if (c.answer?.choices?.length) did.push(`chose ${c.answer.choices.map(q).join(", ")}`);
  if (c.answer?.words) did.push(`said ${q(c.answer.words)}`);
  // A Decline or Already done is recorded as an answer too; how fast it came says nothing about wanting more of these.
  const turnedAway = (c.signals ?? []).some((s) => s.signal === "declined" || s.signal === "already-done");
  if (c.answeredAfterSeconds !== undefined && c.answer && !turnedAway) did.push(`after ${c.answeredAfterSeconds < 120 ? `${c.answeredAfterSeconds}s` : `${Math.round(c.answeredAfterSeconds / 60)} min`}`);
  // Someone else answering or closing their card says nothing about what they want: said as such, never as what they did.
  if (c.answeredBySomeoneElse) did.push("someone else answered it");
  if (!c.answer && c.closed && !c.answeredBySomeoneElse) did.push(c.closed.by === "someone else" ? `someone else closed it (${c.closed.as ?? c.closed.state})` : c.closed.as === "dismissed" ? "dismissed it" : `closed (${c.closed.as ?? c.closed.state})${c.acts?.length ? ` by ${c.acts.join(", ")}` : ""}`);
  if (c.open) did.push(c.stale ? "left open over a week" : "still open");
  for (const s of c.signals ?? []) did.push(`${s.signal === "more" ? "more like this" : s.signal === "fewer" ? "fewer like this" : s.signal === "already-done" ? "already done" : s.signal}${s.words ? `: ${q(s.words)}` : ""}`);
  return `- ${q(c.title)} (${c.kind ?? "card"} from ${c.asker}${area ? `, ${area}` : ""}): ${did.join("; ") || "nothing yet"}`;
}

/** The text gather prints. */
export function gatherText(result, { all = false } = {}) {
  if (result.error) return `needs-notes: ${result.error}`;
  if (!result.people.length) return "No people are registered, so there are no notes to keep.";
  const out = [];
  const due = result.people.filter((p) => p.due || all);
  // A read that failed is unknown, never "not due": named apart with the retry, and the run is never "done" while one did.
  const unread = result.people.filter((p) => !(p.due || all) && p.error);
  const rest = result.people.filter((p) => !(p.due || all) && !p.error);
  if (!due.length && !unread.length) out.push("Nobody is due a distill. You're done.");
  for (const p of due) {
    const n = p.notes ?? {};
    out.push(`# ${p.name} (${p.person}): ${p.due ? `due, ${p.why}` : `not due (${p.why})`}`, "");
    // Unread notes or signals: no save command. A distill with no --observed marks everything up to the save as read, so it would skip,
    // for good, cards nobody looked at; unread notes give it no revision to expect.
    if (p.error || !p.read || !p.notes) { out.push("Their notes or signals couldn't be read, so don't save a distill for them now: gather again in a few minutes.", ""); continue; }
    out.push(n.text ? `Their notes now (revision ${n.revision}, ${n.bytes} bytes${n.last ? `; last changed ${n.last.at} by ${n.last.by}, ${n.last.kind}` : ""}):` : n.revision ? `Their notes are empty now (revision ${n.revision}${n.last ? `; last changed ${n.last.at} by ${n.last.by}, ${n.last.kind}` : ""}).` : "They have no notes yet (revision \"\": pass --expect \"\").");
    if (n.text) out.push("", n.text.trimEnd(), "");
    // Their own words win, however many versions ago they wrote them (Core keeps their last own edit apart from the history).
    const own = ownLines(n);
    if (own.length) out.push("Lines they wrote themselves (keep each exactly as it is, its evidence too):", ...own, "");
    else if ((n.history ?? []).some((h) => h.kind === "person") || n.last?.kind === "person") out.push("They've edited their notes themselves: keep their own lines as they wrote them.", "");
    const policy = (p.policy ?? []).filter((x) => x?.text).map((x) => `- (${x.source ?? x.from ?? "policy"}) ${x.text}`);
    if (policy.length) out.push("Their own policy (it wins over any note):", ...policy, "");
    const r = p.read ?? {};
    const sig = SIGNAL_KINDS.filter((k) => r.counts?.[k]).map((k) => `${k} ${r.counts[k]}`).join(", ");
    out.push(`What they did since ${r.since ?? "the last change"}: ${r.counts?.cards ?? 0} cards, ${r.counts?.answered ?? 0} answered, ${r.counts?.stale ?? 0} left open a week${sig ? `; ${sig}` : ""}${r.truncated ? ` (too many for one read: these are the oldest, up to ${r.through}; the rest come in the next gather)` : ""}`);
    for (const c of r.cards ?? []) out.push(cardLine(c));
    // --observed is where this read ends: the next read starts there, so nothing after it (a card past the limit, or one answered while
    // you write) is skipped.
    // A read cut inside one moment also names its last card (--observed-after), so the next read goes on from it.
    const through = r.through ?? r.readAt, after = through && r.throughAfter ? ` --observed-after ${q(r.throughAfter)}` : "";
    out.push("", `Then: rig gateway human notes set ${p.person} --distill --file <notes> --archive-file <archive> --expect ${q(n.revision ?? "")}${through ? ` --observed ${q(through)}${after}` : ""} --reason "<one sentence>"`, "");
    if (r.truncated) out.push("Then gather again: this person has more cards to read.", "");
  }
  if (unread.length) out.push(`Couldn't read: ${unread.map((p) => `${p.person} (${p.error})`).join(", ")}. Don't save a distill for them now: gather again in a few minutes.`);
  if (rest.length) out.push(`Not due: ${rest.map((p) => `${p.person} (${p.why})`).join(", ")}.`);
  return out.join("\n");
}

/** The reminder's spec and the exact `rig watchdog register` command. */
export function reminder({ target, by, specDir }) {
  const message = `Update people's Needs you notes from what they did with their cards (needs-notes skill): node ${SCRIPT} gather, then for each person due, rewrite their notes as the skill says and save them with rig gateway human notes set. Nobody due: nothing to do.`;
  const spec = path.join(specDir, "needs-notes-daily.yaml");
  const yaml = `policy: periodic-reminder\ntarget:\n  session: ${target}\nmessage: ${JSON.stringify(message)}\n`;
  const args = ["watchdog", "register", "--spec", spec, "--policy", "periodic-reminder", "--target-session", target, "--interval-seconds", "86400", "--registered-by", by, "--json"];
  return { spec, yaml, args };
}

/** The active needs-notes reminders: [{ jobId, target }], or null when the watchdog list can't be read. */
export function activeReminders(run = rig) {
  let jobs; try { const d = run(["watchdog", "list", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return null; }
  if (!Array.isArray(jobs)) return null;
  return jobs.filter((j) => j?.policy === "periodic-reminder" && j?.state === "active" && REMINDER_SPEC.test(String(j.specYaml ?? "")))
    .map((j) => ({ jobId: j.jobId, target: j.targetSession }));
}

/** Whether a person turned the reminder off: the newest stopped needs-notes reminder was stopped with no reason (Core records
 *  operator_stopped; this script never stops one), as Studio's Press duties read a stop. { jobId } or null; { unreadable: true } when the
 *  list can't be read (then nobody knows, and it's never taken as "not stopped"). */
export function stoppedByPerson(run = rig) {
  let jobs; try { const d = run(["watchdog", "list", "--all", "--json", "--full"]); jobs = Array.isArray(d) ? d : (d?.jobs ?? d?.items ?? null); } catch { return { unreadable: true }; }
  if (!Array.isArray(jobs)) return { unreadable: true };
  const newest = jobs.filter((j) => j?.policy === "periodic-reminder" && j?.state !== "active" && REMINDER_SPEC.test(String(j.specYaml ?? "")))
    .sort((a, b) => (Date.parse(b.registeredAt) || 0) - (Date.parse(a.registeredAt) || 0))[0];
  return newest?.terminalReason === "operator_stopped" ? { jobId: newest.jobId } : null;
}

/** Make sure one daily reminder is active: { ok, existing?, jobId?, target } or { ok: false, why }. Registers nothing when one is active
 *  (whoever it names) or when the watchdog list can't be read (a second reminder would ask twice a day). With unlessStopped (Studio's
 *  check at each start), nothing either when a person stopped the last one: { ok: true, optedOut: true, jobId }. By hand, it registers. */
export function ensureReminder(run = rig, { target = null, by = null, unlessStopped = false, specDir = path.join(openrigHomeOf(), "needs-notes"), write = (f, t) => { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, t); } } = {}) {
  const active = activeReminders(run);
  if (active === null) return { ok: false, why: "the watchdog list couldn't be read, so nothing was registered" };
  if (active.length) return { ok: true, existing: true, jobId: active[0].jobId, target: active[0].target };
  if (unlessStopped) {
    const off = stoppedByPerson(run);
    if (off?.unreadable) return { ok: false, why: "the stopped reminders couldn't be read, so nothing was registered (a person may have stopped it); try again" };
    if (off) return { ok: true, existing: false, optedOut: true, jobId: off.jobId, target: null };
  }
  let to = target;
  if (!to) { try { const v = run(["config", "get", "agents.operator_session", "--json"]); to = typeof v === "string" ? v : (v?.value ?? null); } catch { to = null; } }
  to = to || OPERATOR;
  const r = reminder({ target: to, by: by || to, specDir });
  write(r.spec, r.yaml);
  let made; try { made = run(r.args); } catch (e) { return { ok: false, why: `the reminder couldn't be registered: ${firstLine(e)}` }; }
  return { ok: true, existing: false, jobId: made?.jobId ?? made?.job?.jobId ?? null, target: to };
}

const isMain = (() => { try { return !!process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) {
  const argv = process.argv.slice(2), flags = {}, rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) { const k = a.slice(2); if (["json", "register", "unless-stopped"].includes(k)) flags[k] = true; else flags[k] = argv[++i]; } else rest.push(a);
  }
  const [cmd = "gather", arg] = rest;
  if (cmd === "gather") {
    const result = gather(rig, { person: arg ?? null });
    console.log(flags.json ? JSON.stringify(result, null, 2) : gatherText(result, { all: !!arg }));
    if (result.error) process.exitCode = 1;
  } else if (cmd === "setup") {
    if (!flags.register) { console.log(`Registers one daily reminder for the Operator: node ${SCRIPT} setup --register [--target <session>] [--registered-by <name>]`); }
    else {
      const got = ensureReminder(rig, { target: flags.target ?? null, by: flags["registered-by"] ?? null, unlessStopped: !!flags["unless-stopped"] });
      if (flags.json) console.log(JSON.stringify(got));
      else console.log(!got.ok ? `needs-notes: ${got.why}` : got.optedOut ? `Someone stopped the daily reminder (job ${got.jobId}), so it stays off; run setup --register without --unless-stopped to turn it back on.` : got.existing ? `The daily reminder is already set (job ${got.jobId}, for ${got.target}).` : `Registered the daily reminder for ${got.target} (job ${got.jobId}).`);
      if (!got.ok) process.exitCode = 1;
    }
  } else {
    console.error(`needs-notes: unknown command "${cmd}". Use gather [<person>] [--json], or setup --register.`);
    process.exitCode = 2;
  }
}
