// @ts-check
// Link your machines into one Studio.
// Two halves of one Core pairing (server/places/link.mjs):
//   - linkForm / linkMachine: on the HOME Studio, link another machine by its address (or a Tailscale peer's name), then wait while that
//     machine decides. Core stores the credential itself; the machine then shows in Locations.
//   - incomingLinks: on the machine BEING LINKED, the confirm, with the interim
//     lines that are true until Core can keep terminal typing out of a link and unlink one Studio alone.
import { html, render, nothing, mount } from "../../shell/tpl.mjs";

const POLL_MS = 3000;
export const LOCKDOWN_GUIDE = "https://openrig.ai/help/tailscale/";
/** A minute of the other machine not answering, by the clock (an unanswered poll waits for Core's ~10 s timeout,
 *  so 20 polls took over 4 minutes, not one). */
export const QUIET_MS = 60_000;
/** After a quiet minute, check every 20 s until Core's request lapses (10 minutes from the ask, plus a margin). Core completes a link only
 *  when the asking machine checks again, so stopping left an approval made over there uncollected */
const SLOW_MS = 20_000, ASK_MS = 10.5 * 60_000;
/** The quiet clock: when the run of unanswered polls began (the time the first of them was asked), or 0 once one answers. */
export const quietSince = (/** @type {number} */ since, /** @type {number} */ asked, /** @type {boolean} */ unanswered) => (unanswered ? since || asked : 0);
/** A primary button that's off looks off (the kit's bare .btn has no disabled look, so "Link this machine" read as ready). */
const OFF = "opacity:.45;cursor:not-allowed";

