// @ts-check
// A Needs you card's conversation when the card is on another of the person's machines (the usual case once machines are paired): the
// question goes to the agent who owns the work there as an Ask row tagged with the card (server/places/machineask.mjs), and the thread is
// that machine's Ask rows for this card, each with its answer once the agent closes it. Correlated (an answer is its own question's),
// saved with the card on its machine, and the same for every teammate who opens the card. A card on this machine keeps the conversation thread (index.mjs threadOf).

const MACHINE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SEAT = /^[^\s@]{1,120}@[^\s@]{1,120}$/;
/** Who a card on another machine is asked about, by name: the agent holding it there, else the agent that asked; else that machine's own
 *  Advisor (the machine says if it doesn't run one). Never "your lead". null for a card on this machine (index.mjs ownerOf decides there). */
export function remoteAskeeOf(i) {
  if (!i?.machine || !MACHINE.test(String(i.machine))) return null;
  const from = i.asker ?? i.from;
  const a = i.assignee?.kind === "agent" ? i.assignee : from?.kind === "agent" ? from : null;
  if (a && SEAT.test(String(a.address ?? ""))) return { ...a, machine: i.machine };
  return { kind: "agent", name: `Advisor · ${i.machineName || i.machine}`, address: "advisor-lead@kernel", machine: i.machine };
}
const enc = encodeURIComponent;
export const cardThreadUrl = (/** @type {{ machine: string }} */ o, /** @type {string} */ cardId) => `/api/places/machineask/${enc(o.machine)}/thread?card=${enc(cardId)}`;
export const cardAskUrl = (/** @type {{ machine: string }} */ o) => `/api/places/machineask/${enc(o.machine)}`;
/** Someone else's question, named as their address reads (an e-mail, or a person's id), never "You". */
// The server names the asker (their People name, or the e-mail they signed in with); anything that still reads as an id is "A teammate".
const personName = (/** @type {string | null} */ by0) => { const by = by0 ? by0.split("@").slice(0, 2).join("@") : "";   // never home's host stamp
  return !by || by.endsWith("@external") ? "A teammate" : by; };
/**
 * The thread's lines as the card's chat rows: each question (yours as "You", a teammate's by name), then its answer from the agent once it
 * has one. The same row shape as the conversation thread (from: "me" | "person" | "agent", text, at).
 * @param {Array<any>} lines
 */
export function rowsOfLines(lines, /** @type {string} */ name = "The agent") {
  const out = [];
  for (const l of Array.isArray(lines) ? lines : []) {
    if (typeof l?.q !== "string" || !l.q) continue;
    out.push(l.mine ? { from: "me", text: l.q, at: l.at ?? "" } : { from: "person", by: personName(l.by ?? null), text: l.q, at: l.at ?? "" });
    // Passed on (the server folds the successor onto this line): the answer and the wait are the new agent's, by its name.
    const passed = typeof l.passedFrom === "string" && typeof l.to === "string" && l.to !== l.passedFrom;
    const first = passed ? seatName(l.passedFrom) : name, now = passed ? seatName(l.to) : name;
    if (typeof l.answer === "string" && l.answer) {
      if (passed) out.push({ from: "note", text: `${first} passed this to ${now}.`, at: "" });
      out.push({ from: "agent", text: l.answer, at: l.answeredAt ?? "", ...(passed ? { by: now } : {}) }); continue;
    }
    if (passed) {
      // Still with the new agent (waiting on it, by name), unless it too closed it, held it up, or passed it on again.
      out.push({ from: "note", text: `${first} passed this to ${now}.`, at: "", waiting: true, who: now });
      const after = closedNote(l, now);
      if (after) out.push(after.waiting ? { ...after, who: now } : after);
      continue;
    }
    // Closed with no answer, or handed on: said, and the thread stops waiting (a question that ended this way never "waits" for good).
    const note = closedNote(l, name);
    if (note) out.push(note);
  }
  return out;
}
/** An agent's seat as a name (risk@team -> risk); the page names the card's own agent its own way. */
const seatName = (/** @type {string} */ a) => a.split("@")[0] || a;
/** What happened to a question that has no answer: handed on, closed without an answer, or held up (still waiting); null while it waits. */
export function closedNote(l, /** @type {string} */ name) {
  const st = String(l?.state ?? "");
  if (st === "handed-off" || l?.closure === "handed_off_to") return { from: "note", text: `${name} passed this on to someone else.`, at: l.answeredAt ?? "" };
  if (st === "done" || st === "failed" || st === "canceled" || st === "cancelled" || st === "denied") return { from: "note", text: `${name} closed this without an answer.`, at: "", again: true, q: typeof l?.q === "string" ? l.q : "" };   // "Ask again?" puts q back in the box
  if (st === "blocked") return { from: "note", text: `${name} is held up on this.`, at: "", waiting: true };
  return null;
}
/** A reason worth showing a person as it came: already a sentence (a capital first, an end stop), never a code or a fragment. */
const sentence = (/** @type {unknown} */ why) => typeof why === "string" && /^[A-Z][^\n]{3,300}[.!?]$/.test(why.trim()) ? why.trim() : null;
/** What the thread read says when it can't be read (never an empty thread passed off as "no questions yet"). machine: its name as shown. */
export function threadWhy(res, /** @type {string} */ machine = "That machine", shown = false) {
  // With the conversation already on screen, the words never say it can't be shown: it's the conversation as last read.
  if (shown && (!res || res.ok === false || res.state === "unreadable")) return `${res?.state === "unreadable" ? `${machine} couldn't be reached just now.` : "This card's conversation couldn't be read again just now."} This is the conversation as last read.`;
  if (!res || res.ok === false) return sentence(res?.why) ?? "This card's conversation couldn't be read just now. Check again in a moment.";
  if (res.state === "unreadable") return `${machine} couldn't be reached just now, so this card's conversation can't be shown here. It's still kept on ${machine}.`;
  if (res.state === "older") return `${machine} needs a newer OpenRig to show this card's conversation here. Update OpenRig there, and it shows.`;
  return null;
}
/** Opening a card whose machine can't be read: said on the card, so a teammate knows questions about it may be kept there (it isn't known
 *  whether any are). null when it was read. */
export function peekWhy(res, /** @type {string} */ machine = "That machine") {
  if (!res || res.ok === false) return "Questions about this card couldn't be read just now. Check again in a moment.";
  if (res.state === "unreadable") return `${machine} couldn't be reached just now, so any questions about this card can't be shown here.`;
  if (res.state === "older") return `${machine} needs a newer OpenRig to show questions about this card here. Update OpenRig there, and they show.`;
  return null;
}
/** An Ask's outcome in the card's words (machineask: sent | unknown | refused). */
export function askOutcome(s, /** @type {string} */ name) {
  if (s?.ok === true) return { status: null, warn: false, sent: true };
  // Maybe sent: the words stay in the box until the thread shows the question (never sent twice by a press here).
  if (!s || s.outcome === "unknown" || s.unknown) return { status: `Not confirmed yet: ${name} may not have your question. It's still in the box. Check again shows whether it arrived.`, warn: false };
  const why = sentence(s.why);
  return { status: `${name} couldn't take your question.${why ? ` ${why.replace(/[.!?]$/, "")}.` : ""} Try again.`, warn: true };
}
