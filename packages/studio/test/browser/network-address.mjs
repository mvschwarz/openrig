// A network agent's address as a person meets it, in a real browser: the page head's line under the title (muted monospace, byte-exact,
// never lowercased), the page keyed by it, the composer sending to it, the link back to the network's page by it, About's first row with Copy
// reading "Copied" for 2 s, a card's line under the name, and Work's name with the address in its tooltip. A long address wraps or clips
// inside its box; it never widens the page. Invented fixtures only.
import agentsPlace, { networkAgent } from "/web/places/agents/index.mjs";
import { cardTpl } from "/web/places/agents/views.mjs";
import { table } from "/web/places/work/view.mjs";
import { render } from "/web/shell/tpl.mjs";

// A location with capitals (a machine's host.name can carry them): shown exactly, never lowercased.
const ADDR = "advisor-lead@kernel@Cloud1";
const LONG = "research-and-planning-lead@a-rather-long-rig-name-for-testing@host-with-a-long-location-name-1234";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ctxFor(agent, posts, { href, requests = [] } = {}) {
  const store = new Map();
  return { workspace: "Fixture", lead: "team-lead@team", cloud: { site: "https://openrig.example", net: "net0a1b2c" },
    href: href ?? ((r) => `/agents/${encodeURIComponent(r.agent ?? "")}${r.tab ? `?tab=${r.tab}` : ""}`),
    store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (p, o = {}) => {
      if (p.endsWith("/requests")) { if (o.method === "POST") { posts.push(p); return { ok: true, id: "qitem-20261220000000-0123456789abcdef" }; } return { requests }; }
      if (p.endsWith("/messages")) return { available: true, messages: [] };
      return { agents: [agent], network: { id: "net0a1b2c", name: "Fixture" } };
    } };
}

// The page opened by the agent's address (the link's net:<address>), as a person's link or address bar carries it.
async function page(agent, tab, width = 900, key = agent.address, o = {}) {
  const root = document.createElement("div"); root.style.width = `${width}px`; document.body.append(root);
  const ac = new AbortController(), posts = [];
  await networkAgent(root, key, { tab }, ctxFor(agent, posts, o), ac.signal);
  await sleep(30);
  return { root, posts, done: () => { ac.abort(); root.remove(); } };
}

// Studio's own id for the agent, keyed by its connection: what its reads, sends and drafts use, never what's shown.
const ID = "kQ2m9Zp1Xr7Lb4Hc8Nd0Ts";
async function headChecks() {
  const agent = { id: ID, address: ADDR, name: "Advisor", app: "openrig" };
  const { root, posts, done } = await page(agent, "conv");
  try {
    const line = root.querySelector("[data-agent-address]"), title = root.querySelector(".v2a-title"), sub = root.querySelector("[data-subline]");
    const css = line ? getComputedStyle(line) : null;
    const form = root.querySelector("#nreq"), back = root.querySelector("[data-network-agent-link]");
    form.elements.namedItem("text").value = "Please review the plan."; await form.onsubmit({ preventDefault() {} });
    return [
      { name: "the page is keyed by the address", ok: root.querySelector("[data-agent-page]")?.getAttribute("data-agent-page") === ADDR },
      { name: "the head's line under the title is the address, byte-exact (capitals kept)", ok: line?.textContent === ADDR, detail: line?.textContent },
      { name: "the address line sits under the title", ok: !!line && !!title && line.getBoundingClientRect().top >= title.getBoundingClientRect().bottom - 1 },
      { name: "the address line is monospace", ok: !!css && /mono|courier|menlo|consolas/i.test(css.fontFamily), detail: css?.fontFamily },
      { name: "the address line is muted, as the sub line", ok: !!css && !!sub && css.color === getComputedStyle(sub).color, detail: `${css?.color} vs ${sub ? getComputedStyle(sub).color : ""}` },
      { name: "a send goes by the agent's id, resolved from the address", ok: posts.length === 1 && posts[0] === `/api/studio/network/${ID}/requests`, detail: posts.join(" ") },
      { name: "the link back to the network's page names the agent by its address", ok: !!back && new URL(back.href).searchParams.get("agent") === ADDR && new URL(back.href).searchParams.get("view") === "agents", detail: back?.href },
    ];
  } finally { done(); }
}