// The words, as written. Each line follows two tests: only what Studio knows, plus the one useful next step.
export const KWORDS = {
  // Forget, on a linked machine's own location in the home Studio. The words follow the two tests and the red-action rule ("Keep it" first, the red verb last).
  forget: "Forget this machine",
  forgetTitle: (/** @type {string} */ m) => `Forget ${m}?`,
  forgetLine: (/** @type {string} */ m) => `Forget removes ${m} from this Studio. It doesn't block access to the machine. To control which devices can reach it, use`,
  forgetRules: "Tailscale's access rules",
  // A machine linked without Tailscale: Core deletes its key here, so its next dial is refused.
  forgetDial: (/** @type {string} */ m) => `Forget removes ${m} from this Studio and deletes its key here, so ${m} can't connect again until you link it again.`,
  keep: "Keep it",
  forgetGo: (/** @type {string} */ m) => `Forget ${m}`,
  forgot: (/** @type {string} */ m) => `${m} is no longer in this Studio.`,
  // The confirm on the machine being linked
  // The requester's name is its own claim, and any device that reaches this machine can ask, so the
  // code leads, with what to do if nobody here just asked.
  title: (/** @type {string} */ me, /** @type {string} */ primary) => `Link ${me} to a Studio that calls itself "${primary}"?`,
  codeFirst: (/** @type {string} */ c) => `Approve only if your other Studio shows code ${c}. If you didn't just ask from your other Studio, decline.`,
  // Pairing hands that machine THIS machine's OpenRig operator key (Core 0.7.29, one key per machine).
  // "<Studio (host)>'s machine" read awkwardly, so the machine is named by what it runs.
  canIntro: (/** @type {string} */ primary) => `Linking gives the machine running ${primary} this machine's OpenRig operator key. With it, that machine's OpenRig, its agents and anyone using it can:`,
  // The operator key is full API access, including starting, stopping and removing
  // seats and setting a seat's launch wrapper (any command, run at its next launch).
  can: ["see, start, stop and configure this machine's rigs and agents, including the command an agent runs;", "read their conversations and work;", "talk to them, act on their work and change OpenRig's settings here."],
  noType: "It can't type into a terminal here unless you allow that separately.",
  // Interim, until Core can separate them: Talk and typing share Core's check, so with this machine's own terminal token neither works
  canWork: "act on their work and change OpenRig's settings here.",
  noTalkType: (/** @type {string} */ primary) => `While this machine has its own terminal token, ${primary} can't talk to its agents or type into their terminal sessions, but it can still start them with a command it chooses.`,
  everyone: (/** @type {string} */ primary) => `Everyone who can open ${primary}, and anything running on its machine, gets this access.`,
  // Every machine: the agents act with this machine's sign-ins. Real app names when known.
  signins: (/** @type {string} */ apps = "") => `Its agents work with this machine's sign-ins, such as ${apps || "Claude or Codex"}, so anyone with that access uses those accounts through them.`,
  // While the link runs over Tailscale:
  // On the tailnet, those routes need no key, so the link isn't the gate; the tailnet is. Linking grants what the terminal app's pairing
  // grants; the person's tailnet is the boundary, and Tailscale's own access rules are how to limit it.
  tailnet: "Any device on your tailnet can already reach OpenRig here, linked or not.",   // then the guide's link
  rules: "Tailscale's access rules",
  guide: "How to limit who reaches this machine",
  notNow: "Not now",
  link: "Link this machine",
  // A personal computer
  personal: "This looks like a personal computer.",
  personalWhy: (/** @type {string} */ primary) => `Its agents can read what they can reach on it, and once it's linked, anyone with access to ${primary} can ask them to. If it holds personal or payment information, link it only if that's what you want.`,
  // No hold: the terminal app's pairing grant; the tailnet is the boundary. The requester's own words already say
  // "<name>'s Studio (host)", so they stand for "<Primary>'s Studio" as they are.
  personalBlock: (/** @type {string} */ primary) => `Linking gives everyone who can open ${primary} full control of OpenRig on it, including choosing what its agents run, and any device on your tailnet can already reach it.`,
  personalRules: "can narrow who reaches it.",
  // One tick.
  tick: (/** @type {string} */ primary) => `I understand that everyone who can open ${primary} gets full control of OpenRig on this computer.`,
  tickType: (/** @type {string} */ primary) => `I understand that everyone who can open ${primary} gets full control of OpenRig on this computer.`,
  isServer: "This is a server or work machine",
  // A personal computer isn't linked yet (no per-link permissions or local revoke): this comes BEFORE the confirm, which only a machine the person
  // calls a shared server or work machine reaches.
  personalHeld: "This looks like a personal computer. For now, link only machines you use as shared servers or work machines, because linking gives full control of OpenRig on it.",
  itsServer: "It's a shared server or work machine",
  markedServer: "Marked as a server or work machine, so it accepts links from your network without asking you.",
  // A Linux computer (Core's pairing.accept_network_tickets is on by default there): its own switch.
  acceptOn: "This computer accepts links from your network without asking you.",
  askFirst: "Ask me first",
  acceptOff: "This computer asks you to approve each link from your network.",
  stopAsking: "Stop asking",
  undoServer: "Undo",
  // The confirm's own states
  code: (/** @type {string} */ c) => `Code ${c}. It should match the one shown where the link was asked for.`,
  // Core hands over the key only when the asking Studio checks again, so "Linked" isn't true yet at this moment.
  linked: (/** @type {string} */ primary) => `Approved. ${primary} finishes the link the next time it checks with this machine, within seconds while its page is open.`,
  declined: "Not linked. Nothing was shared.",
  incoming: "A Studio is asking to link this machine",
  // The home side
  linkTitle: "Link a computer on Tailscale",   // both forms named by the person's real choice
  linkWhat: "Use the other machine's Tailscale name or address. You'll approve the link on that machine.",
  address: "Address",
  linkGo: "Link",
  linkPeer: "Link",
  // The code once. It's what the person matches on the other machine, so it leads.
  waiting: (/** @type {string} */ m, /** @type {string} */ c) => `${c ? `Code ${c}. ` : ""}Waiting for ${m} to accept. Open Studio on ${m} and approve the link there${c ? `, or run rig host approve ${c} on it` : ""}.`,
  stillWaiting: (/** @type {string} */ m) => `${m} didn't answer just now. Still waiting; nothing was linked yet.`,
  approved: (/** @type {string} */ m) => `${m} is linked. Its agents show in Locations.`,
  denied: (/** @type {string} */ m) => `${m} declined the link. Nothing was linked.`,
  expired: (/** @type {string} */ m) => `The link to ${m} wasn't approved in time. Link again when you're at ${m}.`,
  lost: "This page lost track of that link. Check Locations, then link again if it isn't there.",
  // Stop checking after a minute with no answer; the request stays open on that machine.
  gaveUp: (/** @type {string} */ m) => `${m} hasn't answered for a minute. The request stays open there for ten minutes from when you asked: approve it there, and this page finishes the link when ${m} answers. Keep this page open.`,
  // A machine this one can't reach (behind a home router, no Tailscale); it dials this Studio itself.
  dialTitle: "Link a computer without Tailscale",
  // Said up front: dial-in linking is a setting on this machine, off by default (link.mjs WORDS.dialOff says how to turn it on).
  dialWhat: "For a machine behind a home or office router, when dial-in linking is on here (it's off by default). You run one command on it, then approve the link there.",
  dialName: "A name for it",
  dialGo: "Make the command",
  dialRun: (/** @type {string} */ m) => `Run this on ${m} within ten minutes:`,
  // Under the command: a plain install of OpenRig has no operator token, which linking hands to this machine, so the command stops there
  // and says how to make one (the CLI's own steps); said here first, so the person isn't surprised by it.
  dialToken: (/** @type {string} */ m) => `On a plain install, the command on ${m} first stops and asks for an operator token. Follow the steps it shows, then run the same command again.`,
  copy: "Copy",
  copied: "Copied",
  dialWaiting: (/** @type {string} */ m) => `Waiting for ${m} to connect.`,
  dialCode: (/** @type {string} */ m, /** @type {string} */ c) => `Code ${c}. Approve the link on ${m}: in its Studio, or with rig host approve ${c}.`,
  dialLinked: (/** @type {string} */ m) => `${m} is linked. It connects to this Studio by itself from now on, and its agents show in Locations.`,
  dialDenied: (/** @type {string} */ m) => `${m} declined the link. Nothing was linked.`,
  dialExpired: (/** @type {string} */ m) => `The link to ${m} wasn't finished in ten minutes. Make a new command when you're at ${m}.`,
  dialFailed: (/** @type {string} */ m) => `The link to ${m} didn't finish. Make a new command and try again.`,
};

