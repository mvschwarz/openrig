// The Agents place with more than one machine (the tree, Cards and Table, a location's page, another machine's agent and
// Add a location), against a fake ctx whose reads the test controls: this machine's roster, home's list of other machines, and each machine's
// agents. A slow machine never holds the others. Every address goes through the place's own parse(), as the shell's router does.
// The old sidebar groups, Everything and the Wall are gone; their single-machine behaviour is test/browser/agents.mjs's.
import place from "/web/places/agents/index.mjs";
import { HERDR_LABEL, HERDR_RIG_LABEL, HERDR_OPENED, HERDR_OPENED_SOME } from "/web/places/agents/index.mjs";
import { MWORDS, forgetMachines, machineRoute } from "/web/places/agents/machines.mjs";
import { MTWORDS } from "/web/places/agents/machine-term.mjs";
import { SWORDS } from "/web/places/agents/machine-seat.mjs";
import { KWORDS } from "/web/places/agents/link.mjs";
import { LWORDS, agentsLink, scopeKey } from "/web/places/agents/locations.mjs";
import { VWORDS, _forgetLast } from "/web/places/agents/views.mjs";

const XSS = "<img/src=x/onerror=alert(1)>";   // no spaces: a seat has none (the server drops such a node)
const clone = (v) => JSON.parse(JSON.stringify(v));
const LEAD = "lead@team";
const remote = (machine, seat, extra = {}) => ({ id: machineRoute(machine, seat), seat, name: seat.split("@")[0], rig: seat.split("@")[1], app: "claude-code", pod: "dev", state: "running", model: "opus", ...extra });
const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
const H = {
  roster: [{ id: LEAD, name: "lead", rig: "team", app: "claude-code", state: "running", pod: "lead", capabilities: { conversation: true, work: true } }],
  machines: { machines: [{ id: "laptop", name: "laptop", reach: "reachable" }, { id: "hosted-2", name: "hosted-2", reach: "unreachable", page: "https://hosted-2.example.test" }] },
  agents: {
    // laptop's shell connection and checker's attach command: the exact step its Terminal and Conversation tabs give.
    laptop: { machine: { id: "laptop", name: "laptop", ssh: "ssh laptop" }, agents: [remote("laptop", "builder@team"), remote("laptop", "checker@team", { app: "codex", state: "detached", attach: "tmux -L rig attach -t checker" }), remote("laptop", `odd${XSS}@team`)] },
    "hosted-2": { machine: { id: "hosted-2", name: "hosted-2", page: "https://hosted-2.example.test" }, agents: [], why: "hosted-2 couldn't be reached just now." },
  },
  slow: null, release: null, reads: [], herdr: null, team: null, posts: [], owner: true, linkDown: false,
  ts: { state: "connected", managedHere: true, peers: [{ name: "laptop", dnsName: "laptop.example.ts.net", online: true }, { name: "station-b", dnsName: "station-b.example.ts.net", online: false },
    { name: "phone", dnsName: null, online: true }, { name: "mac<b>x</b>", dnsName: "macx.example.ts.net", online: true }] },
};
const store = new Map();
const ctx = {
  workspace: "harness", lead: LEAD, went: [], cloud: null,
  has: (cap) => (cap === "owner" ? H.owner : cap !== "network" && !(cap === "onMachinePage" && !globalThis.harnessOnMachinePage)),
  href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` : "/"),
  go: (to) => ctx.went.push(to), refreshSidebar: async () => {}, live: () => {},
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    H.reads.push(path);
    if (path === "/api/studio/terminal/herdr") return { herdr: H.herdr, ...(H.herdr ? { installed: true, running: true, app: true } : {}) };   // the real Herdr installed and running, its app here
    if (path === "/api/studio/place") return { team: H.team };
    if (path === "/api/studio/terminal/open-all") { H.posts.push(clone(opts.body ?? null)); return { ok: true, opened: 2, absent: opts.body?.rig ? 1 : 0 }; }
    if (path === "/api/studio/agents") return { ok: true, canSend: true, agents: clone(H.roster) };
    if (path.startsWith("/api/studio/agents/latest")) return { ok: true, canSend: true, agents: [] };
    if (path === "/api/places/machines/") return clone(H.machines);
    // linkDown: this machine's Core didn't answer the link place (server/places/link.mjs requests: ok:false, with here).
    if (path === "/api/places/link/requests") return H.linkDown ? { ok: false, why: "This machine couldn't start the link just now. Try again in a minute.", here: { owner: H.owner, ownerName: "Maya" } }
      : { ok: true, here: { owner: H.owner, ownerName: "Maya" }, requests: [] };
    if (path === "/api/places/needs/items") return { items: [] };
    if (path === "/api/signin/tailscale") return clone(H.ts);
    // An older OpenRig over there: its sessions aren't served, so the Conversation tab draws the gap line and the command (machines.mjs).
    if (/^\/api\/studio\/machines\/[^/]+\/agents\/[^/]+\/sessions$/.test(path)) return H.sessionsSlow ? { ok: false, why: "That machine is too slow to answer just now. Trying again…", error: "read_too_slow" }
      : H.sessionsOut ? { ok: false, status: 0, why: "This machine isn't answering." }
      : H.sessionsFailed ? { ok: false, supported: true, why: "This agent's earlier sessions couldn't be read." } : { ok: true, supported: false };
    const m = /^\/api\/places\/machines\/([^/]+)\/agents$/.exec(path);
    if (m) {
      const id = decodeURIComponent(m[1]);
      if (H.slow === id) await new Promise((r) => { H.release = r; });
      return H.agents[id] ? clone(H.agents[id]) : { ok: false, status: 404, why: "That machine isn't connected to your Studio." };
    }
    return { ok: true, items: [] };
  },
};
const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 2000) => { for (let t = 0; t < ms && !f(); t += 25) await wait(25); return f(); };
const side = () => $("#side"), main = () => $("#main");
// An address as the shell routes it: the place's parse() of its segments and query.
const R = (path) => {
  const u = new URL(path, location.origin);
  const seg = u.pathname.replace(/^\/agents\/?/, "").split("/").filter(Boolean).map(decodeURIComponent);
  return place.parse(seg, Object.fromEntries(u.searchParams));
};
// One reader per render, as the shell gives: the Agents page shares its reads per reader (views.mjs dataOf).
const fresh = () => ({ ...ctx, api: (...a) => ctx.api(...a) });
const sideRow = (id) => $$("#side .or-tree a.or-tree-item").find((a) => a.getAttribute("href") === ctx.href({ agent: id }));
const locRow = (key) => $(`#side .or-tree-row[data-key="${CSS.escape(`l:${key}`)}"]`);
const tableRow = (id) => $(`#main table.v2-table tbody tr[data-agent="${CSS.escape(id)}"]`);
const tableIds = () => $$("#main table.v2-table tbody tr[data-agent]").map((tr) => tr.dataset.agent);
const card = (id) => $(`#main article.or-agent-card[data-agent="${CSS.escape(id)}"]`);
const sub = () => $("#main .v2-head .v2-sub")?.textContent ?? "";
const reset = () => { forgetMachines(); _forgetLast(); };

window.harness = { H, ctx };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  try { localStorage.clear(); } catch { /* storage off */ }
  side().replaceChildren(); main().replaceChildren(); reset();
  let ctrl = new AbortController();
  const again = () => { ctrl.abort(); ctrl = new AbortController(); return ctrl.signal; };

  // 1. The tree: each other machine is a Location under this one, its agents under it, linking to their own page.
  await place.sidebar(side(), R("/agents"), fresh(), ctrl.signal);
  await until(() => !!sideRow("m:laptop:checker@team") && !!locRow("m:hosted-2"));
  check("this machine's agents are still listed", !!sideRow(LEAD));
  check("each other machine is a Location, by its name", locRow("m:laptop")?.querySelector(".or-tree-label b")?.textContent === "laptop" && locRow("m:hosted-2")?.querySelector(".or-tree-label b")?.textContent === "hosted-2",
    $$("#side .or-tree-row[data-key^='l:'] .or-tree-label b").map((b) => b.textContent).join("|"));
  // A machine this one's Core paired is reached through it, so it sits under this machine, never beside it as 'your computer'.
  const hereGroup = locRow("here")?.nextElementSibling;
  check("the other machines sit under this machine", !!hereGroup?.matches(".or-tree-group") && hereGroup.contains(locRow("m:laptop")) && hereGroup.contains(locRow("m:hosted-2")));
  check("its agents link to their own page", !!sideRow("m:laptop:builder@team") && !!sideRow("m:laptop:checker@team") && locRow("m:laptop")?.nextElementSibling?.contains(sideRow("m:laptop:builder@team")),
    $$("#side a.or-tree-item").map((a) => a.getAttribute("href")).join(" "));
  check("a machine counts its agents", locRow("m:laptop")?.querySelector(".or-tree-count")?.textContent === "3", locRow("m:laptop")?.textContent);
  check("All agents counts every machine's agents", $("#side [data-key='all'] .or-tree-count")?.textContent === "4", $("#side [data-key='all'] .or-tree-count")?.textContent);
  check("an agent's name with markup draws as text", !$$("#side img").some((i) => i.getAttribute("src") === "x") && side().textContent.includes(`odd${XSS}`));
  // Its row is its name, count and a dot; "not reachable" is its hover.
  check("an unreachable machine says so in the tree", !!locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title?.includes(LWORDS.notReachable) && !!locRow("m:hosted-2")?.querySelector(".or-dot.offline"), locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title);
  check("this machine's own agents come before the other machines", (() => { const all = $$("#side .or-tree-row"); return all.indexOf(sideRow(LEAD).closest(".or-tree-row")) < all.indexOf(locRow("m:laptop")); })());

  // A redraw (a route change, a tab switch) reuses each machine's read for KEEP_MS instead of reading every machine
  // again. A machine that couldn't be read isn't kept (hosted-2 here), so it's asked again; the list and the laptop aren't.
  const before1 = H.reads.length;
  await place.sidebar(side(), R(`/agents/${encodeURIComponent(LEAD)}?tab=term`), fresh(), ctrl.signal); await wait(50);
  const again1 = H.reads.slice(before1).filter((p) => p.startsWith("/api/places/machines/"));
  check("a redraw reuses the machines' reads: no list or laptop read again; the unreachable one is asked again", !again1.includes("/api/places/machines/") && !again1.includes("/api/places/machines/laptop/agents") && again1.includes("/api/places/machines/hosted-2/agents"), again1.join(" "));

  // 2. A refresh keeps the rows in place, with the new state, and rings the open agent.
  const b = sideRow("m:laptop:builder@team"); if (b) b.dataset.mark = "kept";
  H.agents.laptop.agents[0].activity = "needs-input"; forgetMachines();   // the harness changed what machines answer: a real page sees it within KEEP_MS
  await place.sidebar(side(), R(`/agents/${encodeURIComponent("m:laptop:builder@team")}`), fresh(), ctrl.signal);
  await until(() => !!sideRow("m:laptop:builder@team")?.querySelector(".or-dot.waiting"));
  check("a refresh shows another machine's agent's new state", !!b && !!sideRow("m:laptop:builder@team")?.querySelector(".or-dot.waiting"), sideRow("m:laptop:builder@team")?.innerHTML);
  check("the open agent is marked aria-current", sideRow("m:laptop:builder@team")?.getAttribute("aria-current") === "page");
  // Every new reader starts each machine from the last page's read, never 'still reading' again.
  check("a refresh keeps the row node", sideRow("m:laptop:builder@team") === b && b?.dataset.mark === "kept", sideRow("m:laptop:builder@team")?.outerHTML.slice(0, 160));
  delete H.agents.laptop.agents[0].activity; forgetMachines();
  // There's no Check again button any more: a machine that couldn't be read isn't kept, so the next page (a click anywhere) asks it again.
  H.agents["hosted-2"] = { machine: { id: "hosted-2", name: "hosted-2", page: "https://hosted-2.example.test" }, agents: [remote("hosted-2", "scout@lab", { activity: "working", lastActivity: new Date().toISOString() })] };
  await place.sidebar(side(), R("/agents"), fresh(), ctrl.signal);
  await until(() => !!sideRow("m:hosted-2:scout@lab"));
  check("an unreachable machine is read again on the next page, and lists its agents once it answers", !!sideRow("m:hosted-2:scout@lab") && !locRow("m:hosted-2")?.textContent.includes(LWORDS.notReachable), locRow("m:hosted-2")?.textContent);

  // 3. A slow machine never holds this machine's list or another machine's agents: in the tree and on the page.
  // A fresh start: the earlier pages are ended first (again()), so none of them writes its last answers back after reset() (a page starts each
  // machine it already read from that read, never 'still reading'), and hosted-2 is truly unread here.
  side().replaceChildren(); again(); reset(); H.slow = "hosted-2";
  const drawn = place.sidebar(side(), R("/agents"), fresh(), ctrl.signal);
  await until(() => !!sideRow("m:laptop:builder@team"));
  check("while one machine is slow, the tree draws the rest, and says it's still reading that one", !!sideRow(LEAD) && !!sideRow("m:laptop:builder@team") && !!locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title?.includes(LWORDS.stillReading), locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title);
  H.slow = null; H.release?.(); await drawn;
  await until(() => !!sideRow("m:hosted-2:scout@lab"));
  check("the slow machine lands in the tree when it answers", !!sideRow("m:hosted-2:scout@lab"));
  reset(); H.slow = "hosted-2";
  const tableSlow = place.main(main(), R(agentsLink({ view: "table" })), fresh(), again());
  await until(() => !!tableRow("m:laptop:builder@team"));
  check("while one machine is slow, Table already lists the other machines' agents", !!tableRow(LEAD) && !!tableRow("m:laptop:builder@team") && !tableRow("m:hosted-2:scout@lab"), tableIds().join(","));
  H.slow = null; H.release?.();
  await until(() => !!tableRow("m:hosted-2:scout@lab"));
  check("the slow machine lands in Table when it answers", !!tableRow("m:hosted-2:scout@lab"), tableIds().join(","));
  again(); await tableSlow;

  // 4. Every machine's agents on the Agents page (the old Everything and Wall are Table and Cards).
  reset();
  await place.main(main(), R(agentsLink({ view: "table" })), fresh(), again());
  await until(() => !!tableRow("m:hosted-2:scout@lab") && !!tableRow("m:laptop:checker@team"));
  check("Table lists every machine's agents, each with its machine", tableRow("m:laptop:builder@team")?.querySelector(".v2-where")?.textContent === "team · laptop" && tableRow(LEAD)?.querySelector(".v2-where")?.textContent === "team · harness"
    && tableRow("m:hosted-2:scout@lab")?.querySelector(".v2-where")?.textContent === "lab · hosted-2", tableIds().map((id) => `${id}=${tableRow(id)?.querySelector(".v2-where")?.textContent}`).join(" | "));
  check("another machine's agent links to its own page", tableRow("m:laptop:builder@team")?.querySelector("a.or-row-link")?.getAttribute("href") === ctx.href({ agent: "m:laptop:builder@team" }));
  check("its subtitle counts every machine's agents and every location", sub() === LWORDS.allSub(5, 3, 1), sub());
  check("markup in a remote agent's name draws as text in Table", !$$("#main img").some((i) => i.getAttribute("src") === "x") && !!tableRow(`m:laptop:odd${XSS}@team`)?.textContent.includes(`odd${XSS}`));
  // A machine's Location shows its agents only.
  await place.main(main(), R(agentsLink({ scope: scopeKey.rig("m:laptop", "team"), view: "table" })), fresh(), again());
  await until(() => tableIds().length > 0);
  check("a rig on another machine lists that machine's agents only", tableIds().length === 3 && tableIds().every((id) => id.startsWith("m:laptop:")), tableIds().join(","));
  // Cards: the same seat on two machines is two cards; a card says its machine; another machine's agent at a prompt leads, under Needs a look.
  H.agents.laptop.agents.push(remote("laptop", "lead@team"));
  H.agents["hosted-2"].agents.push(remote("hosted-2", "ops@lab", { activity: "needs-input", lastActivity: ago(5) })); reset();
  const latestAt = H.reads.length;
  const cardsDrawn = place.main(main(), R(agentsLink({ view: "cards" })), fresh(), again());
  await until(() => !!card("m:hosted-2:ops@lab") && !!card("m:laptop:lead@team"));
  check("Cards: the same seat on two machines is two cards", !!card(LEAD) && !!card("m:laptop:lead@team") && card(LEAD) !== card("m:laptop:lead@team"));
  check("Cards: another machine's card names its machine", card("m:laptop:builder@team")?.querySelector(".or-agent-card-meta")?.textContent === "Claude Code · team · laptop", card("m:laptop:builder@team")?.querySelector(".or-agent-card-meta")?.textContent);
  check("Cards: its name opens its own page", card("m:laptop:builder@team")?.querySelector("a.or-agent-card-name")?.getAttribute("href") === ctx.href({ agent: "m:laptop:builder@team" }));
  const firstSection = $("#main .v2-section");
  check("Cards: another machine's agent at a prompt comes first, under Needs a look", !!firstSection?.querySelector(".v2-look") && firstSection.querySelector("article.or-agent-card")?.dataset.agent === "m:hosted-2:ops@lab" && card("m:hosted-2:ops@lab").classList.contains("needs"), firstSection?.textContent);
  await wait(100);
  // What each agent last said is read for this machine's agents only: another machine's aren't this host's to read.
  const latest = H.reads.slice(latestAt).filter((p) => p.startsWith("/api/studio/agents/latest"));
  check("Cards: what agents say is read for this machine's agents only, never another machine's", latest.length > 0 && latest.every((p) => !decodeURIComponent(p).includes("m:")), latest.join(" "));
  again(); await cardsDrawn;
  const leftAt = H.reads.length; await wait(600);
  check("leaving the page stops every read, the machines' too", H.reads.length === leftAt, `${leftAt} -> ${H.reads.length}`);
  H.agents.laptop.agents.pop(); H.agents["hosted-2"].agents.pop();
  // Find: one flat list across machines, each seat with its machine. What the person typed stays as typed; only the match ignores case.
  reset(); side().replaceChildren();
  await place.sidebar(side(), R("/agents"), fresh(), again());
  await until(() => !!sideRow("m:laptop:builder@team"));
  const find = $("#v2find");
  if (find) { find.value = "Builder "; find.dispatchEvent(new Event("input", { bubbles: true })); }
  const found = $$("#side .or-tree a.or-tree-item");
  check("Find finds an agent on another machine, with its machine, and keeps what was typed", find?.value === "Builder " && found.length === 1 && found[0].getAttribute("href") === ctx.href({ agent: "m:laptop:builder@team" }) && found[0].querySelector(".or-tree-meta")?.textContent === "laptop",
    `${JSON.stringify(find?.value)} ${found.map((a) => a.textContent).join("|")}`);
  if (find) { find.value = ""; find.dispatchEvent(new Event("input", { bubbles: true })); }

  // 4b. A slow machine (it answered too slowly): its agents as last seen, and it reads slow, never not reachable or unreadable.
  { const keep = H.agents["hosted-2"];
    H.agents["hosted-2"] = { ...clone(keep), readAt: ago(90), slow: true, busy: { load: 6.5, cpu: 97 }, why: "hosted-2 is slow right now. These are its agents as last seen." }; reset();
    await place.sidebar(side(), R("/agents"), fresh(), again());
    await until(() => !!locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title?.includes(LWORDS.slow));
    check("a slow machine reads slow in the tree, never not reachable, and keeps its agents' rows", !!sideRow("m:hosted-2:scout@lab") && !!locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title?.includes(LWORDS.slow) && !locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title?.includes(LWORDS.notReachable), locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title);
    await place.main(main(), R(agentsLink({ scope: scopeKey.loc("m:hosted-2") })), fresh(), again());
    await until(() => !!$("#main [data-location]"));
    check("its Location page says it's slow, with its agents as of when, and why: busy", !!$("#main .or-notice.stale")?.textContent.startsWith("hosted-2 is slow right now. Showing its agents as of ") && !!$("#main .or-notice.stale")?.textContent.includes("It's busy: load 6.5 per CPU."), $("#main .or-notice.stale")?.textContent);
    // Its agents' own pages say the same: slow, with why, never "couldn't be reached".
    await place.main(main(), R(ctx.href({ agent: "m:hosted-2:scout@lab", tab: "about" })), fresh(), again());
    await until(() => !!$("#main .ahead2 [role=status]"));
    const line = $("#main .ahead2 [role=status]")?.textContent ?? "";
    check("a slow machine's agent page says it's slow, with its agents as of when and why, never couldn't be reached",
      line.startsWith("hosted-2 is slow right now. Showing its agents as of ") && line.includes("It's busy: load 6.5 per CPU.") && !line.includes("couldn't be reached"), line);
    H.agents["hosted-2"] = keep; reset(); }
  // 5. A machine shown as last seen: its agents keep their place, aren't counted as working, and say when they were seen.
  const live = H.agents["hosted-2"];
  H.agents["hosted-2"] = { ...clone(live), readAt: ago(90), why: MWORDS.lastSeen("hosted-2") }; reset();
  await place.sidebar(side(), R("/agents"), fresh(), again());
  await until(() => !!locRow("m:hosted-2")?.textContent.includes(LWORDS.notReachable));
  check("agents as last seen keep their rows; the machine reads not reachable", !!sideRow("m:hosted-2:scout@lab") && !!locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title?.includes(LWORDS.notReachable), locRow("m:hosted-2")?.querySelector(".or-tree-item")?.title);
  await place.main(main(), R(agentsLink({ view: "table" })), fresh(), again());
  await until(() => !!tableRow("m:hosted-2:scout@lab"));
  const seenState = tableRow("m:hosted-2:scout@lab")?.querySelector(".v2-state")?.textContent ?? "";
  check("a last-seen machine's agents say 'Last seen <time>', never a live state", /^Last seen \S/.test(seenState) && !seenState.includes("Working"), seenState);
  check("agents as last seen aren't counted as working", sub() === LWORDS.allSub(5, 3, 0) && $('#main [data-filter="working"] .or-chip-count')?.textContent === "0", sub());
  await place.main(main(), R(agentsLink({ scope: scopeKey.loc("m:hosted-2") })), fresh(), again());
  await until(() => !!$("#main [data-location]"));
  check("its Location page says it couldn't be read, and since when", /^Last seen \S/.test($("#main .v2-head .v2-sub")?.textContent ?? "") && !!$("#main .or-notice.stale")?.textContent.startsWith("Couldn't read hosted-2 at the last check. Showing what it had at "),
    `${$("#main .v2-head .v2-sub")?.textContent} / ${$("#main .or-notice")?.textContent}`);
  H.agents["hosted-2"] = live;   // not forgotten: a last-seen answer was never kept, so the next page reads it again
  await place.main(main(), R(agentsLink({ view: "table" })), fresh(), again());
  await until(() => !!tableRow("m:hosted-2:scout@lab")?.querySelector(".v2-state")?.textContent.startsWith("Working"));
  check("once it answers again, the next page shows it live", !!tableRow("m:hosted-2:scout@lab")?.querySelector(".v2-state")?.textContent.startsWith("Working") && sub() === LWORDS.allSub(5, 3, 1), `${tableRow("m:hosted-2:scout@lab")?.querySelector(".v2-state")?.textContent} / ${sub()}`);
  // An unreachable machine with nothing to show: its own page says why, never 'No agents'.
  H.agents["hosted-2"] = { machine: { id: "hosted-2", name: "hosted-2" }, agents: [], why: "hosted-2 couldn't be reached just now." }; reset();
  await place.main(main(), R(agentsLink({ scope: scopeKey.loc("m:hosted-2") })), fresh(), again());
  await until(() => !!$("#main [data-location]"));
  check("an unreachable machine's Location page says so", !!$("#main .or-notice.warn")?.textContent.includes("hosted-2 couldn't be reached just now."), main().textContent.slice(0, 300));
  // A machine whose rigs couldn't be read (the server's unreadRigs, with no why) and a home list that failed are said.
  const laptop = H.agents.laptop;
  H.agents.laptop = { machine: { id: "laptop", name: "laptop" }, agents: [], unreadRigs: ["research", "ops"] }; reset();
  await place.main(main(), R(agentsLink({ scope: scopeKey.loc("m:laptop") })), fresh(), again());
  await until(() => !!$("#main [data-location]") && main().textContent.includes("research, ops"));
  check("a machine whose rigs all failed names them, never 'No agents here yet.'", main().textContent.includes(LWORDS.rigsUnread(["research", "ops"])) && !main().textContent.includes(VWORDS.none), main().textContent.slice(0, 300));
  H.agents.laptop = laptop;
  const listed = H.machines; H.machines = { machines: [], why: MWORDS.listFailed }; reset(); side().replaceChildren();
  await place.sidebar(side(), R("/agents"), fresh(), ctrl.signal);
  await until(() => side().textContent.includes(MWORDS.listFailed));
  check("a failed machine list is said, with this machine's agents", side().textContent.includes(MWORDS.listFailed) && !!sideRow(LEAD), side().textContent.slice(0, 300));
  H.machines = listed; reset(); side().replaceChildren();
  H.agents["hosted-2"] = live; reset();

  // 6. 'Open in Herdr' is for this machine's terminals: its Location and its rigs offer it; another machine's never does.
  H.herdr = "desktop";
  await place.main(main(), R(agentsLink({ scope: scopeKey.loc("here") })), fresh(), again());
  const herdrBtn = () => $$("#main .v2-head button").find((x) => x.textContent === `${HERDR_LABEL} ↗`);
  await until(() => !!herdrBtn());
  check("on this computer's desktop, this machine's Location offers Open in Herdr", !!herdrBtn());
  herdrBtn()?.click(); await until(() => main().textContent.includes(HERDR_OPENED("harness")));
  check("it opens every rig here, and says so", JSON.stringify(H.posts.at(-1)) === "{}" && main().textContent.includes(HERDR_OPENED("harness")), JSON.stringify(H.posts));
  await place.main(main(), R(agentsLink({ scope: scopeKey.rig("here", "team") })), fresh(), again());
  const rigBtn = () => $$("#main .v2-head button").find((x) => x.textContent === `${HERDR_RIG_LABEL} ↗`);
  await until(() => !!rigBtn()); check("a rig's own button says it's the whole rig", rigBtn()?.getAttribute("aria-label") === "Open team in Herdr");
  rigBtn()?.click(); await until(() => main().textContent.includes(HERDR_OPENED_SOME("harness")));
  check("a rig here opens that rig only", JSON.stringify(H.posts.at(-1)) === JSON.stringify({ rig: "team" }) && main().textContent.includes(HERDR_OPENED_SOME("harness")), JSON.stringify(H.posts));
  await place.main(main(), R(agentsLink({ scope: scopeKey.loc("m:laptop") })), fresh(), again());
  await until(() => !!$("#main [data-location]")); await wait(100);
  check("another machine's Location offers no Open in Herdr", !!$('#main [data-location="m:laptop"]') && !herdrBtn() && !main().textContent.includes(HERDR_LABEL));
  await place.main(main(), R(agentsLink({ scope: scopeKey.rig("m:laptop", "team") })), fresh(), again());
  await until(() => tableIds().length > 0 || $$("#main article.or-agent-card").length > 0); await wait(100);
  check("nor does a rig on another machine", !main().textContent.includes(HERDR_LABEL) && !main().textContent.includes(HERDR_RIG_LABEL));
  H.herdr = "forwarded"; H.team = "/team/";
  await place.main(main(), R(agentsLink({ scope: scopeKey.loc("here") })), fresh(), again());
  const teamLink = () => $$("#main .v2-head a").find((a) => a.textContent === `${HERDR_LABEL} ↗`);
  await until(() => !!teamLink());
  check("through this host, this machine's Location links to Herdr's /team/ in a new tab", teamLink()?.getAttribute("href") === "/team/" && teamLink()?.getAttribute("target") === "_blank");
  // A rig's section offers nothing through /team/: a link can't open that one rig.
  await place.main(main(), R(agentsLink({ scope: scopeKey.rig("here", "team") })), fresh(), again());
  await until(() => tableIds().length > 0 || $$("#main article.or-agent-card").length > 0); await wait(150);
  check("through this host, a rig's section offers no Herdr link (it couldn't open just that rig)", !$$("#main a").some((a) => a.getAttribute("href") === "/team/"));
  H.herdr = null; H.team = null;

  // 7. No other machines: nothing extra at all.
  const keep = H.machines; H.machines = { machines: [] }; reset(); side().replaceChildren();
  await place.sidebar(side(), R("/agents"), fresh(), again());
  await until(() => !!sideRow(LEAD) && !sideRow("m:laptop:builder@team"));
  check("a one-machine Studio lists this machine alone, and Add a location", $$("#side .or-tree-row[data-key^='l:']").map((r) => r.dataset.key).join(",") === "l:here" && $('#side [data-key="add"] a')?.getAttribute("href") === ctx.href({ agent: "add-machine" }),
    $$("#side .or-tree-row[data-key^='l:']").map((r) => r.dataset.key).join(","));
  // An added machine's own page offers no 'Add a location' (machines are added from the account's Studio). The tree draws
  // 'Add a location' everywhere and no longer reads onMachinePage, so this checks the page as it is today:
  // an added machine's own page offers no 'Add a location'.
  globalThis.harnessOnMachinePage = true; reset(); side().replaceChildren();
  await place.sidebar(side(), R("/agents"), fresh(), ctrl.signal);
  await until(() => !!$("#side [data-key='all']"));
  check("an added machine's own page offers no 'Add a location'", !$('#side [data-key="add"]'), $('#side [data-key="add"]')?.outerHTML);
  globalThis.harnessOnMachinePage = false;
  H.machines = keep; reset();

  // 8. An agent on another machine: its state and About, its tabs as on this machine's agents, and the Ask card under Work.
  const page = (agent, tab = "") => R(ctx.href({ agent, ...(tab ? { tab } : {}) }));
  await place.main(main(), page("m:laptop:checker@team", "about"), fresh(), again());
  check("its page names it and its machine", main().querySelector(".ahead2 b")?.textContent === "checker" && $("#main [data-machine-sub]")?.textContent === "Codex · dev · laptop", $("#main [data-machine-sub]")?.textContent);
  check("its state, in the Agents pages' words", $("#main [data-machine-chip] [data-true-state]")?.textContent === "Stopped unexpectedly", $("#main [data-machine-chip]")?.textContent);
  const about = Object.fromEntries($$("#main table.tbl tr").map((tr) => [tr.cells[0]?.textContent, tr.cells[1]?.textContent]));
  check("About rows: machine, seat, app, model and the same state", about.Machine === "laptop" && about.Seat === "checker@team" && about.App === "Codex" && about.Model === "opus" && about.State === "Stopped unexpectedly", JSON.stringify(about));
  const tabs = $$("#main nav[data-machine-tabs] a");
  check("its tabs: Conversation, Terminal, Work, What it knows and About, each at its own address, About selected", tabs.map((a) => a.textContent).join("|") === `Conversation|${MTWORDS.terminal}|Work|What it knows|${MTWORDS.about}`
    && tabs.every((a) => a.getAttribute("href") === ctx.href({ agent: "m:laptop:checker@team", tab: a.dataset.tab })) && tabs.find((a) => a.getAttribute("aria-current") === "page")?.textContent === MTWORDS.about, tabs.map((a) => `${a.textContent}=${a.getAttribute("href")}`).join(" "));
  check("About says its terminal opens on laptop itself", main().textContent.includes(MWORDS.reach("laptop")));
  check("laptop has no page of its own: no sign-in link and no 'Open on laptop'", !main().querySelector("a[data-machine-page]") && !main().querySelector("a[data-open-there]"));
  // The Terminal tab is always there; where this Studio can't type into it, it says so with the exact step on that machine.
  await place.main(main(), page("m:laptop:checker@team", "term"), fresh(), again());
  await until(() => !!$("#main [data-term-gap]"));
  // The whole command, copy-ready, with one Copy button (never a sentence with commands inside it).
  check("Terminal: typing doesn't work from this Studio yet, with the one command to run and its Copy button", !!$("#main [data-term-gap]")?.textContent.startsWith(MWORDS.termGap("checker"))
    && $("#main [data-term-gap] [data-attach]")?.textContent === "ssh laptop -t 'tmux -L rig attach -t checker'"
    && $("#main [data-term-gap] [data-copy]")?.getAttribute("data-copy") === "ssh laptop -t 'tmux -L rig attach -t checker'", $("#main [data-term-gap]")?.textContent);
  // The Conversation tab: the same Conversation as a local agent's where both OpenRigs read it; here an older one: the gap line and the command.
  await place.main(main(), page("m:laptop:checker@team"), fresh(), again());
  await until(() => !!$("#main [data-conv-gap]"));
  check("Conversation: says its conversation doesn't show here yet, with the step", !!$("#main [data-conv-gap]")?.textContent.startsWith(MWORDS.convGap("checker", "laptop")) && !!$("#main [data-conv-gap] [data-attach]"), $("#main [data-conv-gap]")?.textContent);
  // A link too slow to answer the sessions read: its own words and Try again, never "doesn't show in this Studio yet".
  H.sessionsSlow = true;
  await place.main(main(), page("m:laptop:checker@team"), fresh(), again());
  await until(() => !!$("#main [data-conv-slow]"));
  check("Conversation: a slow link says so, with Try again, not the 'doesn't show here' line", $("#main [data-conv-slow] p")?.textContent === "That machine is too slow to answer just now. Trying again…"
    && $("#main [data-conv-again]")?.textContent === "Try again" && !$("#main [data-conv-gap]"), $("#main [data-conv-slot]")?.textContent);
  // Past the automatic tries the words say it stopped (never "Trying again…" with nothing coming); Try again starts the count over.
  for (let k = 0; k < 3; k++) { await place.main(main(), page("m:laptop:checker@team"), fresh(), again()); await until(() => !!$("#main [data-conv-slow]")); }
  check("Conversation: past its tries, a slow link says it stopped, with Try again", $("#main [data-conv-slow] p")?.textContent === MWORDS.convSlowStopped("laptop"), $("#main [data-conv-slow] p")?.textContent);
  $("#main [data-conv-again]")?.click();
  await place.main(main(), page("m:laptop:checker@team"), fresh(), again()); await until(() => !!$("#main [data-conv-slow]"));
  check("Conversation: Try again starts the tries over", $("#main [data-conv-slow] p")?.textContent === "That machine is too slow to answer just now. Trying again…", $("#main [data-conv-slow] p")?.textContent);
  // This page can't reach its own Studio (api's status 0): tried the same way, in api's own words; past the tries it keeps them, never
  // saying the other machine is slow.
  H.sessionsSlow = false; H.sessionsOut = true;
  for (let k = 0; k < 5; k++) { await place.main(main(), page("m:laptop:checker@team"), fresh(), again()); await until(() => !!$("#main [data-conv-slow]")); }
  check("Conversation: this Studio out of reach is tried in its own words, and past the tries keeps them (never blames that machine)", $("#main [data-conv-slow] p")?.textContent === "This machine isn't answering." && !$("#main [data-conv-gap]"), $("#main [data-conv-slow] p")?.textContent);
  $("#main [data-conv-again]")?.click(); H.sessionsOut = false;
  // A machine that can serve the conversation but whose read failed (supported: true): its own reason with Try again, never the gap line.
  H.sessionsFailed = true;
  await place.main(main(), page("m:laptop:checker@team"), fresh(), again()); await until(() => !!$("#main [data-conv-slow]"));
  check("Conversation: a read that failed on a machine that can serve it says its reason, with Try again, not 'doesn't show here'",
    $("#main [data-conv-slow] p")?.textContent === "This agent's earlier sessions couldn't be read." && !!$("#main [data-conv-again]") && !$("#main [data-conv-gap]"), $("#main [data-conv-slot]")?.textContent);
  $("#main [data-conv-again]")?.click(); H.sessionsFailed = false;
  H.sessionsSlow = false;
  await place.main(main(), page("m:laptop:checker@team"), fresh(), again());
  await until(() => !!$("#main [data-conv-gap]"));
  check("Conversation: no separate Talk form (one Conversation for every agent)", !$("#main form[data-seat-talk]") && tabs.length === 5 && $("#main nav[data-machine-tabs] a[aria-current='page']")?.dataset.tab === "conv");
  // Work: its queue there, what it needs from you, and Ask; the one text box is the Ask card's (the old 'ask your lead' is gone).
  await place.main(main(), page("m:laptop:checker@team", "work"), fresh(), again());
  await until(() => !!$("#main [data-seat-ask-pointer]"));
  // One place to write. Work has no text box of its own; it points to the chat box's "Send as a queue request".
  check("Work: no text box; a pointer to Conversation's 'Send as a queue request'", $$("#main textarea").length === 0 && $("#main [data-seat-ask-pointer]")?.textContent.includes(SWORDS.askInConversation("checker"))
    && $("#main [data-seat-ask-pointer] a")?.getAttribute("href")?.includes("tab=conv") && !main().textContent.includes(MWORDS.work("lead")), $("#main [data-seat-work-slot]")?.textContent.slice(0, 300));
  check("Work: what it needs from you, from Needs you", $("#main [data-seat-items]")?.textContent.includes(SWORDS.none("checker")), $("#main [data-seat-items]")?.textContent);
  // A machine with its own page: a link to sign its agents in, and its Restart and Remove are on that page ('Open on <machine> ↗').
  await place.main(main(), page("m:hosted-2:scout@lab", "about"), fresh(), again());
  check("an agent on a machine with its own page links there to sign it in", main().querySelector("a[data-machine-page]")?.getAttribute("href") === "https://hosted-2.example.test" && main().querySelector("a[data-machine-page]")?.textContent === `${MWORDS.signIn("hosted-2")} ↗`);
  check("its Restart and Remove are on its own page: 'Open on hosted-2 ↗' to its About there", main().querySelector("a[data-open-there]")?.getAttribute("href") === "https://hosted-2.example.test/agents/scout%40lab?tab=about" && main().querySelector("a[data-open-there]")?.textContent === "Open on hosted-2 ↗", main().querySelector("a[data-open-there]")?.getAttribute("href"));
  await place.main(main(), page("m:laptop:gone@team"), fresh(), again());
  check("an agent no longer there says so", main().textContent.includes(MWORDS.notHere("laptop")), main().textContent);
  await place.main(main(), page("m:nowhere:x@y"), fresh(), again());
  check("an unknown machine says so", main().textContent.includes(MWORDS.noMachine), main().textContent);
  await place.main(main(), page(`m:laptop:odd${XSS}@team`, "about"), fresh(), again());
  check("markup in a remote agent's name draws as text", !$$("#main img").some((i) => i.getAttribute("src") === "x") && main().textContent.includes(`odd${XSS}`), main().textContent.slice(0, 200));

  // 9. Add a location: three ways in this order. Connect a computer you run is this Studio's own step where it can do it (the person's own
  // Tailscale devices, each with Link; one already added says so; every page without a list gives a next step); else openrig.ai's.
  const chooser = async () => { await place.main(main(), R(ctx.href({ agent: "add-machine" })), fresh(), again()); await until(() => !!$("#main [data-add-choices][data-ready]")); };
  const choice = (k) => $(`#main [data-add-choice="${k}"]`), choiceLink = (k) => choice(k)?.querySelector("a.or-row-link");
  await chooser();
  check("Add a location: its title and lede", $("#main [data-add-location] .v2-title")?.textContent === VWORDS.addTitle && $("#main [data-add-location] .v2-sub")?.textContent === VWORDS.addLede);
  check("the owner: three ways, in order", $$("#main [data-add-choice]").map((r) => r.dataset.addChoice).join(",") === "computer,chat,hosted", $$("#main [data-add-choice]").map((r) => r.dataset.addChoice).join(","));
  check("Connect a computer you run opens this Studio's own step, in this tab", choiceLink("computer")?.getAttribute("href") === ctx.href({ agent: "add-machine", tab: "computer" }) && !choiceLink("computer")?.getAttribute("target")
    && choiceLink("computer")?.textContent === VWORDS.addComputer && !!choice("computer")?.textContent.includes(VWORDS.addComputerWhat), choice("computer")?.outerHTML);
  check("no network: openrig.ai's ways are said, never a broken link", !choiceLink("chat") && !choiceLink("hosted") && !!$("#main [data-add-no-network]")?.textContent.includes(VWORDS.addNoNetwork));
  ctx.cloud = { site: "https://openrig.ai", net: "net-9" };
  await chooser();
  const back = `&back=${encodeURIComponent(location.origin + location.pathname + location.search)}`;
  check("a chat app and a Hosted machine open openrig.ai in a new tab, with the way back (this harness is on loopback)", choiceLink("chat")?.getAttribute("href") === `https://openrig.ai/account?n=net-9&connect=add${back}`
    && choiceLink("hosted")?.getAttribute("href") === `https://openrig.ai/account/add-machines?n=net-9${back}` && ["chat", "hosted"].every((k) => choiceLink(k)?.getAttribute("target") === "_blank" && choiceLink(k)?.getAttribute("rel") === "noopener")
    && choiceLink("chat")?.textContent === VWORDS.addChat && choiceLink("hosted")?.textContent === VWORDS.addHosted && !$("#main [data-add-no-network]"), `${choiceLink("chat")?.getAttribute("href")} ${choiceLink("hosted")?.getAttribute("href")}`);
  check("no orange button on the chooser", !$("#main [data-add-choices] .or-btn:not(.ghost), #main [data-add-choices] .btn:not(.ghost)"));
  // This machine's OpenRig isn't answering, so who may add can't be read: one line for everyone, the three ways, and no claim about who may add.
  H.linkDown = true;
  const downLine = () => $("#main [data-not-answering]"), downSame = () => downLine()?.textContent === `${VWORDS.notAnswering("harness")}, or ${VWORDS.addFromSite}`
    && downLine()?.querySelector("a")?.getAttribute("href") === `https://openrig.ai/account?n=net-9&connect=rig${back}` && downLine()?.querySelector("a")?.getAttribute("target") === "_blank"
    && $$("#main [data-add-choice]").map((r) => r.dataset.addChoice).join(",") === "computer,chat,hosted" && choiceLink("computer")?.getAttribute("href") === `https://openrig.ai/account?n=net-9&connect=rig${back}`
    && choiceLink("computer")?.textContent === VWORDS.addComputer && !/Only /.test(main().textContent) && !$("#main [data-not-owner]");
  for (const owner of [true, false]) {
    H.owner = owner;
    await chooser();
    check(`isn't answering (${owner ? "the owner" : "not the owner"}): the same line and the three ways, with openrig.ai's way in, and no 'Only'`, downSame(), main().textContent);
  }
  H.linkDown = false;
  H.owner = false;
  await chooser();
  check("someone who isn't the owner gets the same three ways, and no 'Only' line", $$("#main [data-add-choice]").map((r) => r.dataset.addChoice).join(",") === "computer,chat,hosted" && !$("#main [data-not-owner]") && !/Only /.test(main().textContent), main().textContent);
  H.owner = true; ctx.cloud = null;
  const addPage = async () => { await place.main(main(), R(ctx.href({ agent: "add-machine", tab: "computer" })), fresh(), again()); await until(() => !!$("#main [data-own-rig]")?.textContent.trim()); };
  await addPage();
  check("Connect a computer you run: its step, back to Add a location, and Your own rig", $("#main [data-add-computer] .v2-title")?.textContent === VWORDS.addComputer
    && $("#main [data-add-computer] .or-crumbs a")?.getAttribute("href") === ctx.href({ agent: "add-machine" }) && !!$("#main [data-own-rig] [data-add-own]")?.textContent.startsWith(MWORDS.addWhat) && !$("#main [data-own-rig] h2"), $("#main [data-add-computer]")?.textContent);
  const row = (n) => $$("#main tr[data-peer]").find((r) => r.dataset.peer === n);
  const peerOrder = $$("#main tr[data-peer]").map((r) => r.dataset.peer).join(",");
  check("its devices, online first", peerOrder === "laptop,mac<b>x</b>,phone,station-b", peerOrder);
  check("a device already added says Added, with no Link (laptop is in the list)", !!row("laptop")?.textContent.includes(MWORDS.added) && !row("laptop").querySelector("[data-link-peer]"), row("laptop")?.textContent);
  check("a device not added yet has Link; an offline one says Offline", row("station-b")?.querySelector("[data-link-peer]")?.textContent === KWORDS.linkPeer && row("station-b").textContent.includes(MWORDS.offline) && !!row("mac<b>x</b>")?.querySelector("[data-link-peer]") && !row("mac<b>x</b>").textContent.includes(MWORDS.offline),
    row("station-b")?.textContent);
  check("a device with no Tailscale name can't be added from here", !!row("phone")?.textContent.includes(MWORDS.noDns) && !row("phone").querySelector("[data-link-peer]"));
  check("a device name with markup draws as text", !$("#main tr b b") && main().textContent.includes("mac<b>x</b>"));
  check("any address can be linked too (Core's own pairing)", !!$("#main [data-own-rig]")?.textContent.includes(KWORDS.linkWhat));
  H.owner = false;
  await addPage();
  check("someone who isn't the owner links machines too: Link, and no 'Only' line", !$("#main [data-not-owner]") && !!row("station-b")?.querySelector("[data-link-peer]") && !/Only /.test(main().textContent), main().textContent);
  H.owner = true;
  const own = () => $("#main [data-own-rig]")?.textContent ?? "";
  // Anything short of Studio's own tailnet listing devices: the guide, which leads with linking by Tailscale name.
  for (const ts of [{ state: "connected", managedHere: false }, { state: "signed_out" }, { state: "not_set_up" }, { ok: false, status: 404 }, { state: "connected", managedHere: true, peers: [] }]) {
    H.ts = ts;
    await addPage();
    check(`the guide leads: ${JSON.stringify(ts)}`, !!$("#main [data-ts-route]") && !!$("#main [data-own-rig] [data-link-form]") && !$("#main [data-not-owner]"), own());
  }
  // With no lead, the owner still links a computer here: never told only the owner can.
  const lead = ctx.lead; ctx.lead = null;
  await addPage();
  check("no lead: the owner links it here, never 'Only the owner' or 'ask your lead'", !!$("#main [data-own-rig] [data-link-form]") && !/Only the owner/.test(own()) && !$("#main [data-or-lead]") && !/ask your lead/i.test(own()), own());
  ctx.lead = lead;

  // Smaller cards hide their links, but a seat that can be restarted keeps its Restart, however it stopped.
  const seat = H.roster[0], roster = H.roster;
  H.roster = [seat, { ...seat, id: "rests@team", name: "rests", state: "stopped" }, { ...seat, id: "crashed@team", name: "crashed", state: "detached" }]; reset();
  await place.main(main(), R("/agents?view=cards&size=smaller"), fresh(), again()); await until(() => !!card("rests@team"));
  const shown = (id, sel) => !!card(id)?.querySelector(sel)?.getClientRects().length;
  check("Smaller cards: Restart shows on a stopped seat and on one that stopped unexpectedly", shown("rests@team", "[data-restart]") && shown("crashed@team", "[data-restart]"));
  check("Smaller cards: a running seat's links stay hidden", !!card(LEAD)?.querySelector(".or-agent-card-links a") && !shown(LEAD, ".or-agent-card-links a"));
  H.roster = roster; store.delete("size");

  again(); main().replaceChildren(); side().replaceChildren(); reset();
  return out;
};
window.harnessReady = true;
