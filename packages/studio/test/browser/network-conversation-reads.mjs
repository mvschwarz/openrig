// A network agent's Conversation when a read fails. Its requests read and its messages read fail separately:
// - a send whose outcome wasn't confirmed stays visibly unconfirmed (and kept) while the refresh after it can't read the requests: the last
//   good requests are shown, never taken as its receipt (network-send-unread-control.mjs, kept as written);
// - on a first draw whose requests can't be read, the page says why, and never "No messages between you yet.";
// - the messages read is off the requests poll: one that hangs never holds the page, a requests refresh or a send's "Waiting", and the
//   messages are read when the page opens, on Check again, and then only every NET_DMS_MS (15 s), never every 2 s poll.
import { networkAgent } from "/web/places/agents/index.mjs";
import { run as sendControl } from "./network-send-unread-control.mjs";

async function firstDrawUnread() {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController(); const store = new Map();
  const ctx = { workspace: "Fixture", lead: "team-lead@team", href: () => "/fixture", store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (p) => {
      if (p.endsWith("/requests")) return { requests: [], why: "The network can't be reached right now." };
      if (p.endsWith("/messages")) return { available: true, messages: [] };
      return { agents: [{ id: "peer-first-draw", name: "Helper Two", app: "openrig" }], network: { id: "nettest", name: "Fixture" } };
    } };
  try {
    await networkAgent(root, "peer-first-draw", { tab: "conv" }, ctx, ac.signal);
    await new Promise((r) => setTimeout(r, 50));
    const text = root.textContent ?? "";
    return [
      { name: "first draw with its requests unread: never 'No messages between you yet.'", ok: !text.includes("No messages between you yet."), detail: text.slice(0, 300) },
      { name: "first draw with its requests unread: it says why", ok: text.includes("The network can't be reached right now."), detail: text.slice(0, 300) },
    ];
  } finally { ac.abort(); root.remove(); }
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t0 = Date.now(); while (!fn() && Date.now() - t0 < ms) await wait(20); return fn(); };
const fixtureCtx = (id, api) => {
  const store = new Map();
  return { workspace: "Fixture", lead: "team-lead@team", href: () => "/fixture", store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (p, o = {}) => api(p, o) ?? { agents: [{ id, name: "Helper Two", app: "openrig" }], network: { id: "nettest", name: "Fixture" } } };
};

// A messages read that never answers (an account that hangs until the page closes): the requests are drawn and polled anyway, and a send's
// "Waiting" settles on the requests read after it.
async function dmReadHangs() {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
  let reqGets = 0, dmGets = 0, posted = false;
  const old = { id: "qitem-hang-old", at: new Date(Date.now() - 60_000).toISOString(), direction: "sent", state: "done", text: "Earlier question", answer: "Earlier answer." };
  const sent = { id: "qitem-hang-new", at: new Date().toISOString(), direction: "sent", state: "done", text: "A new question", answer: "Answered." };
  const ctx = fixtureCtx("peer-dm-hangs", (p, o) => {
    if (p.endsWith("/requests") && o.method === "POST") { posted = true; return { ok: true, id: sent.id }; }
    if (p.endsWith("/requests")) { reqGets++; return { requests: posted ? [old, sent] : [old] }; }
    if (p.endsWith("/messages")) { dmGets++; return new Promise((_resolve, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true })); }
    return null;
  });
  try {
    const opened = await Promise.race([networkAgent(root, "peer-dm-hangs", { tab: "conv" }, ctx, ac.signal).then(() => true), wait(3000).then(() => false)]);
    const drawn = await until(() => (root.textContent ?? "").includes("Earlier question"), 500);
    const before = reqGets;
    await until(() => reqGets > before, 3000);
    const polled = reqGets > before;
    let settled = false, status = "";
    const form = root.querySelector("#nreq");
    if (form) {
      form.elements.namedItem("text").value = "A new question";
      await Promise.race([form.onsubmit({ preventDefault() {} }), wait(3000)]);
      status = root.querySelector("#nsent")?.textContent ?? "";
      settled = posted && status === "";
    }
    return [
      { name: "a hung messages read: the page opens and draws its requests", ok: opened && drawn, detail: JSON.stringify({ opened, reqGets, dmGets, text: (root.textContent ?? "").slice(0, 200) }) },
      { name: "a hung messages read: the requests keep their 2 s refresh", ok: polled, detail: JSON.stringify({ before, reqGets, dmGets }) },
      { name: "a hung messages read: a send's Waiting settles on the requests read after it", ok: settled, detail: JSON.stringify({ posted, status, dmGets }) },
      { name: "a hung messages read: never a second one in flight", ok: dmGets === 1, detail: JSON.stringify({ dmGets }) },
      ...(await dmReadHangsEmpty()),
    ];
  } finally { ac.abort(); root.remove(); }
}