/** The confirm's lines for this machine's facts (the confirm and the interim lines), in order: true of Core's actual grant today.
 *  -> { intro, bullets: string[], lines: string[], personal: string[] | null, tick: string | null } (personal: the yellow block's text; tick:
 *  its box's words). With this machine's own terminal token Core refuses the linked Studio's Talk too (one check today),
 *  so the third bullet and the line under the list say so. */
export function confirmLines(/** @type {any} */ here, /** @type {string} */ primary) {
  const personal = here?.personal === true, typeable = here?.terminalSeparate !== true;
  // "Any device on your tailnet can also reach them" is true only of a machine on a tailnet; the same page says "Tailscale
  // isn't set up on this machine" otherwise, so the line follows that read (here.onTailnet; only an explicit false drops it).
  const tailnet = here?.onTailnet === false ? [] : [KWORDS.tailnet];
  return {
    intro: KWORDS.canIntro(primary),
    // No interim terminal or unlink lines. Only a machine with its own terminal token gets a line, by
    // the two tests: Core refuses the linked Studio's Talk there, so "talk to them" isn't promised.
    bullets: typeable ? [...KWORDS.can] : [KWORDS.can[0], KWORDS.can[1], KWORDS.canWork],
    lines: [...(typeable ? [] : [KWORDS.noTalkType(primary)]), KWORDS.everyone(primary), KWORDS.signins(here?.apps), ...(personal ? [] : tailnet)],
    personal: personal ? [`${KWORDS.personal} ${KWORDS.personalBlock(primary)}`] : null,
    tick: personal ? (typeable ? KWORDS.tickType(primary) : KWORDS.tick(primary)) : null,
  };
}

/** Is this answer one of the link place's? (a missing place on an older Studio host answers 404 with its own why) */
const why = (r, fallback) => (r && typeof r.why === "string" && r.why) || fallback;

