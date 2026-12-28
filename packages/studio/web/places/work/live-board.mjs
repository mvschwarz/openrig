// @ts-check
// Live's board (Work › Live): the structure (live-structure.mjs) drawn. A card is a slice; it keeps its lane in its mission's row and crosses
// the five steps sideways when its records move it. A square is a request; it keeps its place inside its card and crosses waiting, claimed,
// done. Services and the unfiled pile sit beside the missions, each request a row with its small track. Nothing moves up or down: a move
// always means something happened to that one thing. A thick amber card has stopped: every open request in it is late, or nothing in it has
// moved for an hour.
import { html, nothing, repeat } from "../../shell/tpl.mjs";
import { STEPS, stepCol, squareCol } from "./live-structure.mjs";

const HOUR_MS = 3_600_000, PER_ROW = 4;
const dur = (/** @type {number} */ ms) => { const m = Math.max(0, Math.round(ms / 60_000)); return m < 1 ? "just now" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`; };
const nameOf = (/** @type {string} */ a) => (String(a ?? "").endsWith("@external") ? "you" : String(a ?? "").split("@")[0] || "someone");

/** A card's look: need (a request in it waits on you), stop (every open request is late, or nothing moved for an hour), late (one is). */
export function cardState(card, now, isLate) {
  const open = card.requests.filter((/** @type {any} */ r) => r.st !== "done");
  const need = open.some((/** @type {any} */ r) => r.need), late = open.filter((/** @type {any} */ r) => isLate(r));
  const last = Math.max(0, ...card.requests.map((/** @type {any} */ r) => r.since ?? 0));
  const stop = open.length > 0 && (late.length === open.length || now - last > HOUR_MS);
  return { need, stop, late: late.length > 0 };
}

/** Squares inside a card: each request in its third (waiting, claimed, done), numbered in its third by the log's order. */
export function squaresOf(requests) {
  const n = [0, 0, 0];
  return requests.map((/** @type {any} */ r) => { const c = squareCol(r); return { r, c, k: n[c]++ }; });
}

/**
 * The board. s: structureOf(...); o: { now, isLate(r), href(id), lanes: Map(missionId -> slice keys in lane order) }.
 * lanes: the caller keeps each mission's slice order across draws (a new slice takes the next lane; a slice never moves up or down).
 */
export function boardTpl(s, o) {
  const { now, isLate, href } = o, nm = o.who ? o.who.person : nameOf;   // o.who: live.mjs liveWho's, so only the viewer is "you"
  const sq = (/** @type {any} */ x) => html`<a class=${["q", x.r.need ? "n" : isLate(x.r) ? "l" : x.c === 1 ? "c" : x.c === 2 ? "d" : ""].join(" ")}
    style="--zz:${x.c};left:calc(${x.c} * 33.333% + ${x.k % PER_ROW} * var(--lb-g));top:calc(${Math.floor(x.k / PER_ROW)} * var(--lb-g))"
    href=${href(x.r.id)} title=${`${x.r.title ?? "A request"} · ${x.r.need ? `waiting on ${nm(x.r.to)}` : x.c === 0 ? `waiting for ${nm(x.r.to)}` : x.c === 1 ? `claimed by ${nm(x.r.to)}` : "done"}`}></a>`;
  const row = (/** @type {any} */ r) => html`<a class=${["lb-row", r.st === "done" ? "done" : "", r.need ? "need" : isLate(r) ? "late" : ""].filter(Boolean).join(" ")} href=${href(r.id)}>
    <strong>${r.title ?? "(no summary)"}</strong><span class="tm">${r.st === "done" ? "Done" : dur(now - r.since)}</span><i class="trk" style="--c:${squareCol(r)}"><i></i></i></a>`;
  const missions = s.missions.filter((/** @type {any} */ m) => m.slices.length || m.notInSlice.length);
  return html`<div class="lb">
    <div class="lb-main">
      <div class="lb-cols">${STEPS.map(([, w]) => html`<span>${w}</span>`)}</div>
      ${missions.length ? repeat(missions, (/** @type {any} */ m) => m.id, (/** @type {any} */ m) => {
        const order = o.lanes.get(m.id) ?? [];
        for (const c of m.slices) if (!order.includes(c.key)) order.push(c.key);
        o.lanes.set(m.id, order);
        const proven = m.slices.filter((/** @type {any} */ c) => c.step === "proven").length;
        return html`<section class="lb-ms"><header><h3>${m.title}</h3><span class="q">${proven} of ${m.slices.length} slices proven</span></header>
          <div class="lb-lanes" style="--n:${Math.max(1, order.length)}">${repeat(m.slices, (/** @type {any} */ c) => c.key, (/** @type {any} */ c) => {
            const st = cardState(c, now, isLate), open = c.requests.filter((/** @type {any} */ r) => r.st !== "done").length;
            const said = `${c.title}: ${STEPS[stepCol(c.step)][1]}${c.since ? ` since ${new Date(c.since).toLocaleString()}` : ""}. ${open} open of ${c.requests.length}.`;
            return html`<div class=${["lb-sc", st.need ? "need" : st.stop ? "stop" : st.late ? "late" : ""].filter(Boolean).join(" ")} style="--c:${stepCol(c.step)};--l:${order.indexOf(c.key)}" role="group" aria-label=${said} title=${said}>
              <strong>${c.title}</strong><span class="tm">${c.since ? dur(now - Date.parse(c.since)) : ""}</span>
              <small>${open ? `${open} open` : c.requests.length ? "all done" : "no requests here"}</small>
              <span class="lb-sq">${squaresOf(c.requests).map(sq)}</span></div>`;
          })}</div>
          ${m.notInSlice.length ? html`<div class="lb-loose"><span class="q">Not in a slice · ${m.notInSlice.length}</span><span class="lb-sq">${squaresOf(m.notInSlice).map(sq)}</span></div>` : nothing}</section>`;
      }) : html`<p class="q">No missions with slices here yet.</p>`}
      ${s.folded.length ? html`<p class="q lb-folded">Under the board: ${s.folded.map((/** @type {any} */ f) => `${f.title} (${f.why === "closed" ? "closed" : f.why === "paused" ? "paused, no one on it" : "not known yet"})`).join(" · ")}</p>` : nothing}
    </div>
    <aside class="lb-side">
      ${s.services.length ? html`<p class="lb-sh">Services</p>${repeat(s.services, (/** @type {any} */ v) => v.id, (/** @type {any} */ v) => html`<section class="lb-sv"><header><h3>${v.title}</h3><span class="q">${v.requests.filter((/** @type {any} */ r) => r.st !== "done").length} open</span></header>
        ${v.requests.filter((/** @type {any} */ r) => r.st !== "done").slice(0, 6).map(row)}</section>`)}` : nothing}
      <section class="lb-un"><header><h3>Not in a mission or service</h3><span class="q">${s.unfiled.filter((/** @type {any} */ r) => r.st !== "done").length} open</span></header>
        <p class="sub lw-unf-line" data-lw-unfiled-line>Requests no one put in a mission. That's fine for one-off asks.</p>
        ${s.unfiled.filter((/** @type {any} */ r) => r.st !== "done").slice(0, 8).map(row)}</section>
    </aside></div>`;
}
