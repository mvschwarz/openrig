// The network's own Settings, drawn by the real Settings place and a network agent's About, against a fake ctx that answers as the host
// does (server/places/lib/network-settings.mjs). Each form's save sends its PUT, and the page draws the network's values read again.
import place from "/web/places/settings/index.mjs";
import { networkAgent } from "/web/places/agents/index.mjs";

const STEPS = ["now", "10m", "1h", "6h", "requests"];
const read = () => ({ available: true, canChange: true, network: { id: "team-net", name: "The team" }, settingsHref: "https://account.example/account?n=team-net&view=settings", steps: STEPS,
  words: { title: "How fast agents pick up work", line: "A request always wakes them at once.",
    step: { now: "Right away", "10m": "About every 10 minutes", "1h": "About hourly", "6h": "A few times a day", requests: "Requests only" },
    stepInLine: { now: "right away", "10m": "about every 10 minutes", "1h": "about hourly", "6h": "a few times a day", requests: "requests only" },
    requestsHint: "Messages wait for its next run.", change: "Change for this agent", inherited: "<type> setting: <step>", own: "Just this agent: <step>", useType: "Use the <type> setting" },
  rows: [{ typeId: "chatgpt-dot", type: "ChatGPT dots", step: state.speed, from: "type", default: "1h" }],
  agents: [{ id: "agent-ada", typeId: "chatgpt-dot", type: "ChatGPT dots", step: state.own ?? state.speed, from: state.own ? "agent" : "type", default: "1h" }],
  settings: { about: { name: state.name, description: "" }, edition: { time: state.time, tz: "Europe/Berlin" }, arrives: { at: "", tz: "Europe/Berlin" }, advisor: null,
    words: { title: "Settings", lede: "How the agents on this network work.",
      about: { heading: "Name and what it's for", nameLabel: "Network name", nameHint: "People you invite see this name.", label: "What does this team run? (optional)", placeholder: "A pottery studio", hint: "Agents read this." },
      advisor: { heading: "Default Advisor", line: "The Advisor that writes this network's Press.", current: "Default Advisor: <name>", change: "Change" },
      frontPage: { heading: "Morning front page", line: "When the front page is due.", timeLabel: "Time", zoneLabel: "Time zone", due: "Posts are due by <post> and journals by <journal>.",
        running: "Lately it arrives about <time>.", notYet: "No front page written yet.", noneChosen: "Not set yet." },
      save: "Save", saving: "Saving…", saved: "Saved.", failed: "That didn't save. Refresh and try again." } } });
const state = { speed: "10m", name: "The team", time: "07:00", own: null, puts: [], clash: false };
const api = async (p, init = {}) => {
  if (p === "/api/studio/network/settings" && init.method === "PUT") {
    state.puts.push(init.body);
    const b = init.body;
    if (state.clash) { state.name = "Their name"; state.clash = false; return { ok: false, reason: "again", message: "Someone else changed this at the same moment. Read it again, then save." }; }
    if (b.speeds) state.speed = b.speeds["chatgpt-dot"];
    if (b.about) state.name = b.about.name;
    if (b.edition) state.time = b.edition.time;
    if ("agent" in b) state.own = b.step;
    return { ok: true, reason: null };
  }
  if (p === "/api/studio/network/settings") return read();
  if (p === "/api/places/settings/") return { ok: true, groups: [], canChange: true };
  if (p.startsWith("/api/studio/network/agent-ada/")) return { requests: [] };
  if (p.startsWith("/api/studio/network")) return { agents: [{ id: "agent-ada", name: "Ada", app: "chatgpt" }], network: { id: "team-net", name: "The team" } };
  return { ok: false };
};
const ctx = { workspace: "harbor-box", lead: "team-lead@team", href: () => "/fixture", store: { get: (_k, d) => d, set: () => {} }, api };
const tick = (ms = 60) => new Promise((r) => setTimeout(r, ms));
const submit = (root, section) => { root.querySelector(`[data-network-section="${section}"] form`).requestSubmit(); };