async function aboutChecks() {
  const agent = { id: ID, address: ADDR, name: "Advisor", app: "openrig" };
  let copied = "";
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { copied = t; } } });
  const { root, done } = await page(agent, "about");
  try {
    const first = root.querySelector("table.tbl tr"), cells = first ? first.querySelectorAll("td") : [];
    const field = cells[1]?.querySelector(".or-field-copy"), button = field?.querySelector("button");
    const before = button?.textContent;
    button?.click(); await sleep(50);
    const during = button?.textContent;
    await sleep(2100);
    return [
      { name: "About's first row is Address", ok: cells[0]?.textContent === "Address", detail: cells[0]?.textContent },
      { name: "its value is the kit's or-field-copy: the address as code", ok: field?.querySelector("code")?.textContent === ADDR },
      { name: "the button reads Copy", ok: before === "Copy", detail: before },
      { name: "a click copies the address and reads Copied", ok: copied === ADDR && during === "Copied", detail: `${copied} / ${during}` },
      { name: "then reads Copy again after 2 s", ok: button?.textContent === "Copy", detail: button?.textContent },
    ];
  } finally { done(); }
}

async function longChecks() {
  // At a phone's width, a long address stays inside the page head.
  const agent = { id: "pL4nn3rIdAbCdEfGhIjKlM", address: LONG, name: "Planner", app: "openrig" };
  const { root, done } = await page(agent, "conv", 360);
  try {
    const line = root.querySelector("[data-agent-address]"), head = root.querySelector(".v2a-head");
    return [
      { name: "a long address wraps inside the head at a phone's width", ok: !!line && !!head && line.getBoundingClientRect().right <= head.getBoundingClientRect().right + 1
        && root.scrollWidth <= 360 + 1, detail: `${line?.getBoundingClientRect().right} / ${head?.getBoundingClientRect().right} / ${root.scrollWidth}` },
    ];
  } finally { done(); }
}

async function notFoundChecks() {
  // A renamed agent's old address names no agent now: the page's not-found state, no redirect. Studio's own id still opens it.
  const agent = { id: ID, address: "advisor-lead@kernel@Cloud2", name: "Advisor", app: "openrig" };
  const old = await page(agent, "conv", 900, ADDR), oldText = old.root.textContent ?? "", oldPage = !!old.root.querySelector("[data-agent-page]"); old.done();
  const byId = await page(agent, "conv", 900, ID), shown = byId.root.querySelector("[data-agent-address]")?.textContent; byId.done();
  return [
    { name: "an address no agent has now opens the not-found state", ok: !oldPage && oldText.includes("This network agent isn't available here."), detail: oldText.slice(0, 120) },
    { name: "Studio's own id opens the agent, showing its address now", ok: shown === "advisor-lead@kernel@Cloud2", detail: shown },
  ];
}

// Renamed while its Work or About tab is open (the same id): the page's roster follower runs on every tab, so the head's line, its tabs, Work's
// links to its items and the way back all carry the new address. The page's list is re-read at most every 15 s, so the clock is moved on.
async function renameChecks() {
  const NEW = "advisor-lead@kernel@Node2", out = [];
  const realNow = Date.now;
  for (const tab of ["work", "about"]) {
    const agent = { id: ID, address: ADDR, name: "Advisor", app: "openrig" };
    const requests = [{ id: "qitem-20261220000000-0123456789abcdef", direction: "sent", state: "pending", at: "2026-12-20T00:00:00Z", summary: "Please review the plan." }];
    const { root, done } = await page(agent, tab, 900, ADDR, { href: (r) => `/agents${agentsPlace.href(r)}`, requests });
    try {
      const named = (href, address) => !!href && decodeURIComponent(href).includes(`net:${address}`);
      const before = [...root.querySelectorAll(".v2a-tabs [data-tab]")].every((t) => named(t.getAttribute("href"), ADDR));
      agent.address = NEW;
      let skew = 20_000; Date.now = () => realNow() + skew;
      await sleep(2300);
      skew = 0;
      const tabs = [...root.querySelectorAll(".v2a-tabs [data-tab]")], back = root.querySelector("[data-network-agent-link]"), ref = root.querySelector("[data-net-ref]");
      // About's Address and its Copy: what shows, and what a click puts on the clipboard.
      let copied = "";
      if (tab === "about") Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { copied = t; } } });
      const field = root.querySelector("[data-address-field]");
      if (tab === "about") { field?.querySelector("button")?.click(); await sleep(50); }
      out.push(
        { name: `${tab}: the tabs carried the address before the rename`, ok: before },
        { name: `${tab}: renamed while open, the head's line shows the new address`, ok: root.querySelector("[data-agent-address]")?.textContent === NEW },
        { name: `${tab}: renamed while open, every tab links by the new address`, ok: tabs.length === 3 && tabs.every((t) => named(t.getAttribute("href"), NEW)), detail: tabs.map((t) => t.getAttribute("href")).join(" ") },
        { name: `${tab}: renamed while open, the way back names the new address`, ok: !!back && new URL(back.href).searchParams.get("agent") === NEW, detail: back?.href },
        ...(tab === "work" ? [{ name: "work: renamed while open, its items link by the new address", ok: !!ref && named(ref.getAttribute("href"), NEW), detail: ref?.getAttribute("href") }] : []),
        ...(tab === "about" ? [
          { name: "about: renamed while open, the Address field shows the new address", ok: field?.querySelector("code")?.textContent === NEW, detail: field?.querySelector("code")?.textContent },
          { name: "about: renamed while open, Copy puts the new address on the clipboard", ok: copied === NEW, detail: copied },
        ] : []),
      );
    } finally { Date.now = realNow; done(); }
  }
  return out;
}

