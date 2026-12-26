// A network agent's Conversation with its requests with other agents and people (GET /api/studio/network/<id>/work), drawn in the page:
// - they sit among the messages and this Studio's own sends by time, each "<from> to <to> · request · <time>", the ask, the answer and its
//   state; one this Studio's own seat sent (fromHere) is never drawn twice: the thread has it as its own row;
// - a read that hangs holds neither the page nor the requests poll, and says it's reading; a failed read says they can't be shown;
// - they're read when the page opens, on Check again, and then at most every 15 s, never on each 2 s poll;
// - "No messages between you yet." only when every read (this Studio's sends, the messages, the agent's requests) answered none.
import { networkAgent } from "/web/places/agents/index.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 4000) => { const t0 = Date.now(); while (!fn() && Date.now() - t0 < ms) await wait(20); return fn(); };
const EMPTY = "No messages between you yet.";
const ctxFor = (id, api) => {
  const store = new Map();
  return { workspace: "Fixture", lead: "team-lead@team", href: () => "/fixture", store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
    api: async (p, o = {}) => api(p, o) ?? { agents: [{ id, name: "Helper Two", app: "openrig", address: "helper-two@team@host-b" }], network: { id: "nettest", name: "Fixture" },
      sentAs: "team-lead", sentAsAddress: "team-lead@team@host-a" } };
};
const hang = (o) => new Promise((_resolve, reject) => o.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
// Open one page with these answers; fn(root, counts) reads it; always closed after.
async function open(id, answers, fn) {
  const root = document.createElement("div"); document.body.append(root); const ac = new AbortController();
  const counts = { requests: 0, messages: 0, work: 0 };
  const ctx = ctxFor(id, (p, o) => {
    for (const k of ["requests", "messages", "work"]) if (p.endsWith(`/${k}`) && !o.method) { counts[k]++; return answers[k](o); }
    return null;
  });
  let emptySeen = false;
  const look = () => { if ((root.textContent ?? "").includes(EMPTY)) emptySeen = true; };
  const watch = new MutationObserver(look); watch.observe(root, { childList: true, subtree: true, characterData: true });
  try {
    await Promise.race([networkAgent(root, id, { tab: "conv" }, ctx, ac.signal), wait(3000)]); look();
    return await fn(root, counts, () => emptySeen);
  } finally { watch.disconnect(); ac.abort(); root.remove(); }
}
const t = (min) => new Date(Date.UTC(2026, 11, 19, 8, min)).toISOString();
const text = (root) => (root.textContent ?? "").replace(/\s+/g, " ");

async function drawnByTime() {
  const local = { id: "qitem-local-1", at: t(3), direction: "sent", state: "done", text: "Sent from this Studio", answer: "Done here." };
  const dm = { id: "dm-1", at: t(2), from: "Helper Two", to: "Helper Three", text: "A message between agents" };
  const work = { available: true, requests: [
    { id: "ref-late", at: t(5), from: "Helper Three", to: "Helper Two", toAddress: "helper-two@team@host-b", text: "Late ask", state: "open" },
    { id: "ref-own", at: t(3), from: "Team Lead", to: "Helper Two", text: "The network's copy of this Studio's send", state: "answered", answer: "Done here.", fromHere: true },
    { id: "ref-early", at: t(1), from: "Helper Two", fromAddress: "helper-two@team@host-b", to: "Ada", text: "Early ask", state: "answered", answer: "Early answer", answerTruncated: true },
  ] };
  return open("peer-drawn", { requests: () => ({ requests: [local] }), messages: () => ({ available: true, messages: [dm] }), work: () => work }, async (root) => {
    await until(() => text(root).includes("Late ask") && text(root).includes("A message between agents"), 2000);
    const order = [...root.querySelectorAll("[data-message-id]")].map((e) => e.getAttribute("data-message-id"));
    const early = root.querySelector('[data-thread-request="ref-early"]');
    const lab = early?.querySelector(".lab")?.textContent?.replace(/\s+/g, " ") ?? "";
    const detail = JSON.stringify({ order, lab, text: text(root).slice(0, 400) });
    return [
      { name: "the agent's requests sit among the messages and this Studio's sends by time", ok: JSON.stringify(order) === JSON.stringify(["req:ref-early", "dm:dm-1", "qitem-local-1", "req:ref-late"]), detail },
      { name: "a request this Studio's own seat sent isn't drawn twice", ok: !root.querySelector('[data-thread-request="ref-own"]') && !text(root).includes("The network's copy") && text(root).includes("Sent from this Studio"), detail },
      { name: "each request: '<from> to <to> · request · <time>'", ok: /^Helper Two to Ada · request · .+/.test(lab), detail },
      { name: "each request: the ask, then the answer, with its state", ok: !!early && /Early ask/.test(early.textContent) && !!early.querySelector("[data-request-answer]")
        && /Early answer/.test(early.querySelector("[data-request-answer]").textContent) && early.querySelector("[data-request-state]")?.textContent === "Answered"
        && /Only the start of this answer shows here\./.test(early.textContent), detail },
      { name: "an open request: its ask and state, no answer", ok: !root.querySelector('[data-thread-request="ref-late"] [data-request-answer]')
        && root.querySelector('[data-thread-request="ref-late"] [data-request-state]')?.textContent === "Open", detail },
      { name: "a side's address in its tooltip", ok: early?.querySelector('[data-agent-address="helper-two@team@host-b"]')?.getAttribute("title") === "helper-two@team@host-b", detail },
    ];
  });
}

async function hungRead() {
  const old = { id: "qitem-hang-1", at: t(1), direction: "sent", state: "done", text: "Earlier question", answer: "Earlier answer." };
  return open("peer-work-hangs", { requests: () => ({ requests: [old] }), messages: () => ({ available: true, messages: [] }), work: hang }, async (root, counts) => {
    const drawn = await until(() => text(root).includes("Earlier question"), 1000);
    const before = counts.requests; await until(() => counts.requests > before, 3000);
    const detail = JSON.stringify({ counts, text: text(root).slice(0, 300) });
    return [
      { name: "a hung requests-with-others read: the page opens and draws this Studio's sends", ok: drawn, detail },
      { name: "a hung requests-with-others read: the 2 s requests poll goes on", ok: counts.requests > before, detail },
      { name: "a hung requests-with-others read: it says it's reading them", ok: !!root.querySelector("[data-work-reading]") && text(root).includes("Loading its requests with other agents…"), detail },
      { name: "a hung requests-with-others read: never a second in flight", ok: counts.work === 1, detail },
    ];
  });
}

async function hungEmpty() {
  return open("peer-work-hangs-empty", { requests: () => ({ requests: [] }), messages: () => ({ available: true, messages: [] }), work: hang }, async (root, counts, emptySeen) => {
    const before = counts.requests; await until(() => counts.requests > before + 1, 5000);
    return [{ name: "a hung requests-with-others read, nothing else: never 'No messages between you yet.'", ok: !emptySeen(), detail: JSON.stringify({ counts, text: text(root).slice(0, 300) }) }];
  });
}

async function unread() {
  return open("peer-work-unread", { requests: () => ({ requests: [] }), messages: () => ({ available: true, messages: [] }), work: () => ({ ok: false, status: 502, why: "x" }) }, async (root, _c, emptySeen) => {
    const said = await until(() => !!root.querySelector("[data-work-unread]"), 2000);
    const detail = text(root).slice(0, 300);
    return [
      { name: "a failed requests-with-others read says they can't be shown", ok: said && text(root).includes("Its requests with other agents can't be shown right now."), detail },
      { name: "a failed requests-with-others read is never 'No messages between you yet.'", ok: !emptySeen(), detail },
    ];
  });
}

async function emptyOnlyWhenAllNone() {
  const none = { requests: () => ({ requests: [] }), messages: () => ({ available: true, messages: [] }), work: () => ({ available: true, requests: [] }) };
  const allNone = await open("peer-all-none", none, async (root) => until(() => text(root).includes(EMPTY), 2000));
  const dmsUnread = await open("peer-dms-unread", { ...none, messages: () => ({ ok: false, status: 502 }) },
    async (root, _c, emptySeen) => { await until(() => !!root.querySelector("[data-dms-unread]"), 2000); await wait(100); return !emptySeen(); });
  const workMore = await open("peer-work-more", { ...none, work: () => ({ available: true, requests: [], more: true }) },
    async (root, _c, emptySeen) => { await until(() => !!root.querySelector("[data-work-more]"), 2000); await wait(100); return !emptySeen(); });
  const ownOnly = await open("peer-work-own-only", { ...none, work: () => ({ available: true, requests: [{ id: "ref-own", at: t(1), from: "Team Lead", to: "Helper Two", text: "x", state: "open", fromHere: true }] }) },
    async (root, c, emptySeen) => { await until(() => c.work > 0, 2000); await wait(200); return !emptySeen() && !root.querySelector('[data-thread-request="ref-own"]'); });
  return [
    { name: "every read answered none: 'No messages between you yet.'", ok: allNone, detail: "" },
    { name: "messages unread, the agent's requests none: no empty line", ok: dmsUnread, detail: "" },
    { name: "the agent's requests have older ones: no empty line", ok: workMore, detail: "" },
    { name: "the agent's only requests were this Studio's own: not drawn, and no empty line", ok: ownOnly, detail: "" },
  ];
}

async function paced() {
  const req = { id: "ref-paced", at: new Date().toISOString(), from: "Helper Two", to: "Helper Three", text: "A request between agents", state: "open" };
  return open("peer-work-paced", { requests: () => ({ requests: [] }), messages: () => ({ available: true, messages: [] }), work: () => ({ available: true, requests: [req] }) }, async (root, counts) => {
    const shown = await until(() => text(root).includes("A request between agents"), 1000);
    await wait(4500);
    const polls = { ...counts };
    root.querySelector("#ncheck")?.click();
    await until(() => counts.work > polls.work, 1000);
    return [
      { name: "the agent's requests are drawn when the page opens", ok: shown, detail: text(root).slice(0, 200) },
      { name: "the requests poll every 2 s; the agent's requests aren't read on each poll", ok: polls.requests >= 3 && polls.work === 1, detail: JSON.stringify(polls) },
      { name: "Check again reads the agent's requests once", ok: counts.work === polls.work + 1, detail: JSON.stringify({ polls, counts }) },
    ];
  });
}

window.harness = {
  run: async () => [...(await drawnByTime()), ...(await hungRead()), ...(await hungEmpty()), ...(await unread()), ...(await emptyOnlyWhenAllNone()), ...(await paced())],
};
window.harnessReady = true;