/** Start a link and follow it to its end, drawing into `slot`. onDone() after it's linked (to redraw the machine list). */
export async function linkMachine(/** @type {HTMLElement} */ slot, /** @type {string} */ url, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {(id: string | null) => void} */ onDone = () => {}) {
  const say = (/** @type {any} */ body, cls = "muted") => render(html`<p class=${cls} role="status" data-link-state>${body}</p>`, slot);
  say("…");
  const r = await ctx.api("/api/places/link/start", { method: "POST", body: { url }, signal });
  if (signal.aborted) return;
  if (!r || r.ok === false || typeof r.pairId !== "string") return say(why(r, KWORDS.lost), "warn");
  const m = String(r.machine || url);
  // The machine took the link from this network at once: no code to approve there.
  if (r.status === "approved") { say(KWORDS.approved(m), "ok"); onDone(typeof r.id === "string" ? r.id : null); return; }
  let code = String(r.code || ""), quiet = 0, slow = false;   // quiet: quietSince(...); slow: after a quiet minute, every SLOW_MS
  const began = Date.now();
  say(KWORDS.waiting(m, code));
  for (;;) {
    await new Promise((res) => setTimeout(res, slow ? SLOW_MS : POLL_MS));
    if (signal.aborted) return;
    const asked = Date.now();
    const s = await ctx.api(`/api/places/link/status/${encodeURIComponent(r.pairId)}`, { signal });
    if (signal.aborted) return;
    if (!s || s.ok === false) return say(why(s, KWORDS.lost), "warn");
    if (s.status === "pending") {
      if (s.code) code = s.code;
      quiet = quietSince(quiet, asked, s.unreachable === true);
      slow = !!quiet && Date.now() - quiet >= QUIET_MS;
      if (Date.now() - began >= ASK_MS) return say(KWORDS.expired(m), "warn");
      say(slow ? KWORDS.gaveUp(m) : s.unreachable ? KWORDS.stillWaiting(m) : KWORDS.waiting(m, code), slow ? "warn" : "muted"); continue;
    }
    if (s.status === "approved") { say(KWORDS.approved(m), "ok"); onDone(typeof r.id === "string" ? r.id : null); return; }
    return say(s.status === "denied" ? KWORDS.denied(m) : KWORDS.expired(m), "warn");
  }
}

/** The "link by address" form, on the home Studio. */
/** `primary`: orange only when this is the way this machine can complete (the grammar's one orange per view). */
export function linkForm(/** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {(id: string | null) => void} */ onDone = () => {}, primary = true) {
  const submit = (/** @type {SubmitEvent} */ e) => {
    e.preventDefault();
    const f = /** @type {HTMLFormElement} */ (e.currentTarget);
    const input = /** @type {HTMLInputElement | null} */ (f.querySelector("input[name=url]"));
    const out = /** @type {HTMLElement | null} */ (f.querySelector("[data-link-out]"));
    const v = input?.value.trim() ?? "";
    if (!v || !out) return;
    const btn = /** @type {HTMLButtonElement | null} */ (f.querySelector("button"));
    if (btn) btn.disabled = true;
    linkMachine(out, v, ctx, signal, onDone).finally(() => { if (btn) btn.disabled = false; });
  };
  return html`<form class="card" style="margin-top:12px;padding:12px" data-link-form @submit=${submit}><h3 class="t" style="font-size:1rem">${KWORDS.linkTitle}</h3>
    <p class="sub">${KWORDS.linkWhat}</p><p class="row" style="margin-top:8px"><label class="sr-only" for="link-url">${KWORDS.address}</label>
    <input id="link-url" name="url" type="text" inputmode="url" autocomplete="off" spellcheck="false" placeholder="mac-mini or http://100.x.y.z:7433" style="flex:1;min-width:0">
    <button class=${primary ? "btn pri sm" : "btn ghost sm"} type="submit">${KWORDS.linkGo}</button></p><div data-link-out></div></form>`;
}

/** The attempt this tab made, kept across a reload in this tab's own session store (never the address: it's the command's one-time
 *  credential), or null when there's none or it has expired. Keeping null forgets it. */
const keptAttempt = (/** @type {any} */ ctx) => {
  const k = ctx?.store?.get?.("dialAttempt", null);
  return k && typeof k.attempt === "string" && typeof k.command === "string" && typeof k.id === "string" && Date.parse(k.expiresAt) > Date.now() ? k : null;
};
const keepAttempt = (/** @type {any} */ ctx, /** @type {any} */ v) => { try { ctx?.store?.set?.("dialAttempt", v); } catch { /* no store: a reload starts over */ } };

