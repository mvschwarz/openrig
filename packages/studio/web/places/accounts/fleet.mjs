// @ts-check
// Sign-ins on the fleet's other machines: one section per paired machine, in the one tree's order and with its
// name exactly as Agents shows it. A machine with nothing waiting is one closed line, "<machine> · All signed in"; one
// with agents waiting opens on its needs ("Claude · 4 agents need it signed in") and that machine's own supported flow: its Studio's Sign-ins
// where its host entry names one, else the exact step there. Nothing here signs in across machines.
import { html, nothing } from "../../shell/tpl.mjs";

export const FSWORDS = Object.freeze({
  // The subject is the agents, plural whatever the count (not "Agents on 1 machine is waiting").
  waiting: (/** @type {number} */ n) => `Agents on ${n} machine${n === 1 ? "" : "s"} are waiting for a sign-in:`,
  allSigned: "All signed in",
  need: (/** @type {string} */ app, /** @type {number} */ n) => `${app} · ${n} agent${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} it signed in`,
  signInThere: (/** @type {string} */ machine) => `Sign in on ${machine}'s Studio`,
  // The exact step on that machine: its shell connection (the host entry's ssh note), then each waiting agent's own terminal, where it's
  // waiting at its sign-in prompt.
  stepSsh: "On that machine: run",
  stepOn: (/** @type {string} */ machine) => `On ${machine}:`,
  stepAttach: "then for each agent, run its attach command and follow its sign-in prompt:",
  stepAttachOnly: "for each agent, run its attach command and follow its sign-in prompt:",
  noAttach: "(its attach command isn't available here)",
  asOf: (/** @type {string} */ t) => `as of ${t}`,
  unreadable: (/** @type {string} */ machine) => `${machine} couldn't be read just now, so its sign-ins aren't shown.`,
  // Some of its rigs couldn't be read: what was read is shown, and those rigs are named (never "All signed in").
  partial: (/** @type {string[]} */ rigs) => `Agents in ${rigs.join(", ")} couldn't be read just now, so their sign-ins aren't shown.`,
  cant: "Your other machines' sign-ins couldn't be read just now.",
});
export const APP_NAME = Object.freeze({ claude: "Claude", codex: "Codex" });

const byName = (/** @type {string} */ a, /** @type {string} */ b) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
const hm = (/** @type {string} */ iso) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };
/** A machine's section id on this page. @param {string} id */
export const sectionId = (id) => `signin-m-${String(id).replace(/[^A-Za-z0-9_-]/g, "-")}`;
/** Its own Studio's Sign-ins (an https page from its host entry), or null. @param {unknown} page */
export const signinsAt = (page) => { try { if (typeof page !== "string" || !page.startsWith("https://")) return null; const u = new URL(page); u.username = ""; u.password = ""; u.pathname = `${u.pathname.replace(/\/+$/, "")}/accounts`; u.search = ""; u.hash = ""; return u.toString(); } catch { return null; } };

/** The other machines' sign-ins, under this machine's. @param {any} d the signins answer @returns {any} */
export function fleetSigninsTpl(d) {
  if (!d) return nothing;
  if (d.ok === false) return html`<p class="v2-none" role="status" data-fleet-signins-cant>${FSWORDS.cant}</p>`;
  const ms = (Array.isArray(d.machines) ? d.machines : []).filter((m) => m && typeof m.id === "string").sort((a, b) => byName(String(a.name), String(b.name)));
  if (!ms.length) return nothing;
  const waiting = ms.filter((m) => m.needs?.length);
  return html`<section class="acct-fleet" data-fleet-signins>
    ${waiting.length ? html`<p class="or-notice warn" role="status" data-fleet-waiting>${FSWORDS.waiting(waiting.length)} ${waiting.map((m, i) => html`${i ? ", " : ""}<a class="or-link" href=${`#${sectionId(m.id)}`}>${m.name}</a>`)}.</p>` : nothing}
    ${ms.map(machineTpl)}
  </section>`;
}

/** One machine's section. @param {any} m */
function machineTpl(m) {
  const when = m.state === "kept" && m.readAt ? hm(m.readAt) : "";
  if (m.state === "unreadable") return html`<div class="card acct-machine" id=${sectionId(m.id)} data-fleet-machine=${m.id}><h3 class="wk-h3">${m.name}</h3><p class="muted">${FSWORDS.unreadable(m.name)}</p></div>`;
  const partial = Array.isArray(m.unread) && m.unread.length ? html`<p class="muted" data-fleet-partial>${FSWORDS.partial(m.unread)}</p>` : nothing;
  if (!m.needs?.length && partial !== nothing) return html`<div class="card acct-machine" id=${sectionId(m.id)} data-fleet-machine=${m.id}><h3 class="wk-h3">${m.name}</h3>${partial}</div>`;
  if (!m.needs?.length) return html`<details class="card acct-machine" id=${sectionId(m.id)} data-fleet-machine=${m.id}><summary><b>${m.name}</b> <span class="muted">· ${FSWORDS.allSigned}${when ? ` · ${FSWORDS.asOf(when)}` : ""}</span></summary></details>`;
  const there = signinsAt(m.page);
  return html`<details open class="card acct-machine" id=${sectionId(m.id)} data-fleet-machine=${m.id}><summary><b>${m.name}</b>${when ? html` <span class="muted">· ${FSWORDS.asOf(when)}</span>` : nothing}</summary>
    ${partial}${m.needs.map((/** @type {any} */ n) => html`<p data-fleet-need=${n.app}>${FSWORDS.need(APP_NAME[/** @type {"claude" | "codex"} */ (n.app)] ?? n.app, n.agents.length)}</p>`)}
    ${there ? html`<p><a class="btn ghost sm" data-fleet-signin-there href=${there} target="_blank" rel="noopener">${FSWORDS.signInThere(m.name)} ↗</a></p>`
      : html`<div class="v2a-note" data-fleet-step>${typeof m.ssh === "string" && m.ssh ? html`<p>${FSWORDS.stepSsh} <code class="mono" data-ssh>${m.ssh}</code>, ${FSWORDS.stepAttach}</p>` : html`<p>${FSWORDS.stepOn(m.name)} ${FSWORDS.stepAttachOnly}</p>`}
        <ul>${m.needs.flatMap((/** @type {any} */ n) => n.agents).map((/** @type {any} */ a) => html`<li>${a.name} · ${a.attach ? html`<code class="mono" data-attach>${a.attach}</code>` : FSWORDS.noAttach}</li>`)}</ul></div>`}
  </details>`;
}