// The same hung messages read on a conversation with no requests either: while it's in flight the page says it's reading them, and never
// "No messages between you yet." (no read has answered with none), across the requests' 2 s refreshes too.
async function dmReadHangsEmpty() {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
  let reqGets = 0, emptySeen = false, readingSeen = false;
  const ctx = fixtureCtx("peer-dm-hangs-empty", (p, o) => {
    if (p.endsWith("/requests")) { reqGets++; return { requests: [] }; }
    if (p.endsWith("/messages")) return new Promise((_resolve, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    return null;
  });
  const look = () => { const t = root.textContent ?? ""; if (t.includes("No messages between you yet.")) emptySeen = true;
    if (root.querySelector("[data-dms-reading]") && t.includes("Loading its messages with other agents…")) readingSeen = true; };
  const watch = new MutationObserver(look); watch.observe(root, { childList: true, subtree: true, characterData: true });
  try {
    await Promise.race([networkAgent(root, "peer-dm-hangs-empty", { tab: "conv" }, ctx, ac.signal), wait(3000)]); look();
    const before = reqGets; await until(() => reqGets > before + 1, 5000); look();
    const detail = JSON.stringify({ reqGets, text: (root.textContent ?? "").slice(0, 300) });
    return [
      { name: "a hung messages read, no requests: never 'No messages between you yet.'", ok: !emptySeen, detail },
      { name: "a hung messages read, no requests: it says it's reading them", ok: readingSeen && !!root.querySelector("[data-dms-reading]"), detail },
    ];
  } finally { watch.disconnect(); ac.abort(); root.remove(); }
}

// Messages that answer: read once when the page opens, not on each 2 s requests poll, and once more on Check again.
async function dmReadPaced() {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
  let reqGets = 0, dmGets = 0;
  const dm = { id: "dm-paced", at: new Date().toISOString(), from: "Helper Two", to: "Helper Three", text: "A message between agents" };
  const ctx = fixtureCtx("peer-dm-paced", (p) => {
    if (p.endsWith("/requests")) { reqGets++; return { requests: [] }; }
    if (p.endsWith("/messages")) { dmGets++; return { available: true, messages: [dm] }; }
    return null;
  });
  try {
    await Promise.race([networkAgent(root, "peer-dm-paced", { tab: "conv" }, ctx, ac.signal), wait(3000)]);
    const shown = await until(() => (root.textContent ?? "").includes("A message between agents"), 1000);
    await wait(4500);
    const polls = { reqGets, dmGets };
    root.querySelector("#ncheck")?.click();
    await until(() => dmGets > polls.dmGets, 1000);
    const checked = dmGets;
    return [
      { name: "the messages are drawn when the page opens", ok: shown, detail: (root.textContent ?? "").slice(0, 200) },
      { name: "the requests poll every 2 s; the messages aren't read on each poll", ok: polls.reqGets >= 3 && polls.dmGets === 1, detail: JSON.stringify(polls) },
      { name: "Check again reads the messages once", ok: checked === polls.dmGets + 1, detail: JSON.stringify({ polls, checked }) },
    ];
  } finally { ac.abort(); root.remove(); }
}

window.harness = {
  run: async () => {
    const send = await sendControl();
    return [...send.checks.map((c) => ({ name: c.name, ok: c.pass === true, detail: JSON.stringify({ pending: send.pending, posts: send.posts }).slice(0, 300) })), ...(await firstDrawUnread()), ...(await dmReadHangs()), ...(await dmReadPaced())];
  },
};
window.harnessReady = true;