/** Make a link attempt and follow it to its end: the command for the machine, then its code, then linked (onDone) or why not. */
export async function dialMachine(/** @type {HTMLElement} */ slot, /** @type {string} */ id, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {(id: string | null) => void} */ onDone = () => {}, /** @type {any} */ resume = null) {
  const say = (/** @type {any} */ body, cls = "muted") => render(html`<p class=${cls} role="status" data-dial-state>${body}</p>`, slot);
  say("…");
  // A reload kept the attempt in this tab's own store (keptAttempt): follow it again, never make another.
  const r = resume ?? await ctx.api("/api/places/link/attempt", { method: "POST", body: { id }, signal });
  if (signal.aborted) return;
  if (!r || r.ok === false || typeof r.attempt !== "string" || typeof r.command !== "string") return say(why(r, KWORDS.lost), "warn");
  const command = r.command;
  // Kept in this tab only (session storage), never in the address: the attempt is the command's one-time credential.
  if (!resume) keepAttempt(ctx, { attempt: r.attempt, command, id, expiresAt: Number.isFinite(Date.parse(r.expiresAt)) ? r.expiresAt : new Date(Date.now() + ASK_MS).toISOString() });
  const done = () => keepAttempt(ctx, null);
  const copy = async (/** @type {Event} */ e) => {
    const b = /** @type {HTMLButtonElement} */ (e.currentTarget);
    try { await navigator.clipboard.writeText(command); b.textContent = KWORDS.copied; } catch { /* the command is on screen to select */ }
  };
  const draw = (/** @type {string} */ line, cls = "muted", showCommand = true) => render(html`${showCommand ? html`<p class="sub" style="margin-top:8px">${KWORDS.dialRun(id)}</p>
    <p class="row" style="margin-top:4px"><code class="mono" data-dial-command style="flex:1;min-width:0;overflow-wrap:anywhere;user-select:all">${command}</code>
    <button class="btn ghost sm" type="button" data-dial-copy @click=${copy}>${KWORDS.copy}</button></p>
    <p class="sub" data-dial-token>${KWORDS.dialToken(id)}</p>` : nothing}
    <p class=${cls} role="status" data-dial-state style="margin-top:8px">${line}</p>`, slot);
  draw(KWORDS.dialWaiting(id));
  const began = Date.now();
  for (;;) {
    await new Promise((res) => setTimeout(res, POLL_MS));
    if (signal.aborted) return;
    const s = await ctx.api(`/api/places/link/attempt/${encodeURIComponent(r.attempt)}`, { signal });
    if (signal.aborted) return;
    if (!s || s.ok === false) { done(); return draw(why(s, KWORDS.lost), "warn", false); }
    if (s.status === "approved") { done(); draw(KWORDS.dialLinked(id), "ok", false); onDone(id); return; }
    if (s.status === "denied") { done(); return draw(KWORDS.dialDenied(id), "warn", false); }
    if (s.status === "expired" || Date.now() - began >= ASK_MS) { done(); return draw(KWORDS.dialExpired(id), "warn", false); }
    if (s.status === "failed") { done(); return draw(s.why ? `${KWORDS.dialFailed(id)} ${s.why}` : KWORDS.dialFailed(id), "warn", false); }
    draw(s.status === "pending" && s.code ? KWORDS.dialCode(id, s.code) : KWORDS.dialWaiting(id));
  }
}