function cardChecks() {
  const box = document.createElement("div"); box.className = "or-agent-cards"; box.style.width = "260px"; document.body.append(box);
  const row = (id, address, name) => ({ id: `net:${id}`, address, name, app: "openrig", rig: "", pod: "", loc: "chat", kind: "idle", cls: "idle", words: "Idle", line: "",
    needsMe: false, stuck: false, says: "", log: [], ask: "", askText: "", terminal: false, conversation: true, net: true, whose: "", last: null });
  const ctx = { href: (r) => `/agents/${encodeURIComponent(r.agent ?? "")}` };
  try {
    render([cardTpl(row(ID, ADDR, "Advisor"), ctx, "Chat agents", "default"), cardTpl(row("pL4nn3rIdAbCdEfGhIjKlM", LONG, "Planner"), ctx, "Chat agents", "default"),
      cardTpl({ ...row("local", undefined, "Builder"), id: "builder@team", net: false, loc: "here" }, ctx, "This computer", "default")], box);
    const [a, b, local] = box.querySelectorAll(".or-agent-card");
    const line = a?.querySelector("[data-card-address]"), name = a?.querySelector(".or-agent-card-name"), longLine = b?.querySelector("[data-card-address]");
    return [
      { name: "a card is keyed by the agent's id", ok: a?.getAttribute("data-agent") === `net:${ID}` },
      { name: "a card shows the address alone under the name", ok: line?.textContent === ADDR && !!name && line.getBoundingClientRect().top >= name.getBoundingClientRect().bottom - 1, detail: line?.textContent },
      { name: "the card's address line is muted monospace", ok: !!line && /mono|courier|menlo|consolas/i.test(getComputedStyle(line).fontFamily) },
      { name: "a long address clips inside its card", ok: !!longLine && longLine.getBoundingClientRect().right <= b.getBoundingClientRect().right + 1, detail: `${longLine?.getBoundingClientRect().right} / ${b?.getBoundingClientRect().right}` },
      { name: "this machine's own agent has no address line", ok: !!local && !local.querySelector("[data-card-address]") },
    ];
  } finally { box.remove(); }
}

function workChecks() {
  const box = document.createElement("div"); document.body.append(box);
  try {
    render(table([{ id: "q1", title: "Which database?", network: { from: "Advisor", fromAddress: ADDR }, stateWords: "Waiting", open: true, state: "pending", assignee: { kind: "you" } }],
      { href: () => "/x" }), box);
    const who = box.querySelector("[data-agent-address]");
    return [{ name: "Work's From keeps the name, with the address in its tooltip", ok: who?.textContent === "Advisor" && who.getAttribute("title") === ADDR, detail: who?.outerHTML }];
  } finally { box.remove(); }
}

window.harness = { run: async () => [...(await headChecks()), ...(await aboutChecks()), ...(await longChecks()), ...(await notFoundChecks()), ...(await renameChecks()), ...cardChecks(), ...workChecks()] };
window.harnessReady = true;
