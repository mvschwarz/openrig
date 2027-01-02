// @ts-check
// Needs you's conditions (team recovery). A team that can't work is the person's to-do even though nobody
// asked: agents waiting for a sign-in, and an agent that open work waits on and that nobody stopped on purpose. They aren't asks: no Answer, nothing recorded in Core.
// Each clears itself when its cause clears, then shows in History as "Cleared · <when>" for HISTORY_MS. Built only from what the host
// already reads (this machine's roster, the other machines' agents, the stopped agent's open queue rows); the agent's own state stays its
// state (Stopped unexpectedly, or the sign-in reason) on Agents.
import { recoveryOf, PROVIDER } from "../../web/places/agents/recovery.mjs";

export const HISTORY_MS = 24 * 3600_000, OPEN_MAX = 5;
/** A program read aloud from a vowel sound takes "an": "an npm command", "an ls command", "an echo command"; "a git command". */
const AN = { test: (/** @type {string} */ p) => ["npm", "ls", "echo", "rm", "mv"].includes(p) || /^[aeio]/.test(p) };
export const RWORDS = Object.freeze({
  // The wording is fixed; the one-agent forms follow the same two tests.
  signin: (/** @type {string[]} */ names, /** @type {string} */ machine, /** @type {string} */ p, /** @type {boolean} */ lost) =>
    `${names.length === 1 ? names[0] : `${names.length} agents`} on ${machine} can't work until ${lost ? `you sign in to ${p} again` : `${p} is signed in`}`,
  signinGo: (/** @type {boolean} */ lost) => (lost ? "Sign in again" : "Sign in"),
  signinThere: (/** @type {string} */ machine) => `Sign in on ${machine}'s own Studio.`,
  stopped: (/** @type {string} */ name, /** @type {string} */ item) => `${name} has stopped with work open: ${item}`,
  restart: (/** @type {string} */ name) => `Restart ${name}`,
  // A terminal prompt with no answer route of its own is answered in its terminal.
  prompt: (/** @type {string} */ name) => `${name} is waiting at a prompt in its terminal`,
  // What it asks, so the person can decide before switching. The command follows as code (Codex only:
  // Core reads a Claude prompt from its hooks, which carry no command, so a Claude agent keeps the line above).
  promptRun: (/** @type {string} */ name) => `${name} asks to run:`,
  // A Claude prompt names only its program (Core's contract): "ada asks to run an `npm` command".
  promptProgram: (/** @type {string} */ name, /** @type {string} */ program) => `${name} asks to run ${AN.test(program) ? "an" : "a"}`,
  programCommand: "command",
  answerThere: "Answer in its terminal →",
  cleared: "Cleared",
});

/** The Sign-ins page on another machine's own Studio (its page), or null. @param {string | null | undefined} page */
export const signinsOn = (page) => { try { return page ? new URL("/accounts", page).href : null; } catch { return null; } };

/**
 * The conditions now. here: this machine's name and roster agents; machines: [{ id, name, page?, agents }]; openOf(agent): its open queue
 * rows' first summary and id, read only for a stopped agent of this machine (Restart is this machine's verb); it throws when they couldn't
 * be read. unknown collects the card ids (or id prefixes) whose cause couldn't be read this time, for the history's note: never "Cleared"
 * from a failed read.
 * A machine whose agents are only as last seen (stale) makes no prompt card: Agents shows those as "Last seen", never waiting.
 * @param {{ here: { name: string, agents: any[] }, machines?: { id: string, name: string, page?: string | null, agents: any[], stale?: boolean }[],
 *   openOf?: (a: any) => Promise<{ id: string, title: string } | null>, unknown?: string[] }} o
 */