/** The "machine that can't be reached" form, on the home Studio: a name, then the one command to run there. */
export function dialForm(/** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {(id: string | null) => void} */ onDone = () => {}, primary = true) {
  const submit = (/** @type {SubmitEvent} */ e) => {
    e.preventDefault();
    const f = /** @type {HTMLFormElement} */ (e.currentTarget);
    const input = /** @type {HTMLInputElement | null} */ (f.querySelector("input[name=id]"));
    const out = /** @type {HTMLElement | null} */ (f.querySelector("[data-dial-out]"));
    const v = input?.value.trim() ?? "";
    if (!v || !out) return;
    const btn = /** @type {HTMLButtonElement | null} */ (f.querySelector("button[type=submit]"));
    if (btn) btn.disabled = true;
    dialMachine(out, v, ctx, signal, onDone).finally(() => { if (btn) btn.disabled = false; });
  };
  // An attempt this tab made before a reload, still open: followed again here once the form is drawn.
  const kept = keptAttempt(ctx);
  if (kept) setTimeout(() => {
    const out = /** @type {HTMLElement | null} */ (globalThis.document?.querySelector?.("[data-dial-form] [data-dial-out]") ?? null);
    if (!signal.aborted && out && !out.childElementCount) dialMachine(out, kept.id, ctx, signal, onDone, kept);
  }, 0);
  return html`<form class="card" style="margin-top:12px;padding:12px" data-dial-form @submit=${submit}><h3 class="t" style="font-size:1rem">${KWORDS.dialTitle}</h3>
    <p class="sub">${KWORDS.dialWhat}</p><p class="row" style="margin-top:8px"><label class="sr-only" for="dial-id">${KWORDS.dialName}</label>
    <input id="dial-id" name="id" type="text" autocomplete="off" spellcheck="false" maxlength="64" placeholder="Office Mac" style="flex:1;min-width:0">
    <button class=${primary ? "btn pri sm" : "btn ghost sm"} type="submit">${KWORDS.dialGo}</button></p><div data-dial-out></div></form>`;
}

/** The confirm on the machine being linked: each open request Core holds, with its words and this machine's true limits. */
export async function incomingLinks(/** @type {HTMLElement} */ el, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal) {
  const [r, ts] = await Promise.all([ctx.api("/api/places/link/requests", { signal }), ctx.api("/api/signin/tailscale", { signal }).catch(() => null)]);
  if (signal.aborted || !r || r.ok === false) { render(nothing, el); return; }
  const open = (r.requests ?? []).filter((/** @type {any} */ x) => x.status === "pending");
  const here = { ...(r.here ?? {}), onTailnet: !!ts && ts.ok !== false && ts.state === "connected" };
  // A Linux computer whose OpenRig has the setting: its switch shows whether or not a request is open (a Mac or PC has its mark on the card).
  // A Studio that makes no changes (here.writes false) offers no switch it can't flip.
  const setting = here.desktop !== true && here.network === true && here.writes !== false ? acceptLine(here, ctx, signal, () => incomingLinks(el, ctx, signal)) : nothing;
  if (!open.length) { render(setting, el); return; }
  const me = here.name || "this machine";
  render(html`${setting}${open.map((/** @type {any} */ q) => confirmCard(q, here, me, ctx, signal, () => incomingLinks(el, ctx, signal)))}`, el);
}

/** A Linux computer's own switch: whether a link from its network is accepted without asking the person. */
export function acceptLine(/** @type {any} */ here, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, redraw = () => {}) {
  const set = (/** @type {boolean} */ on) => async (/** @type {Event} */ e) => {
    e.preventDefault();
    const out = /** @type {HTMLElement | null} */ ((/** @type {HTMLElement} */ (e.currentTarget)).closest?.("[data-accept-links]")?.querySelector?.("[data-accept-out]") ?? null);
    const a = await ctx.api("/api/places/link/server", { method: "POST", body: { server: on }, signal });
    if (signal.aborted) return;
    if (a && a.ok !== false) redraw(); else if (out) render(html` <span class="warn" role="status">${why(a, KWORDS.lost)}</span>`, out);   // never a dead click
  };
  return here?.server === true ? html`<p class="sub" data-accept-links="on">${KWORDS.acceptOn} <a href="#" @click=${set(false)}>${KWORDS.askFirst}</a><span data-accept-out></span></p>`
    : html`<p class="sub" data-accept-links="off">${KWORDS.acceptOff} <a href="#" @click=${set(true)}>${KWORDS.stopAsking}</a><span data-accept-out></span></p>`;
}

