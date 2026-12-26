// An agent's page on a phone, inside the real <openrig-shell> frame: the way back to the Agents list and the switch to another agent, at the
// top of the header, on this machine's agent, a paired machine's agent and a network agent, on Conversation and on Terminal (the tab that
// a short page used to strip of its breadcrumb). open() draws one variant for a screenshot; run() is the gate's check list.
import "/web/kit/openrig-shell.mjs";
import place from "/web/places/agents/index.mjs";
import { forgetMachines } from "/web/places/agents/machines.mjs";
import { _forgetLast } from "/web/places/agents/views.mjs";

const agent = (name, pod, extra = {}) => ({ id: `${name}@team`, name, rig: "team", pod, app: "claude-code", state: "running", capabilities: { conversation: true, terminal: true, work: true }, ...extra });
const ROSTER = [agent("builder", "dev"), agent("reviewer", "dev", { app: "codex" }), agent("lead", "lead")];
const PEER = { id: "peer", name: "Peer", terminal: true };
const PAIRED = [{ id: "m:peer:worker@team", seat: "worker@team", name: "worker", rig: "team", pod: "ops", app: "claude-code", state: "running" },
  { id: "m:peer:helper@team", seat: "helper@team", name: "helper", rig: "team", pod: "ops", app: "codex", state: "running" }];
const NET = [{ id: "planner", name: "Planner", app: "claude", owner: { label: "You", role: "yours" } }, { id: "reader", name: "Reader", app: "claude", owner: { label: "You", role: "yours" } }];
const CONV = [{ from: "me", by: "you", text: "Can you check the build?", at: "2026-12-19T09:00:00Z" },
  { from: "agent", text: "The build passes. Two tests were slow; I noted them in the work item.", at: "2026-12-19T09:01:00Z" }];