export async function conditionsOf({ here, machines = [], openOf = async () => null, unknown = [] }) {
  /** @type {any[]} */ const out = [];
  const signins = (/** @type {any[]} */ agents, /** @type {string} */ key, /** @type {string} */ machine, /** @type {string | null} */ href, /** @type {boolean} */ external) => {
    /** @type {Map<string, { names: string[], lost: boolean }>} */ const by = new Map();
    for (const a of agents) {
      // A sign-in the host is checking asks nothing of the person, so it's no Needs you card (Agents and Sign-ins say "Checking…").
      const r = recoveryOf(a); if (r?.reason !== "signin" || !r.provider || r.checking) continue;
      const g = by.get(r.provider) ?? { names: [], lost: false }; g.names.push(String(a.name ?? a.seat ?? a.id)); g.lost ||= r.lost; by.set(r.provider, g);
    }
    for (const [p, g] of by) out.push({ id: `recovery:signin:${key}:${p}`, kind: "signin", provider: p, where: machine, agents: g.names,
      title: RWORDS.signin(g.names, machine, PROVIDER[/** @type {"claude" | "codex"} */ (p)], g.lost),
      action: href ? { label: RWORDS.signinGo(g.lost), href, external } : null, note: href ? "" : RWORDS.signinThere(machine) });
  };
  signins(here.agents ?? [], "here", here.name, "/accounts", false);
  for (const m of machines) signins(m.agents ?? [], m.id, m.name, signinsOn(m.page), true);
  // An agent waiting at a prompt in its terminal: the same fact Agents counts under "Needs you"
  // (Core's activity needs-input, recoveryOf's order: a sign-in or a stop says more), so the two pages agree. One card each, answered in
  // its terminal; askKey and last let Needs you drop it when the agent's own ask card already answers it (askedAlready below).
  const prompts = (/** @type {any[]} */ agents, /** @type {string} */ key, /** @type {string} */ machine, /** @type {string | null} */ mid) => {
    for (const a of agents) {
      // A shell's prompt in an agent's pane (Core: the agent dropped to its shell, about.agentGone) is no agent waiting on an answer.
      if (recoveryOf(a)?.reason !== "prompt" || typeof a.id !== "string" || a.about?.agentGone === true) continue;
      const name = String(a.name ?? a.seat ?? a.id), cmd = typeof (a.about?.promptCommand ?? a.promptCommand) === "string" ? String(a.about?.promptCommand ?? a.promptCommand) : "";
      const prog = !cmd && typeof (a.about?.promptProgram ?? a.promptProgram) === "string" ? String(a.about?.promptProgram ?? a.promptProgram) : "";
      out.push({ id: `recovery:prompt:${key}:${a.id}`, kind: "prompt", where: machine, agents: [name], agent: a.id, ...(cmd ? { command: cmd } : prog ? { program: prog } : {}),
        askKey: mid ? `${mid}/${a.seat ?? a.id}` : a.id, last: a.about?.lastActivity ?? a.lastActivity ?? null,
        title: cmd ? RWORDS.promptRun(name) : prog ? RWORDS.promptProgram(name, prog) : RWORDS.prompt(name), action: { label: RWORDS.answerThere, href: `/agents/${encodeURIComponent(a.id)}?tab=term`, external: false }, note: "" });
    }
  };
  prompts(here.agents ?? [], "here", here.name, null);
  for (const m of machines) if (!m.stale) prompts(m.agents ?? [], m.id, m.name, m.id);
  // A stopped agent of this machine that open work waits on: one card each, naming the first open item. Signed-out ones are the sign-in
  // card's (Restart alone won't help them), and one stopped with nothing open never makes a card.
  // Nor does one a person stopped on purpose: its work is paused, not waiting on anyone.
  for (const a of here.agents ?? []) {
    const r = recoveryOf(a); if (r?.reason !== "stopped" || r.onPurpose) continue;
    const open = await openOf(a).then((x) => x, () => undefined);
    if (open === undefined) { unknown.push(`recovery:stopped:${a.id}`); continue; }   // its open work couldn't be read: as it was
    if (!open) continue;
    const name = String(a.name ?? a.id);
    out.push({ id: `recovery:stopped:${a.id}`, kind: "stopped", where: here.name, agents: [name], agent: a.id, item: open.id,
      title: RWORDS.stopped(name, open.title), action: { label: RWORDS.restart(name), href: `/agents/${encodeURIComponent(a.id)}?restart=1`, external: false }, note: "" });
  }
  return out;
}

/** One paired machine's agents read, for the conditions: { machine, unknown }. machine is what conditionsOf takes, or null when the read
 *  doesn't say what its agents are doing now; unknown lists the card-id prefixes whose cause couldn't be read (never "Cleared" from a
 *  failed read):
 *  - read now: the machine, nothing unknown;
 *  - kept from before (readAt): its agents as last seen, for sign-in; no prompt is known, so its prompt cards keep their state;
 *  - unreachable (200 with a why and no readAt, machines.mjs agents()), or a failed read: no machine, and both its sign-in and prompt cards
 *    keep their state (an unreachable machine once cleared its cards as "Cleared").
 *  @param {{ id: string, name: string, page?: string | null }} m @param {any} r agentsOf's answer, or null */