function confirmCard(/** @type {any} */ q, /** @type {any} */ here, /** @type {string} */ me, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, redraw = () => {}) {
  const primary = q.requester || "A Studio";
  const personal = here.personal === true;
  const ref = q.request || q.code;
  const buttons = (/** @type {HTMLElement} */ card, /** @type {boolean} */ off) => card.querySelectorAll("button").forEach((b) => { /** @type {HTMLButtonElement} */ (b).disabled = off; });
  const decide = (/** @type {"approve" | "deny"} */ decision) => async (/** @type {Event} */ e) => {
    const card = /** @type {HTMLElement} */ (/** @type {HTMLElement} */ (e.currentTarget).closest("[data-link-request]"));
    const tick = /** @type {HTMLInputElement | null} */ (card.querySelector("input[data-understand]"));
    const out = /** @type {HTMLElement} */ (card.querySelector("[data-link-out]"));
    buttons(card, true);
    const a = await ctx.api("/api/places/link/decide", { method: "POST", body: { request: ref, decision, ...(tick ? { understood: tick.checked } : {}) }, signal });
    if (signal.aborted) return;
    // A request that's gone (answered elsewhere, expired, or OpenRig restarted: decide's 409; the shell's api keeps the status, not the
    // server's reason) keeps its buttons off: there's nothing left to answer.
    if (!a || a.ok === false) { render(html`<p class="warn" role="status">${why(a, KWORDS.lost)}</p>`, out); if (a?.status !== 409) { buttons(card, false); syncTick(card); } return; }
    render(html`<p class=${decision === "approve" ? "ok" : "muted"} role="status">${decision === "approve" ? KWORDS.linked(primary) : KWORDS.declined}</p>`, out);
  };
  // A mark that didn't take says why in the card, never a dead click.
  const markSaid = (/** @type {Event} */ e, /** @type {any} */ a) => { const out = /** @type {HTMLElement | null} */ ((/** @type {HTMLElement} */ (e.currentTarget)).closest?.("[data-link-request]")?.querySelector?.("[data-link-out]") ?? null);
    if (out) render(html`<p class="warn" role="status">${why(a, KWORDS.lost)}</p>`, out); };
  const markServer = async (/** @type {Event} */ e) => {
    e.preventDefault();
    const a = await ctx.api("/api/places/link/server", { method: "POST", body: { server: true }, signal });
    if (signal.aborted) return;
    if (a && a.ok !== false) redraw(); else markSaid(e, a);
  };
  const syncTick = (/** @type {HTMLElement} */ card) => {
    const tick = /** @type {HTMLInputElement | null} */ (card.querySelector("input[data-understand]"));
    const go = /** @type {HTMLButtonElement | null} */ (card.querySelector("button[data-approve]"));
    if (go && tick) { go.disabled = !tick.checked; go.style.cssText = go.disabled ? OFF : ""; }
  };
  const onTick = (/** @type {Event} */ e) => syncTick(/** @type {HTMLElement} */ (/** @type {HTMLElement} */ (e.currentTarget).closest("[data-link-request]")));
  const w = confirmLines(here, primary);
  const unmarkServer = async (/** @type {Event} */ e) => {
    e.preventDefault();
    const a = await ctx.api("/api/places/link/server", { method: "POST", body: { server: false }, signal });
    if (signal.aborted) return;
    if (a && a.ok !== false) redraw(); else markSaid(e, a);
  };
  return html`<section class="v2-panel" data-link-request=${q.code} style="margin-bottom:16px"><p class="v2-kicker">${KWORDS.incoming}</p>
    <p data-code-first><b>${KWORDS.codeFirst(q.code)}</b></p>
    <h2 class="v2-panelh">${KWORDS.title(me, primary)}</h2>
    <p>${w.intro}</p><ul>${w.bullets.map((l) => html`<li>${l}</li>`)}</ul>${w.lines.map((l) => html`<p>${l}${l === KWORDS.tailnet ? html` <a href=${LOCKDOWN_GUIDE} target="_blank" rel="noopener" data-lockdown>${KWORDS.guide}</a>` : nothing}</p>`)}
    ${here.desktop === true && here.server === true && here.writes !== false ? html`<p class="sub" data-marked-server>${KWORDS.markedServer} <a href="#" @click=${unmarkServer}>${KWORDS.undoServer}</a></p>` : nothing}
    ${w.personal ? html`<div class="or-notice warn" data-personal style="margin:12px 0"><p><b>${KWORDS.personal}</b> ${KWORDS.personalBlock(primary)} <a href=${LOCKDOWN_GUIDE} target="_blank" rel="noopener" data-lockdown>${KWORDS.rules}</a> ${KWORDS.personalRules}</p>
      <label style="display:flex;gap:8px;align-items:flex-start;margin-top:8px"><input type="checkbox" data-understand style="margin-top:4px;flex:none" @change=${onTick}><span>${w.tick}</span></label>
      ${here.writes !== false ? html`<p class="sub"><a href="#" data-mark-server @click=${markServer}>${KWORDS.isServer}</a></p>` : nothing}</div>` : nothing}

    <p class="row"><button class="btn ghost sm" type="button" data-deny @click=${decide("deny")}>${KWORDS.notNow}</button>
      <button class="btn pri sm" type="button" data-approve ?disabled=${personal} style=${personal ? OFF : ""} @click=${decide("approve")}>${KWORDS.link}</button></p>
    <div data-link-out></div></section>`;
}

