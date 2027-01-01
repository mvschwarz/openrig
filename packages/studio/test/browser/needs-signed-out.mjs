// Needs you behind a door, when the door refuses a send because the person has been signed out (shell/session.mjs).
//   1. Decide refused: "You've been signed out, so your answer wasn't sent." with "It's still here. Sign in, then press Decide again." and
//      Sign in; the choice stays; Decide becomes "Sign in to send".
//   2. Send (a reply) refused: "…so your reply wasn't sent." with "…press Send again."; the words stay in the box.
//   3. A good answer afterwards (signed in again): the lines go, the words stay, and Decide and Send are back.
import needs from "/web/places/needs/index.mjs";
import { api } from "/web/shell/api.mjs";
import { isSignedOut } from "/web/shell/session.mjs";

const fx = await (await fetch("./needs-fixtures.json")).json();
const clone = (x) => JSON.parse(JSON.stringify(x));
const data = clone(fx.seatListed);
data.canAnswer = true;
for (const it of data.items) {
  it.revision = it.revision ?? "rev-1";
  // Two questions, so the card answers with Decide (one question with options answers on its press).
  it.ask = { ...(it.ask ?? {}), intent: "decision", questions: [{ id: "q1", question: "Which colour?", options: [{ id: "g", label: "Green" }, { id: "b", label: "Blue" }] },
    { id: "q2", question: "Which size?", options: [{ id: "s", label: "Small" }, { id: "l", label: "Large" }] }] };
}
const ID = data.items[0].id;
let refusing = true, sends = 0;
const realFetch = window.fetch.bind(window);
const reply = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
window.fetch = async (url, init = {}) => {
  const p = String(url);
  if (!p.startsWith("/api/")) return realFetch(url, init);
  if (p.startsWith("/api/places/needs/items")) return reply(200, clone(data));
  if (p.startsWith("/api/places/needs/answer") || p.startsWith("/api/places/needs/reply")) {
    sends++;
    if (refusing) return reply(403, { ok: false, why: "This machine isn't open to you.", reason: "door_refused" }, { "x-openrig-refused": "door" });
  }
  return reply(200, { ok: true, items: [] });
};
const store = new Map();
const ctx = {
  workspace: "harness", lead: null,
  href: (r) => `#${encodeURIComponent(JSON.stringify(r))}`, go: () => { setTimeout(() => open(), 0); }, badge: () => {}, refreshSidebar: async () => {},
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api, has: () => false,
};
let ctrl = null;
const host = () => document.getElementById("host");
const open = async () => { ctrl?.abort(); ctrl = new AbortController(); await needs.main(host(), { layer: "current", stream: "all", open: ID }, ctx, ctrl.signal); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, n = 40) => { for (let i = 0; i < n && !f(); i++) await wait(50); return f(); };
const type = (ta, text) => { ta.focus(); ta.value = text; ta.dispatchEvent(new Event("input", { bubbles: true })); };
const text = () => host().textContent.replace(/\s+/g, " ");

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  await open();
  check("signed in at first: Decide is there", !!host().querySelector(`[data-decide="${ID}"]`) && !isSignedOut(), text().slice(0, 160));
  host().querySelector(`[data-opt="${ID}"][data-o="g"]`)?.click(); await wait(100);
  host().querySelector(`[data-decide="${ID}"]`)?.click();
  await until(() => !!host().querySelector("[data-signed-out-note]"));
  const note = host().querySelector("[data-signed-out-note]")?.textContent?.replace(/\s+/g, " ").trim() ?? "";
  check("Decide refused by the door: the card says so, in the approved words", note === "You've been signed out, so your answer wasn't sent. It's still here. Sign in, then press Decide again. Sign in", note);
  check("the page is signed out", isSignedOut(), String(isSignedOut()));
  check("Decide asks to sign in instead", !host().querySelector(`[data-decide="${ID}"]`) && [...host().querySelectorAll("[data-signin]")].some((b) => b.textContent === "Sign in to send"), text().slice(0, 300));
  check("the choice stays", host().querySelector(`[data-opt="${ID}"][data-o="g"]`)?.getAttribute("aria-pressed") === "true", host().querySelector(`[data-opt="${ID}"][data-o="g"]`)?.outerHTML.slice(0, 160) ?? "no option");
  check("one send, and no retry", sends === 1, String(sends));

  // A reply, refused the same way: its words stay in the box. Signed back in first so Send is offered, then signed out by the refusal.
  refusing = false; await api("/api/x"); await until(() => !isSignedOut() && !!host().querySelector(`[data-decide="${ID}"]`));
  refusing = true;
  const box = host().querySelector(`textarea[data-reply="${ID}"]`);
  check("the card has a reply box", !!box, text().slice(0, 200));
  if (box) {
    type(box, "Use A4, please");
    host().querySelector(`[data-send="${ID}"]`)?.click();
    await until(() => /so your reply wasn't sent/.test(text()));
    check("Send refused by the door: the reply says so", /You've been signed out, so your reply wasn't sent\. It's still here\. Sign in, then press Send again\./.test(text()), text().slice(0, 400));
    check("the reply's words stay in its box", host().querySelector(`textarea[data-reply="${ID}"]`)?.value === "Use A4, please", host().querySelector(`textarea[data-reply="${ID}"]`)?.value ?? "no box");
  }

  // Signed in again (any good answer): the lines go, the words stay, Decide and Send are back.
  refusing = false; await api("/api/x");
  await until(() => !host().querySelector("[data-signed-out-note]"));
  check("a good answer clears it: no signed-out line, Decide is back", !isSignedOut() && !host().querySelector("[data-signed-out-note]") && !!host().querySelector(`[data-decide="${ID}"]`), text().slice(0, 300));
  check("and Send is back, with the words still in the box", !!host().querySelector(`[data-send="${ID}"]`) && host().querySelector(`textarea[data-reply="${ID}"]`)?.value === "Use A4, please", host().querySelector(`textarea[data-reply="${ID}"]`)?.value ?? "no box");
  ctrl?.abort();
  return out;
};
window.harnessReady = true;