export function machineRead(m, r) {
  const ok = r?.status === 200 && Array.isArray(r.body?.agents);
  const stale = ok && typeof r.body.readAt === "string";
  const unreachable = ok && !stale && typeof r.body.why === "string" && r.body.why !== "";
  if (!ok || unreachable) return { machine: null, unknown: [`recovery:signin:${m.id}:`, `recovery:prompt:${m.id}:`] };
  // A read cut short of agents or rigs (truncated, or rigs it couldn't read) hasn't seen every agent: an absence there proves nothing,
  // so the machine's prompt and sign-in cards keep their state. A services-only cut is a whole agent list.
  const t = r.body.truncated, cut = !!(t?.agents || t?.rigs) || (Array.isArray(r.body.unreadRigs) && r.body.unreadRigs.length > 0);
  // cut: this read didn't see every agent, so a count built on it isn't a sure one (host.mjs makes the read unread).
  return { machine: { id: m.id, name: r.body.machine?.name ?? m.name, page: r.body.machine?.page ?? m.page ?? null, agents: r.body.agents, stale }, cut,
    unknown: cut ? [`recovery:prompt:${m.id}:`, `recovery:signin:${m.id}:`] : stale ? [`recovery:prompt:${m.id}:`] : [] };
}

/** A prompt card whose agent already has an open ask in Needs you that came up at or after it stopped (Agents' rule, locations.mjs: that
 *  ask is the same question, and its card is the answer route). An older ask, or a stop whose time isn't known, is another question.
 *  @param {any} card @param {any[]} items Needs you's own items */
export function askedAlready(card, items) {
  if (card?.kind !== "prompt") return false;
  const last = Date.parse(String(card.last ?? "")); if (!Number.isFinite(last)) return false;
  return (Array.isArray(items) ? items : []).some((it) => {
    if (it?.layer && it.layer !== "current") return false;
    const seat = it?.from?.address, key = it?.machine ? `${it.machine}/${seat}` : seat;
    return key === card.askKey && Date.parse(String(it.updatedAt ?? it.createdAt ?? "")) >= last;
  });
}

/** A Hosted box's own "sign in" ask (a row from its lead to the owner, "<machine>: sign in to Claude"), while that
 *  machine's Sign-in card for the same coding agent is current: the card is the same thing waiting, with its Sign in button, so the ask
 *  isn't a second card or a second count. The box closes its ask once the sign-in is done; the card clears from the same fact.
 *  @param {any} item a Needs you item @param {any[]} cards the current conditions */
export function signinAskFolded(item, cards) {
  if (!item || (item.layer && item.layer !== "current")) return false;
  const m = /^.{1,160}: sign in to (Claude|Codex)$/.exec(String(item.title ?? "")); if (!m) return false;
  const id = `recovery:signin:${item.machine && item.machine !== "local" ? item.machine : "here"}:${m[1].toLowerCase()}`;
  return (Array.isArray(cards) ? cards : []).some((c) => c?.kind === "signin" && c.id === id);
}

/** What a condition is waiting on, as one string: a Dismiss holds only while this stays the same (a prompt card's last activity, its
 *  command, the agents, the stopped agent's item), so the next prompt, or any change, makes the card again. @param {any} c */
export const causeOf = (c) => JSON.stringify([c?.kind ?? null, c?.last ?? null, c?.command ?? null, c?.program ?? null, c?.item ?? null, (c?.agents ?? []).join(",")]);

/** Keeps when each condition was first seen and when it cleared, so a cleared one shows in History for HISTORY_MS. -> { current, cleared }
 *  A current card whose cause couldn't be read this time (its id, or an id starting with one of unknown's prefixes) stays current with its
 *  Since: only a read that shows the cause gone clears it.
 *  Dismiss (a prompt card for an agent idle at its normal prompt, with only "Answer in its terminal"): anyone here hides a card
 *  they can't act on, for everyone, while its cause stays the same; it reads "Dismissed · <when>" in History. A changed cause, or the card
 *  gone, ends the dismissal, so a new prompt makes a new card. store: { load(): object | null, save(object) }, so a Studio restart keeps
 *  them. */
