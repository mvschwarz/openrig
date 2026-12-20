// A live peer page follows its roster through an outage and back without replacing a kept draft.
import { networkAgent } from "/web/places/agents/index.mjs";
const wait = ms => new Promise(r => setTimeout(r, ms));
export async function run() {
  const out = [], check = (name, ok) => out.push({ name, ok: !!ok });
  const root = document.createElement("div"); document.body.append(root);
  const ac = new AbortController(), store = new Map();
  const realNow = Date.now, realTimer = globalThis.setTimeout;
  let offset = 0, down = false, rosterReads = 0;
  Date.now = () => realNow() + offset;
  globalThis.setTimeout = (fn, ms, ...args) => realTimer(fn, ms === 2000 ? 15 : ms, ...args);
  const stale = () => down ? { stale: true, why: "The network isn't reachable right now.", asOf: "2026-12-06T07:30:00Z" } : {};
  const a = { id: "peer1", name: "Sam", app: "openrig", lastCallAt: new Date(realNow()).toISOString() };
  const ctx = { workspace: "Fixture", lead: "lead@team",
    href: () => "/fixture", store: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) },
    api: async p => p.endsWith("/requests") ? { requests: [{ id: "q1", state: "done", text: "Original request", answer: "Original answer", direction: "sent" }], ...stale() }
      : (rosterReads++, { agents: [a], network: { id: "net1", name: "Team" }, ...stale() }) };
  try {
    await networkAgent(root, "peer1", { tab: "conv" }, ctx, ac.signal);
    const box = root.querySelector("textarea"); box.value = "Keep my unsent words"; box.dispatchEvent(new Event("input")); box.focus();
    check("healthy peer has no outage line", !root.querySelector("[data-stale]") || root.querySelector("[data-stale]").hidden);
    down = true; offset += 20000;
    for (let i = 0; i < 60 && !(root.querySelector("[data-stale]") && !root.querySelector("[data-stale]").hidden); i++) await wait(20);
    check("the already open peer page shows the outage at its header", !!root.querySelector("[data-stale]") && !root.querySelector("[data-stale]").hidden);
    check("existing exchanges remain visible during the outage", root.textContent.includes("Original answer"));
    down = false; offset += 20000;
    for (let i = 0; i < 60 && root.textContent.includes("Can't reach the network right now."); i++) await wait(20);
    check("a fresh roster removes the stale header without a reload", !root.textContent.includes("Can't reach the network right now."));
    check("same focused composer and draft survive both transitions", root.querySelector("textarea") === box && box.value === "Keep my unsent words" && document.activeElement === box);
    check("the existing polling read drives recovery", rosterReads > 1);
  } finally { ac.abort(); Date.now = realNow; globalThis.setTimeout = realTimer; root.remove(); }
  return out;
}