/** Forget's drawing: the button, or the confirm in place ("Keep it" first, the red verb last), and what was said. */
export function forgetTpl(/** @type {{ name: string, ask: boolean, dial?: boolean, busy?: boolean, said?: string, cls?: string, onAsk?: () => void, onKeep?: () => void, onGo?: () => void }} */ o) {
  const said = o.said ? html`<p class=${o.cls || "muted"} role="status" data-forget-said>${o.said}</p>` : nothing;
  if (!o.ask) return html`${said}<p><button class="or-btn small danger" type="button" data-forget @click=${o.onAsk}>${KWORDS.forget}</button></p>`;
  return html`<div class="or-notice confirm v2a-confirm" role="alertdialog" aria-labelledby="fgq" data-forget-confirm><b id="fgq">${KWORDS.forgetTitle(o.name)}</b>${o.dial ? html`<p data-forget-dial>${KWORDS.forgetDial(o.name)}</p>` : html`<p>${KWORDS.forgetLine(o.name)} <a class="or-link" href=${LOCKDOWN_GUIDE} target="_blank" rel="noopener">${KWORDS.forgetRules}</a>.</p>`}<div class="v2a-row"><button class="or-btn small" type="button" data-forget-keep ?disabled=${!!o.busy} @click=${o.onKeep}>${KWORDS.keep}</button><button class="or-btn small danger" type="button" data-forget-go ?disabled=${!!o.busy} aria-busy=${o.busy ? "true" : "false"} @click=${o.onGo}>${KWORDS.forgetGo(o.name)}</button></div>${said}</div>`;
}

/** Forget, on a linked machine's own location (the home Studio, for anyone admitted): one button, then the confirm in place. Wired once per slot;
 *  the location redraws around it without touching it. onDone() after the machine is gone (the caller re-reads the machine list). */
export async function forgetSlot(/** @type {HTMLElement | null} */ slot, /** @type {string} */ id, /** @type {string} */ name, /** @type {any} */ ctx, /** @type {AbortSignal} */ signal, /** @type {() => void} */ onDone = () => {}, dial = false) {
  if (!slot || slot.dataset?.wired === id) return;
  if (slot.dataset) slot.dataset.wired = id;
  if (signal.aborted) return;
  const st = { ask: false, busy: false, said: "", cls: "muted" }, root = mount(slot);
  const draw = () => { if (!signal.aborted) render(forgetTpl({ name, dial, ...st, onAsk: () => { st.ask = true; st.said = ""; draw(); }, onKeep: () => { st.ask = false; draw(); }, onGo: () => { go(); } }), root); };
  async function go() {
    st.busy = true; st.said = ""; draw();
    const r = await ctx.api("/api/places/link/forget", { method: "POST", body: { id }, signal }).catch(() => null);
    st.busy = false; if (signal.aborted) return;
    if (r?.ok === true) { st.ask = false; st.said = r.keyRemoved === false && r.why ? r.why : KWORDS.forgot(name); st.cls = r.keyRemoved === false ? "warn" : "ok"; draw(); onDone(); return; }
    st.said = why(r, KWORDS.lost); st.cls = "warn"; draw();
  }
  draw();
  return { go, st };   // tests drive it here (the Node suite has no DOM to click)
}