export function createConditionHistory({ now = Date.now, store = null } = {}) {
  /** @type {Map<string, { card: any, since: number, clearedAt: number | null }>} */ const seen = new Map();
  /** @type {Map<string, { cause: string, at: number, by: string | null }>} */ const dismissed = new Map();
  try { for (const [id, d] of Object.entries(store?.load?.() ?? {})) if (d && typeof d.cause === "string" && Number.isFinite(d.at)) dismissed.set(id, { cause: d.cause, at: d.at, by: typeof d.by === "string" ? d.by : null }); } catch { /* none kept */ }
  const keep = () => { try { store?.save?.(Object.fromEntries(dismissed)); } catch { /* kept in memory until the next save */ } };
  return {
    /** Dismiss a current card by its id. -> { ok: true } | { ok: false, why } @param {string} id @param {string | null} [by] */
    dismiss(id, by = null) {
      const e = seen.get(String(id ?? ""));
      if (!e || e.clearedAt !== null) return { ok: false, why: "That card isn't waiting any more." };
      dismissed.set(String(id), { cause: causeOf(e.card), at: now(), by: by ? String(by).slice(0, 120) : null }); keep();
      return { ok: true };
    },
    /** @param {any[]} cards the conditions read now @param {string[]} [unknown] not read this time: an id prefix ends with ":" (a whole
     *  machine or kind), anything else is one card's exact id (one agent: lead@team never covers lead@team2; CodeRabbit 5031458556) */
    note(cards, unknown = []) {
      const t = now(), ids = new Set(cards.map((c) => c.id)), unread = (/** @type {string} */ id) => unknown.some((u) => (u.endsWith(":") ? id.startsWith(u) : id === u));
      // A prompt card's Since is when its wait began (Core's last activity, the time Agents counts its minutes from), not when Studio first
      // read it (a 12-minute wait showed "Since" the moment Needs you was opened). Never later than now.
      const began = (/** @type {any} */ c) => { const b = c?.kind === "prompt" ? Date.parse(String(c.last ?? "")) : NaN; return Number.isFinite(b) && b <= t ? b : t; };
      for (const c of cards) { const e = seen.get(c.id); seen.set(c.id, { card: c, since: e && e.clearedAt === null ? e.since : began(c), clearedAt: null }); }
      for (const [id, e] of seen) {
        if (!ids.has(id) && e.clearedAt === null && !unread(id)) e.clearedAt = t;
        if (e.clearedAt !== null && t - e.clearedAt > HISTORY_MS) seen.delete(id);
      }
      const iso = (/** @type {number} */ ms) => new Date(ms).toISOString();
      // A dismissal holds while its card is current with the same cause; otherwise it ends (kept as long as the cause wasn't read).
      let changed = false;
      for (const [id, d] of dismissed) {
        const e = seen.get(id);
        // A cause not read this time never ends a dismissal, even before this process has seen the card (a Studio restart whose first
        // read of a machine was unknown), as a failed read never clears a card.
        if (unread(id)) continue;
        if (!e || e.clearedAt !== null || causeOf(e.card) !== d.cause) { dismissed.delete(id); changed = true; }
      }
      if (changed) keep();
      const all = [...seen.values()], isDismissed = (/** @type {any} */ e) => e.clearedAt === null && dismissed.has(e.card.id);
      const shut = (/** @type {any} */ e) => (isDismissed(e) ? /** @type {any} */ (dismissed.get(e.card.id)).at : Number(e.clearedAt));
      return {
        current: all.filter((e) => e.clearedAt === null && !isDismissed(e)).map((e) => ({ ...e.card, recovery: true, layer: "current", at: iso(e.since) })),
        cleared: all.filter((e) => e.clearedAt !== null || isDismissed(e)).sort((x, y) => shut(y) - shut(x))
          .map((e) => ({ ...e.card, recovery: true, layer: "decided", action: null, at: iso(e.since), clearedAt: iso(shut(e)), ...(isDismissed(e) ? { dismissed: true } : {}) })),
      };
    },
    _seen: seen,
  };
}