const store = new Map();
export const ctx = {
  workspace: "harness", lead: "lead@team", went: /** @type {string[]} */ ([]),
  has: (/** @type {string} */ k) => k === "terminalWs" || k === "network",
  href: (/** @type {any} */ t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}${t.tab && t.tab !== "conv" ? `?tab=${t.tab}` : ""}` : "/"),
  go: (/** @type {string} */ to) => { ctx.went.push(to); }, refreshSidebar: async () => {}, live: () => {},
  store: { get: (/** @type {string} */ k, /** @type {any} */ d) => (store.has(k) ? store.get(k) : d), set: (/** @type {string} */ k, /** @type {any} */ v) => store.set(k, v) },
  api: async (/** @type {string} */ path) => {
    if (path === "/api/studio/agents") return { ok: true, canSend: true, agents: structuredClone(ROSTER) };
    if (path === "/api/places/machines/") return { machines: [PEER] };
    if (path === "/api/places/machines/peer/agents") return { machine: PEER, agents: structuredClone(PAIRED) };
    if (path === "/api/studio/network") return { agents: structuredClone(NET), network: { id: "net1", name: "Example team" } };
    if (path.endsWith("/requests")) return { requests: [] };
    if (path.endsWith("/terminal")) return { watch: true, type: true, ws: "/fake-terminal-ws", text: "", geometry: { cols: 60, rows: 30 } };
    if (path.endsWith("/terminal-size")) return { geometry: { cols: 60, rows: 30 } };
    if (path.includes("/conversation") || path.includes("machinetalk")) return { ok: true, canSend: true, messages: structuredClone(CONV) };
    return { ok: true, items: [] };
  },
};
class FakeSocket {
  constructor() { this.readyState = 0; setTimeout(() => { this.readyState = 1; this.onopen?.(); this.onmessage?.({ data: "$ npm test\r\n\x1b[32m✓ 14 passed\x1b[0m\r\n$ " }); }, 0); }
  send() {}
  close() { this.readyState = 3; }
}
globalThis.WebSocket = /** @type {any} */ (FakeSocket);

const ROUTES = { local: "builder@team", paired: "m:peer:worker@team", net: "net:planner" };
const main = () => /** @type {HTMLElement} */ (document.getElementById("main"));
const sleep = (/** @type {number} */ ms) => new Promise((r) => setTimeout(r, ms));
async function until(/** @type {() => any} */ fn, ms = 3000) { const t0 = performance.now(); while (performance.now() - t0 < ms) { if (fn()) return true; await sleep(30); } return false; }
let ctrl = /** @type {AbortController | null} */ (null);
/** Draws one variant ("local" | "paired" | "net") on one tab, as the shell does: the main view, then the sidebar on the same ctx. */
async function open({ v = "local", tab = "conv" } = {}) {
  ctrl?.abort(); main().replaceChildren(); ctx.went = [];
  ctrl = new AbortController();
  const route = place.parse([ROUTES[/** @type {keyof typeof ROUTES} */ (v)]], { tab });
  const drawn = place.main(main(), route, ctx, ctrl.signal);
  place.sidebar(/** @type {HTMLElement} */ (document.querySelector(".vside")), route, ctx, ctrl.signal);
  await drawn;
  await until(() => main().querySelector(".v2a-title, .ahead2"));
  await sleep(300);
}
const shown = (/** @type {Element | null} */ el) => !!el && el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";

window.harness = { open, ctx, main };
window.harness.run = async () => {
  const out = /** @type {{ name: string, ok: boolean, detail?: string }[]} */ ([]);
  const check = (/** @type {string} */ name, /** @type {any} */ ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
  // A phone: the frame at 390 px (the shell turns narrow under its breakpoint) and a Safari-sized window.
  const studio = /** @type {HTMLElement} */ (document.getElementById("studio"));
  studio.style.width = "390px"; studio.style.height = "664px";
  await until(() => document.querySelector("openrig-shell")?.hasAttribute("narrow"));
  check("the frame is the phone's (openrig-shell narrow)", document.querySelector("openrig-shell")?.hasAttribute("narrow"));
  const want = { local: "/agents?in=loc%3Ahere", paired: "/agents?in=loc%3Am%3Apeer", net: "/agents?in=loc%3Achat" };
  const options = { local: ["builder", "reviewer", "lead"], paired: ["worker", "helper"], net: ["Planner", "Reader"] };
  const current = { local: "builder@team", paired: "m:peer:worker@team", net: "net:planner" };
  for (const v of /** @type {const} */ (["local", "paired", "net"])) for (const tab of ["conv", "term"]) {
    if (v === "net" && tab === "term") continue;   // a network agent has no Terminal
    forgetMachines(); _forgetLast();
    await open({ v, tab });
    const nav = main().querySelector("[data-phone-nav]"), up = /** @type {HTMLAnchorElement | null} */ (main().querySelector("a[data-phone-up]"));
    const sel = /** @type {HTMLSelectElement | null} */ (main().querySelector("select[data-phone-switch]"));
    const at = `${v}/${tab}`;
    check(`${at}: the way back to Agents is shown at the top of the header`, shown(up) && nav?.closest(".v2a-head, .ahead2") && up?.textContent?.includes("Agents"), nav?.outerHTML ?? main().innerHTML.slice(0, 200));
    const box = up?.getBoundingClientRect();
    check(`${at}: its tap target is at least 44 px tall`, box && box.height >= 44 && box.width >= 44, box ? `${box.width}x${box.height}` : "none");
    check(`${at}: it goes to the list the agent sits in`, up?.getAttribute("href") === want[v], up?.getAttribute("href"));
    check(`${at}: no second "Agents" crumb on the phone`, ![...main().querySelectorAll(".v2a-crumbs li")].some((li) => shown(li) && li.textContent?.trim() === "Agents"));
    await until(() => (sel?.options.length ?? 0) >= options[v].length);
    check(`${at}: the switcher is a labelled native select`, shown(sel?.closest("label") ?? null) && sel?.getAttribute("aria-label") === "Switch agent", sel?.outerHTML);
    const texts = [...(sel?.options ?? [])].map((o) => o.textContent?.trim());
    check(`${at}: it lists the agents of that same list`, options[v].every((n) => texts.includes(n)) && texts.length === options[v].length, texts.join(", "));
    check(`${at}: the agent open now is the one selected`, sel?.value === current[v], sel?.value);
    const box2 = sel?.getBoundingClientRect();
    check(`${at}: the switcher's tap target is at least 44 px tall`, box2 && box2.height >= 44, box2 ? `${box2.width}x${box2.height}` : "none");
    // A short page (data-short, set as the page measures itself) keeps the row: it was the breadcrumb that went with it.
    const view = main().querySelector(".agentview");
    view?.setAttribute("data-short", "");
    check(`${at}: a short page keeps the way back`, shown(main().querySelector("a[data-phone-up]")));
    view?.removeAttribute("data-short");
    // Choosing another agent navigates through Studio's router (ctx.go), on the same tab.
    if (sel) {
      const other = [...sel.options].find((o) => o.value !== current[v]);
      if (other) { sel.value = other.value; sel.dispatchEvent(new Event("change", { bubbles: true })); }
      const to = ctx.href({ agent: other?.value, tab });
      check(`${at}: choosing another agent goes there through the router`, ctx.went.at(-1) === to, `${ctx.went.at(-1)} (want ${to})`);
    }
  }
  // The computer keeps its layout: the row is the phone's only.
  studio.style.width = "1200px"; studio.style.height = "800px";
  await until(() => !document.querySelector("openrig-shell")?.hasAttribute("narrow"));
  forgetMachines(); _forgetLast();
  await open({ v: "local", tab: "conv" });
  check("desktop: no phone row", !shown(main().querySelector("[data-phone-nav]")));
  check("desktop: the breadcrumb starts at the location, no separator before it", (() => { const li = [...main().querySelectorAll(".v2a-crumbs li")].find(shown); return !!li && getComputedStyle(li, "::before").content === "none"; })());
  ctrl?.abort();
  studio.style.width = ""; studio.style.height = "";
  return out;
};