async function settingsPage() {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
  const out = [];
  try {
    await place.main(root, {}, ctx, ac.signal); await tick();
    const order = [...root.querySelectorAll("[data-network-section]")].map((s) => s.getAttribute("data-network-section")).join(",");
    out.push({ name: "four sections in order", ok: order === "pickup,about,advisor,front-page", detail: order });
    root.querySelector('select[name="step:chatgpt-dot"]').value = "6h"; submit(root, "pickup"); await tick();
    out.push({ name: "pickup save sends speeds", ok: JSON.stringify(state.puts.at(-1)) === JSON.stringify({ speeds: { "chatgpt-dot": "6h" } }), detail: JSON.stringify(state.puts) });
    out.push({ name: "pickup shows the network's value and Saved.", ok: root.querySelector('select[name="step:chatgpt-dot"]').value === "6h" && root.textContent.includes("Saved."), detail: root.querySelector('select[name="step:chatgpt-dot"]').value });
    root.querySelector("#net-settings-name").value = "Harbor"; submit(root, "about"); await tick();
    out.push({ name: "about save sends the name", ok: JSON.stringify(state.puts.at(-1)) === JSON.stringify({ about: { name: "Harbor", description: "" } }), detail: JSON.stringify(state.puts.at(-1)) });
    const time = root.querySelector("#net-settings-time"); time.value = "09:00"; time.dispatchEvent(new Event("input", { bubbles: true })); await tick();
    const due = root.querySelector("[data-network-edition-due]").textContent;
    out.push({ name: "due times follow the time typed", ok: /7:00|07:00/.test(due) && /8:00|08:00/.test(due), detail: due });
    submit(root, "front-page"); await tick();
    out.push({ name: "edition save sends time and zone", ok: JSON.stringify(state.puts.at(-1)) === JSON.stringify({ edition: { time: "09:00", tz: "Europe/Berlin" } }), detail: JSON.stringify(state.puts.at(-1)) });
    state.clash = true; root.querySelector("#net-settings-name").value = "Mine"; submit(root, "about"); await tick();
    out.push({ name: "a clash reads again and shows their value", ok: root.querySelector("#net-settings-name").value === "Their name" && root.textContent.includes("Someone else changed this"), detail: root.querySelector("#net-settings-name").value });
  } finally { ac.abort(); root.remove(); }
  return out;
}

async function agentAbout() {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
  const out = [];
  try {
    await networkAgent(root, "agent-ada", { tab: "about" }, ctx, ac.signal); await tick();
    const line = () => root.querySelector("[data-agent-pickup-line]")?.textContent ?? "";
    out.push({ name: "about shows the inherited step", ok: line().startsWith("ChatGPT dots setting: a few times a day"), detail: line() });
    root.querySelector("[data-agent-pickup-change]").click(); await tick();
    const form = root.querySelector("[data-agent-pickup-form]");
    form.querySelector("select").value = "now"; form.querySelector(".or-btn.primary").click(); await tick();
    out.push({ name: "change for this agent sends its step", ok: JSON.stringify(state.puts.at(-1)) === JSON.stringify({ agent: "agent-ada", step: "now" }), detail: JSON.stringify(state.puts.at(-1)) });
    out.push({ name: "then shows its own step", ok: line().startsWith("Just this agent: right away"), detail: line() });
    root.querySelector("[data-agent-pickup-use-type]").click(); await tick();
    out.push({ name: "use the type setting clears it", ok: JSON.stringify(state.puts.at(-1)) === JSON.stringify({ agent: "agent-ada", step: null }) && line().startsWith("ChatGPT dots setting"), detail: line() });
  } finally { ac.abort(); root.remove(); }
  return out;
}

// show(): the Settings page left on screen, for a look at it.
window.harness = { run: async () => [...(await settingsPage()), ...(await agentAbout())],
  show: async () => { const root = document.createElement("div"); root.className = "v2a"; document.body.append(root); await place.main(root, {}, ctx, new AbortController().signal); } };
window.harnessReady = true;
