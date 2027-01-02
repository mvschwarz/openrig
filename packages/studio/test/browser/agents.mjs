// The Agents place drawn with lit-html: the sidebar's kit tree, the Cards and Table views (the old Wall
// and Everything), an agent's page and its tabs, against a fake ctx whose reads the test controls. A refresh is the shell calling sidebar()
// again on the same element, with a fresh reader each time (the shell's cache.reader()), so a read answers anew.
import place, { CONV_PLAIN_MS, ADDING } from "/web/places/agents/index.mjs";
import { RWORDS, _forgetRestarts } from "/web/places/agents/agent-page.mjs";
import { clockWords, dayClock } from "/web/shell/times.mjs";

const XSS = "<img src=x onerror=alert(1)>";
const clone = (v) => JSON.parse(JSON.stringify(v));
const agent = (name, rig, extra = {}) => ({ id: `${name}@${rig}`, name, rig, app: "claude-code", state: "running", pod: "dev", capabilities: { conversation: true, work: true }, ...extra });
const LEAD = "lead@team";
const H = {
  roster: [agent("lead", "team"), agent("builder", "team", { state: "working" }), agent("checker", "team", { app: "codex" }), agent(`odd${XSS}`, "team")],
  latest: {}, reads: [],
};
const store = new Map();
const ctx = {
  workspace: "harness", lead: LEAD, went: [],
  has: (cap) => cap !== "network" && !(cap === "onMachinePage" && !globalThis.harnessOnMachinePage),   // no network on this Studio: the Network section isn't drawn or read
  href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` : t.item ? `/work/item/${t.item}` : "/"),
  go: (to) => ctx.went.push(to), refreshSidebar: async () => {}, live: () => { ctx.lives = (ctx.lives ?? 0) + 1; },
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, init = {}) => {
    H.reads.push(path);
    if (path === "/api/studio/agents") {
      if (H.rosterHold) await H.rosterHold;
      return H.rosterWhy ? { ok: false, why: H.rosterWhy } : { ok: true, canSend: true, agents: clone(H.roster) };
    }
    // The machines place as a one-machine Studio answers it (server/places/machines.mjs: { machines: [] }). Its catch-all below has no
    // machines array, which Everything rightly reads as a list that failed and says so in an extra row.
    if (path === "/api/places/machines/") return { machines: [] };
    if (path.startsWith("/api/studio/agents/latest")) {
      const ids = decodeURIComponent(new URL(path, location.href).searchParams.get("ids") ?? "").split(",").filter(Boolean);
      return { ok: true, canSend: true, agents: ids.map((id) => ({ id, state: H.roster.find((a) => a.id === id)?.state, ...(H.activity?.[id] !== undefined ? { activity: H.activity[id] } : {}), chat: H.latest[id] ? { changed: true, cursor: "c1", messages: clone(H.latest[id]) } : H.cursors?.[id] ? { changed: false, cursor: H.cursors[id] } : { changed: false } })) };
    }
    // Restart/Remove answers as the real ctx.api hands them over (web/shell/api.mjs keeps only status, kind, why from an
    // HTTP error), queued per test; their bodies are kept in H.writes.
    // A Restart can be held open (H.restartGate, a promise the test resolves) to stand for Core's seconds-long stop and launch.
    // Restart's forecast (its rig launch plan) can be held open too (H.planHold); it answers no plan, as before.
    if (/\/restart-plan$/.test(path)) { await H.planHold; return { ok: true, items: [] }; }
    if (/\/restart$/.test(path)) { (H.writes ??= []).push({ path, body: clone(init?.body ?? null) }); await H.restartGate; return clone(H.restartAnswers?.shift() ?? { ok: true }); }
    if (/\/(restart|remove)$/.test(path)) { (H.writes ??= []).push({ path, body: clone(init?.body ?? null) }); return clone(H.removeAnswers?.shift() ?? { ok: true }); }
    if (path.includes("/conversation")) return { ok: true, canSend: true, messages: clone(H.conv ?? []) };
    // Needs you's served read, for the agent page's inline asks; an answer is recorded in H.answers.
    if (path === "/api/places/needs/items") return { viewKey: "maya", items: clone(H.needs ?? []) };
    if (path === "/api/places/needs/answer") { (H.answers ??= []).push(clone(init?.body ?? null)); if (H.answerClearsNeeds) H.needs = H.needs.filter((i) => i.id !== init?.body?.id); return { ok: true, outcome: "recorded" }; }
    return { ok: true, items: [] };
  },
};
const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const side = () => $("#side"), main = () => $("#main");
const sideRow = (id) => $$("#side .or-tree a.or-tree-item").find((a) => a.getAttribute("href") === ctx.href({ agent: id }));
// One reader per render, as the shell gives: the Agents page shares its reads per reader (views.mjs dataOf).
const fresh = () => ({ ...ctx, api: (...a) => ctx.api(...a) });

window.harness = { H, ctx };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  try { localStorage.clear(); } catch { /* storage off */ }
  side().replaceChildren(); main().replaceChildren();
  let ctrl = new AbortController();

  // 1. The sidebar: the kit's tree, every agent under its location, rig and pod; search first.
  await place.sidebar(side(), { agent: "", tab: "conv" }, fresh(), ctrl.signal);
  for (let t = 0; t < 2000 && !sideRow("checker@team"); t += 50) await wait(50);
  check("the tree lists every agent", H.roster.every((a) => sideRow(a.id)), $$("#side a.or-tree-item").length);
  check("the lead is pinned", $$("#side .or-tree-head").some((h) => h.textContent === "Pinned") && !!$(`#side [data-key="a:${LEAD}"]`));
  check("All agents counts every agent", $("#side [data-key='all'] .or-tree-count")?.textContent === String(H.roster.length), $("#side [data-key='all'] .or-tree-count")?.textContent);
  check("an agent's name with markup draws as text", !$("#side img[src='x']") && side().textContent.includes(XSS));
  check("no network location on a Studio without the network", !$("#side [data-key='l:chat']") && !H.reads.includes("/api/studio/network"));
  check("search comes first in the sidebar", !!side().querySelector(".v2-side")?.firstElementChild?.matches("label.or-search"));

  // 2. A refresh updates the rows in place: the same nodes, the new state, the open agent ringed.
  const builder = sideRow("builder@team"); builder.dataset.mark = "kept";
  H.roster = H.roster.map((a) => (a.id === "builder@team" ? { ...a, about: { activity: "needs-input" } } : a));
  await place.sidebar(side(), { agent: "builder@team", tab: "conv" }, fresh(), ctrl.signal);
  for (let t = 0; t < 2000 && !$(".or-dot.waiting", sideRow("builder@team")); t += 50) await wait(50);
  check("a refresh keeps the row nodes", sideRow("builder@team") === builder && builder.dataset.mark === "kept");
  check("a refresh shows the new state", !!$(".or-dot.waiting", builder), $(".or-dot", builder)?.className);
  check("the current agent is marked aria-current", builder.getAttribute("aria-current") === "page");

  // 3. Search: one flat list that survives a redraw.
  const many = Array.from({ length: 30 }, (_, i) => agent(`seat${String(i).padStart(2, "0")}`, i < 15 ? "team" : "other"));
  H.roster = [...H.roster, ...many];
  await place.sidebar(side(), { agent: "", tab: "conv" }, fresh(), ctrl.signal);
  const find = $("#v2find");
  check("Find an agent, rig or location is there", !!find);
  if (find) {
    find.value = "seat07"; find.dispatchEvent(new Event("input", { bubbles: true }));
    const shown = () => $$("#side .or-tree a.or-tree-item").map((a) => a.textContent.trim());
    check("Find narrows the rows", shown().length === 1 && shown()[0].includes("seat07"), shown().join("|"));
    await place.sidebar(side(), { agent: "", tab: "conv" }, fresh(), ctrl.signal);
    check("the search survives a redraw", $("#v2find").value === "seat07" && shown().length === 1, `${$("#v2find").value} ${shown().length}`);
    $("#v2find").value = ""; $("#v2find").dispatchEvent(new Event("input", { bubbles: true }));
  }
  H.roster = H.roster.slice(0, 4).map((a) => ({ ...a, about: {} }));

  // 4. Cards (the old Wall) and Table (the old Everything), then an agent's page with its tabs.
  H.latest = { "builder@team": [{ from: "agent", text: `## Merging the **branch** now ${XSS}\nsecond line`, at: new Date().toISOString() }, { from: "me", text: "ok", at: new Date().toISOString() }] };
  const before4 = H.reads.length;
  const cardsDrawn = place.main(main(), { agent: "", in: "", view: "cards", size: "" }, fresh(), ctrl.signal);
  const says = (id) => $(`#main article.or-agent-card[data-agent="${id}"] .or-agent-card-says`)?.textContent ?? "";
  for (let t = 0; t < 3000 && !says("builder@team"); t += 100) await wait(100);
  check("Cards has a card per agent", $$("#main article.or-agent-card").length === H.roster.length, $$("#main article.or-agent-card").length);
  check("a card shows what its agent last said, one plain line, as text", says("builder@team") === `Merging the branch now ${XSS}` && !$("#main img[src='x']"), says("builder@team"));
  const latestReads = H.reads.slice(before4).filter((p) => p.startsWith("/api/studio/agents/latest"));
  check("one latest read for the agents shown, not a poll per card", latestReads.length === 1 && H.roster.every((a) => decodeURIComponent(latestReads[0]).includes(a.id)), latestReads.join(" "));
  check("an agent that said nothing shows no line", says("checker@team") === "");
  // A seat that introduces itself by its address after a real reply keeps the real reply on its card (Claude writes "I’m").
  H.latest = { "lead@team": [{ from: "agent", text: "The pottery page is in Apps.", at: new Date().toISOString() }, { from: "agent", text: "I’m lead@team, the lead of the \\\nGeneral team.", at: new Date().toISOString() }] };
  await place.main(main(), { agent: "", in: "", view: "cards", size: "" }, fresh(), new AbortController().signal);
  for (let t = 0; t < 3000 && !says("lead@team"); t += 100) await wait(100);
  check("a self-introduction after a real reply: the card keeps the real reply", says("lead@team") === "The pottery page is in Apps.", says("lead@team"));
  H.latest = {};
  ctrl.abort(); ctrl = new AbortController(); await cardsDrawn;
  const afterLeave = H.reads.length; await wait(800);
  check("leaving the page stops its reads", H.reads.length === afterLeave, `${afterLeave} -> ${H.reads.length}`);
  const tableDrawn = place.main(main(), { agent: "", in: "", view: "table", size: "" }, fresh(), ctrl.signal);
  for (let t = 0; t < 2000 && !$("#main table.v2-table tbody tr"); t += 50) await wait(50);
  check("Table has a row per agent, each row one link, no menus", $$("#main table.v2-table tbody tr[data-agent]").length === H.roster.length
    && $$("#main table.v2-table a.or-row-link").length === H.roster.length && !$("#main table.v2-table details, #main table.v2-table button"));
  ctrl.abort(); ctrl = new AbortController(); await tableDrawn;
  await place.main(main(), { agent: "checker@team", tab: "about" }, ctx, ctrl.signal);
  // The kit's tabs, links to their own addresses (aria-current="page").
  const tabs = $$("#main nav.or-tabs.v2a-tabs a");
  check("an agent's tabs follow its capabilities", tabs.map((t) => t.textContent).join("|") === "Conversation|Work|What it knows|What it was told|About",   // "What it knows" and "What it was told" show for every local agent
 tabs.map((t) => t.textContent).join("|"));
  check("the About tab is selected and draws its rows", tabs.find((t) => t.getAttribute("aria-current") === "page")?.textContent === "About" && $$("#main .or-kv.lined dt").length > 3);
  // About: two columns of label and value (who it is; its state), only the rows Studio knows; no explainer; no folder link without one.
  const cards = $$("#main [data-about-card]").map((c) => c.getAttribute("data-about-card"));
  check("v2: About is two columns (who it is; its state)", cards.join(",") === "who,state", cards.join(","));
  const labels = $$("#main [data-about-card] dt").map((t) => t.textContent).join("|");
  check("v2: the rows are the designed ones, only those Studio knows", labels === "Role|Rig|Location|Runs on|Kind|Answers to|State|Network", labels);   // Kind: the kit's word for its app
  check("no explainer paragraph, and no folder link without a folder Files can open", !main().textContent.includes("What OpenRig knows about") && !$("#main [data-open-folder]"));
  const pin = $("#pin");
  check("an unpinned agent offers Pin", pin?.textContent.trim() === "Pin" && pin.getAttribute("aria-pressed") === "false");
  pin?.click();
  check("Pin keeps the pin and redraws", JSON.stringify(JSON.parse(localStorage.getItem("studio:harness:agents:pins") ?? "[]")).includes("checker@team") && ctx.went.length === 1, localStorage.getItem("studio:harness:agents:pins"));
  try { localStorage.clear(); } catch { /* storage off */ }
  ctrl.abort(); ctrl = new AbortController();
  // An address the roster doesn't list (yet: a rig that just started is listed once the roster reads it again) says Studio is adding it
  // and reads the roster again, fresh, until it's listed (then this address is drawn again) or the wait is up (then it says it isn't
  // listed). Leaving the page stops the reads. The wait is shortened here.
  const addingWas = { ...ADDING };
  Object.assign(ADDING, { waitMs: 400, pollMs: 50 });
  let reads = H.reads.length;
  const livesBefore = ctx.lives ?? 0;
  await place.main(main(), { agent: "nobody@team", tab: "conv" }, ctx, ctrl.signal);
  check("an agent the roster doesn't list yet: Studio is adding it, and doesn't say it isn't listed",
    main().textContent.includes("Studio is adding this agent…") && !main().textContent.includes("doesn't list"), main().textContent);
  // The page keeps itself current, so the shell never redraws it: a soft redraw would start its minute again.
  check("the adding page keeps itself current: the shell doesn't redraw it", (ctx.lives ?? 0) > livesBefore, String(ctx.lives));
  await wait(650);
  check("it read the roster again while it waited", H.reads.slice(reads).filter((p) => p === "/api/studio/agents").length >= 3, H.reads.slice(reads).join(","));
  check("an agent that isn't here says so once the wait is up", main().textContent.includes("This Studio doesn't list this agent.")
    && !main().textContent.includes("Studio is adding"), main().textContent);
  ctrl.abort(); ctrl = new AbortController();
  const went = ctx.went.length;
  await place.main(main(), { agent: "late@team", tab: "conv" }, ctx, ctrl.signal);
  H.roster = [...H.roster, agent("late", "team")];
  await wait(250);
  check("an agent listed a moment later: its address is drawn again, once", ctx.went.length === went + 1
    && ctx.went[went] === location.pathname + location.search, JSON.stringify(ctx.went.slice(went)));
  H.roster = H.roster.filter((x) => x.id !== "late@team");
  ctrl.abort(); ctrl = new AbortController();
  await place.main(main(), { agent: "nobody@team", tab: "conv" }, ctx, ctrl.signal);
  ctrl.abort(); ctrl = new AbortController();
  reads = H.reads.length;
  await wait(250);
  check("leaving the page stops its reads", !H.reads.slice(reads).includes("/api/studio/agents"), H.reads.slice(reads).join(","));
  // While the roster can't be read, the page says why, as it checks and once the wait is up, never "doesn't list".
  H.rosterWhy = "Studio couldn't read the agents just now.";
  ctrl.abort(); ctrl = new AbortController();
  await place.main(main(), { agent: "nobody@team", tab: "conv" }, ctx, ctrl.signal);
  check("an unreadable roster says why while it checks", main().textContent.includes(H.rosterWhy) && !main().textContent.includes("doesn't list"), main().textContent);
  await wait(650);
  check("and still says why once the wait is up", main().textContent.includes(H.rosterWhy) && !main().textContent.includes("doesn't list"), main().textContent);
  delete H.rosterWhy;
  ctrl.abort(); ctrl = new AbortController();
  // A roster read still pending at the wait's end doesn't hold the page: it says so on time, and an answer that arrives later
  // neither draws again nor moves the page.
  let release = () => {};
  const wentSlow = ctx.went.length;
  await place.main(main(), { agent: "slow@team", tab: "conv" }, ctx, ctrl.signal);
  // Its first read answered (the page is drawn); the next one, the first poll, doesn't until released.
  H.rosterHold = new Promise((resolve) => { release = resolve; });
  await wait(650);
  check("a read still pending at the wait's end: the page says the agent isn't listed, on time", main().textContent.includes("This Studio doesn't list this agent.")
    && !main().textContent.includes("Studio is adding"), main().textContent);
  H.roster = [...H.roster, agent("slow", "team")];
  release(); delete H.rosterHold;
  await wait(150);
  check("and its late answer doesn't draw again or move the page", ctx.went.length === wentSlow && main().textContent.includes("This Studio doesn't list this agent."),
    JSON.stringify(ctx.went.slice(wentSlow)));
  H.roster = H.roster.filter((x) => x.id !== "slow@team");
  ctrl.abort(); ctrl = new AbortController();
  Object.assign(ADDING, addingWas);
  // The agent page's header (agent-page.mjs): Core's true state, the subline, Now, Pop out.
  ctrl.abort(); ctrl = new AbortController();
  const asker = agent("asker", "team", { capabilities: { conversation: true, work: true, terminal: true }, about: { logicalId: "dev.asker", rigName: "team", runtime: "claude-code", activity: "needs-input", needsInput: "permission_prompt", folder: { root: "work", path: "rigs/team" } } });
  H.roster = [...H.roster, asker];
  H.latest = { "asker@team": [{ from: "agent", text: "Running the **migration** on staging\nmore", at: new Date().toISOString() }] };
  // Its open question to the person (Needs you's item), and another agent's, which this page doesn't show.
  const askItem = (id, from) => ({ id, title: "Ship it?", from: { kind: "agent", address: from, name: from.split("@")[0] }, open: true, layer: "current", revision: "r1",
    ask: { questions: [{ id: "q1", question: `Ship the migration${XSS}?`, options: [{ id: "yes", label: "Ship it", recommended: true }, { id: "no", label: "Not yet" }] }], answers: {} } });
  H.needs = [askItem("qitem-20261123130000-aaaaaaaa", "asker@team"), askItem("qitem-20261123130001-bbbbbbbb", "builder@team")];
  H.conv = [{ from: "agent", text: Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n"), at: new Date().toISOString() }, { from: "agent", text: "short", at: new Date().toISOString() }];
  await place.main(main(), { agent: "asker@team", tab: "conv" }, ctx, ctrl.signal);
  for (let t = 0; t < 3000 && !($("#main [data-now]") && $("#main [data-inline-ask]")); t += 100) await wait(100);
  const ia = $$("#main [data-inline-ask]");
  check("the Conversation shows its open question to you inline, as text, with its buttons; nobody else's", ia.length === 1 && ia[0].textContent.includes("ASKING YOU · ALSO IN NEEDS YOU") && ia[0].textContent.includes(`Ship the migration${XSS}?`) && !$("#main img[src='x']") && $$("#main [data-inline-choice]").length === 2, ia.map((x) => x.textContent).join(" | "));
  $('#main [data-inline-choice="yes"]')?.click();
  for (let t = 0; t < 2000 && !$("#main [data-inline-said]"); t += 100) await wait(100);
  check("an inline answer goes through Needs you's route with the revision it was drawn at, and says so", JSON.stringify(H.answers?.at(-1)?.choices) === JSON.stringify({ q1: "yes" }) && H.answers.at(-1).revision === "r1" && /^op-[0-9a-f]{24}$/.test(H.answers.at(-1).operationId) && $("#main [data-inline-said]")?.textContent === "Answered: Ship it.", JSON.stringify(H.answers?.at(-1)));
  H.needs = [];
  // A long reply collapses to 'Show all <n> lines'; opening it keeps it open; a short one never collapses.
  for (let t = 0; t < 3000 && !$("#main [data-show-all]"); t += 100) await wait(100);
  check("a long reply collapses to 'Show all 30 lines'; a short one doesn't", $("#main [data-show-all]")?.textContent === "Show all 30 lines" && $$("#main [data-long]").length === 1, $$("#main [data-show-all]").map((b) => b.textContent).join("|"));
  $("#main [data-show-all]")?.click(); await wait(30);
  check("Show all opens it in place", !$("#main [data-show-all]") && $("#main [data-long]")?.style.maxHeight === "none");
  H.conv = [];
  check("v2: the header's state is the one set of words: Waiting at a prompt, never Running", $("#main [data-true-state]")?.getAttribute("data-true-state") === "prompt" && $("#main [data-true-state]")?.textContent.startsWith("Waiting at a prompt"), $("#main [data-true-state]")?.textContent);
  check("v2: the line under the name is '<harness> · <rig> · <machine>' (this fixture names no machine; no pod, no 'answers to')", $("#main [data-subline]")?.textContent === "Claude Code · team", $("#main [data-subline]")?.textContent);
  check("Now: the newest thing it said, one plain line", $("#main [data-now]")?.textContent === "Now: Running the migration on staging", $("#main [data-now]")?.textContent);
  check("Pop out terminal opens its Terminal in a new tab", $("#main [data-pop-out]")?.getAttribute("href") === ctx.href({ agent: "asker@team", tab: "term" }) && $("#main [data-pop-out]")?.getAttribute("target") === "_blank");
  check("no Herdr here: no Open in menu (the Terminal tab is the one place)", !$("#main [data-open-in]"));
  ctrl.abort(); ctrl = new AbortController();
  await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal);
  check("About offers Open its folder in Files when Files can open it", $("#main [data-open-folder]")?.textContent === "Open its folder in Files");
  const stateCell = $$('#main [data-about-card="state"] dd')[0]?.textContent ?? "";
  check("About's state is Core's true state", stateCell.startsWith("Waiting at a prompt"), stateCell);
  // Restart and Remove: each confirms first; Remove then goes to Everything.
  $("#main [data-restart]")?.click(); await wait(30);
  check("Restart asks first: 'Restart asker?', and promises nothing about the conversation", $("#main [data-confirm=\"restart\"]")?.textContent.includes("Restart asker?") && !main().textContent.includes("same conversation"));
  $("#main [data-confirm=\"restart\"] [data-confirm-go]")?.click(); await wait(60);
  check("a confirmed Restart whose answer doesn't say resumed says a new session", $("#main [data-write-said]")?.textContent === RWORDS.newSession("asker"), $("#main [data-write-said]")?.textContent);
  $("#main [data-remove]")?.click(); await wait(30);
  check("Remove asks first: 'Remove asker from team?', with Keep it", $("#main [data-confirm=\"remove\"]")?.textContent.includes("Remove asker from team?") && $("#main [data-confirm=\"remove\"]")?.textContent.includes("Keep it"));
  const wentBefore = ctx.went.length;
  $("#main [data-confirm=\"remove\"] [data-confirm-go]")?.click(); await wait(60);
  check("a confirmed Remove goes to All agents", ctx.went.length === wentBefore + 1 && ctx.went.at(-1) === "/agents", JSON.stringify(ctx.went.slice(-1)));
  // An agent with open work, answered the way a real ctx.api hands over an HTTP refusal (no `lead`): the
  // person still gets 'Give its work to <lead> and remove', never 'Nothing changed: This couldn't be loaded right now.'
  ctrl.abort(); ctrl = new AbortController();
  H.removeAnswers = [{ ok: false, status: 409, kind: "has_work", why: "This couldn't be loaded right now." }, { ok: true }];
  await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal);
  $("#main [data-remove]")?.click(); await wait(30); $("#main [data-confirm=\"remove\"] [data-confirm-go]")?.click(); await wait(60);
  const leadName = LEAD.split("@")[0];
  check("Remove with open work offers to give the work to the lead, even when the answer carries no lead name", $("#main [data-confirm=\"work\"]")?.textContent.includes(`asker has open work. Remove it and give its work to ${leadName}?`) && !main().textContent.includes("couldn't be loaded"), main().querySelector("[data-about-actions]")?.textContent);
  $("#main [data-confirm=\"work\"] [data-confirm-go]")?.click(); await wait(60);
  check("giving the work away removes with the lead's fallback", H.writes?.at(-1)?.body?.fallback === true && ctx.went.at(-1) === "/agents", JSON.stringify(H.writes?.at(-1)));
  H.removeAnswers = [];
  // This Studio's own lead offers Restart, never Remove.
  ctrl.abort(); ctrl = new AbortController();
  await place.main(main(), { agent: LEAD, tab: "about" }, ctx, ctrl.signal);
  check("the lead's About offers Restart and no Remove", !!$("#main [data-restart]") && !$("#main [data-remove]"));
  // Restart's forecast still out when Remove is pressed: when it answers, Remove's confirm stays, with focus on Keep it.
  {
    let back; H.planHold = new Promise((r) => { back = r; });
    ctrl.abort(); ctrl = new AbortController();
    await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal);
    $("#main [data-restart]")?.click(); await wait(20);
    const rm = $("#main [data-remove]"); rm?.focus(); rm?.click(); await wait(20);
    back(); H.planHold = null; await wait(40);
    const keep = $("#main [data-confirm=\"remove\"] button:not([data-confirm-go])");
    check("a Restart forecast that answers after Remove was pressed leaves Remove's confirm, with focus on Keep it", !!keep && !$("#main [data-confirm=\"restart\"]") && document.activeElement === keep,
      `${$("#main [data-confirm]")?.dataset.confirm} / ${document.activeElement?.outerHTML.slice(0, 80)}`);
    keep?.click(); await wait(20);
  }
  // On a hosted box a Restart takes seconds. The button says it's working from the moment it's confirmed, through About's
  // redraws and a remount; the answer (restarted at <time>, the same conversation only when Core said resumed) stays under the buttons
  // through both until the person leaves the page; and the page re-reads the agent, so About's state, Started and the chip are current.
  {
    _forgetRestarts();
    const said = () => { const p = $("#main [data-write-said]"); return p && !p.hidden ? p.textContent : ""; };
    const stateDd = () => $$('#main [data-about-card="state"] dd')[0]?.textContent ?? "";
    const startedDd = () => { const dts = $$('#main [data-about-card="state"] dt'); const i = dts.findIndex((d) => d.textContent === "Started"); return i >= 0 ? $$('#main [data-about-card="state"] dd')[i].textContent : ""; };
    const here = location.pathname + location.search;
    let release; H.restartGate = new Promise((r) => { release = r; });
    const at = new Date(Date.now() - 60_000).toISOString(), started = new Date(Date.now() - 30_000).toISOString();
    H.restartAnswers = [{ ok: true, at, state: "resumed", resumed: true }];
    ctrl.abort(); ctrl = new AbortController();
    await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal);
    $("#main [data-restart]")?.click(); await wait(30);
    $("#main [data-confirm=\"restart\"] [data-confirm-go]")?.click(); await wait(30);
    const busyOk = () => !$("#main [data-confirm]") && $("#main [data-restart]")?.disabled === true && $("#main [data-restart]")?.textContent === RWORDS.restarting && $("#main [data-restart]")?.getAttribute("aria-busy") === "true";
    check("restart: a confirmed Restart closes the confirm at once and the button says it's working", busyOk(), $("#main [data-about-actions]")?.outerHTML);
    check("restart: Remove waits while it restarts", $("#main [data-remove]")?.disabled === true);
    main().firstElementChild?.dispatchEvent(new CustomEvent("agent-state", { bubbles: true })); await wait(30);
    check("restart: still 'Restarting…' after About redraws (Core's state moved)", busyOk());
    ctrl.abort(); ctrl = new AbortController();
    await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal); await wait(30);
    check("restart: still 'Restarting…' after the page is drawn again at the same address", busyOk(), $("#main [data-about-actions]")?.textContent);
    // Core's record after the restart: idle, and a new start time; the page's re-read takes it from the roster.
    H.roster = H.roster.map((x) => (x.id === "asker@team" ? { ...x, about: { ...x.about, activity: "idle", needsInput: null, lastActivity: at, startedAt: started } } : x));
    const readsBefore = H.reads.length;
    release(); await wait(120);
    const want = RWORDS.sameConversation("asker");
    check("restart: the answer says when it restarted and, as Core said resumed, that it picked up the same conversation", said() === want, said());
    check("restart: the button is back once it's answered", $("#main [data-restart]")?.disabled === false && $("#main [data-restart]")?.textContent === RWORDS.restart);
    check("restart: the page re-reads the agent after the restart", H.reads.slice(readsBefore).includes("/api/studio/agents"), H.reads.slice(readsBefore).join(" "));
    check("restart: About's state is what Core says after the restart (Idle, no longer Waiting at a prompt)", stateDd().startsWith("Idle"), stateDd());
    check("restart: About's Started is the new start", startedDd() === dayClock(started), `${startedDd()} vs ${dayClock(started)}`);
    check("restart: the header's chip follows", $("#main [data-true-state]")?.getAttribute("data-true-state") === "idle", $("#main [data-true-state]")?.textContent);
    main().firstElementChild?.dispatchEvent(new CustomEvent("agent-state", { bubbles: true })); await wait(30);
    check("restart: the line stays through About's redraws", said() === want, said());
    ctrl.abort(); ctrl = new AbortController();
    await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal); await wait(30);
    check("restart: the line stays when the page is drawn again at the same address", said() === want, said());
    // Remove's confirm replaces the button: focus goes to Keep it, then back to Remove as it's drawn again.
    { const was = $("#main [data-remove]"); was.focus(); was.click(); await wait(20);
      const keep = $("#main [data-confirm=\"remove\"] button:not([data-confirm-go])");
      check("Remove: focus goes to Keep it", !!keep && document.activeElement === keep, document.activeElement?.outerHTML.slice(0, 80));
      document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await wait(20);
      const now = $("#main [data-remove]"); check("Esc: focus is on Remove, drawn again", !!now && now !== was && document.activeElement === now, document.activeElement?.outerHTML.slice(0, 80)); }
    // Leaving the page (another address) forgets it; coming back shows no old line.
    history.pushState(null, "", "/elsewhere"); ctrl.abort(); ctrl = new AbortController();
    history.pushState(null, "", here);
    await place.main(main(), { agent: "asker@team", tab: "about" }, ctx, ctrl.signal); await wait(30);
    check("restart: after leaving the page and coming back, the old line is gone", said() === "", said());
    // An answer that doesn't say resumed: one sentence. No answer at all: it can't say. A refusal: nothing changed, and why.
    const runOnce = async (answer, after) => {
      H.restartGate = null; H.restartAnswers = [answer];
      $("#main [data-restart]")?.click(); await wait(20); $("#main [data-confirm=\"restart\"] [data-confirm-go]")?.click(); after?.(); await wait(120);
      return said();
    };
    const one = await runOnce({ ok: true, at, state: "rebuilt" });
    check("restart: an answer that doesn't say resumed says one sentence, never the same conversation", one === RWORDS.newSession("asker"), one);
    // No answer: the page reads back and says it restarted only with evidence, here Core's new start time; the bound with
    // no evidence ("can't say") is recovery-restart.html's, with a short settleMs.
    const lost = await runOnce({ ok: false, status: 0, why: "This machine isn't answering." }, () => { H.roster = H.roster.map((x) => (x.id === "asker@team" ? { ...x, about: { ...x.about, startedAt: new Date().toISOString() } } : x)); });
    check("restart: no answer reads back and says it restarted, never 'Nothing changed'", lost === RWORDS.restartedNow("asker"), lost);
    const no = await runOnce({ ok: false, why: "Core didn't stop it, so nothing changed." });
    check("restart: a refusal still says why", no === RWORDS.failed("Core didn't stop it, so nothing changed."), no);
    const half = await runOnce({ ok: false, stopped: true, why: "" });
    check("restart: stopped but not started says so", half === RWORDS.stoppedOnly("asker"), half);
    H.restartGate = null; H.restartAnswers = []; _forgetRestarts();
  }
  // A prompt answered in the terminal: the next Now read finds Core's state moved, and the chip follows.
  ctrl.abort(); ctrl = new AbortController();
  H.activity = { "asker@team": "working" };
  await place.main(main(), { agent: "asker@team", tab: "conv" }, ctx, ctrl.signal);
  for (let t = 0; t < 3000 && $("#main [data-true-state]")?.getAttribute("data-true-state") !== "working"; t += 100) await wait(100);
  check("when Core's state moves (the prompt answered), the header's chip follows: Working, no longer Waiting at a prompt", $("#main [data-true-state]")?.getAttribute("data-true-state") === "working" && $("#main [data-true-state]")?.textContent.startsWith("Working"), $("#main [data-true-state]")?.textContent);
  H.activity = {};
  ctrl.abort(); ctrl = new AbortController();
  const afterAgent = H.reads.length; await wait(400);
  check("leaving the agent page stops its Now reads", H.reads.length === afterAgent, `${afterAgent} -> ${H.reads.length}`);
  H.roster = H.roster.filter((a) => a.id !== "asker@team"); H.latest = {};

  // The Conversation tab reads the whole conversation only when its change cursor
  // moves (every 2 s it asks only for the cursor).
  ctrl.abort(); ctrl = new AbortController();
  const convReads = () => H.reads.filter((p) => p.includes("/conversation")).length;
  H.cursors = { "builder@team": "g1" }; H.conv = [{ from: "agent", text: "Hello there", at: new Date().toISOString() }];
  await place.main(main(), { agent: "builder@team", tab: "conv" }, ctx, ctrl.signal);
  await wait(2600);   // the first cursor read: no cursor known yet, so one full read
  const convAt = convReads(), latestAt = H.reads.filter((p) => p.startsWith("/api/studio/agents/latest")).length;
  await wait(4500);
  check("an unchanged conversation isn't read again, only its cursor", convReads() === convAt && H.reads.filter((p) => p.startsWith("/api/studio/agents/latest")).length >= latestAt + 2, `${convAt} -> ${convReads()}`);
  H.cursors["builder@team"] = "g2"; H.conv = [...H.conv, { from: "agent", text: "Moved on", at: new Date().toISOString() }];
  for (let t = 0; t < 3000 && !main().textContent.includes("Moved on"); t += 100) await wait(100);
  check("when the cursor moves, the conversation is read and the new message drawn", main().textContent.includes("Moved on") && convReads() === convAt + 1, `${convReads() - convAt} reads`);
  // Where no cursor can be read, the host's /latest already read the conversation, so the page never reads it again that tick;
  // it turns back to the single read on CONV_PLAIN_MS, and asks /latest no more.
  ctrl.abort(); ctrl = new AbortController(); H.cursors = {};
  const latestAll = () => H.reads.filter((p) => p.startsWith(`/api/studio/agents/latest?ids=${encodeURIComponent("builder@team")}&c=`)).length;
  const l0 = latestAll();   // the header's Now read uses /latest too (once on open), so 'before' is at least one
  await place.main(main(), { agent: "builder@team", tab: "conv" }, ctx, ctrl.signal);
  await wait(2600);   // the first tick finds no cursor: it reads once, and turns plain
  const l1 = latestAll(), c1 = convReads(); await wait(CONV_PLAIN_MS + 500);
  check("with no cursor, one plain read per tick and no more /latest (never two reads a tick)", latestAll() === l1 && convReads() === c1 + 1 && l1 - l0 >= 1, `${latestAll() - l1} latest after, ${l1 - l0} before, ${convReads() - c1} full`);
  ctrl.abort(); ctrl = new AbortController(); H.cursors = {}; H.conv = undefined;

  // An answered ask must not leave the header saying Needs you when the agent is idle.
  H.roster = [agent("idle-asker", "team", { about: { activity: "idle", lastActivity: new Date().toISOString() } })];
  H.needs = ["qitem-qa-idle", "qitem-qa-idle2"].map((id) => ({ ...askItem(id, "idle-asker@team"), createdAt: new Date().toISOString() }));
  H.answerClearsNeeds = true; H.conv = [];
  await place.main(main(), { agent: "idle-asker@team", tab: "conv" }, fresh(), ctrl.signal);
  for (let t = 0; t < 3000 && !$("#main [data-inline-choice]"); t += 50) await wait(50);
  check("an idle agent with an open question says Needs you", $("#main [data-true-state]")?.textContent.startsWith("Needs you"));
  $("#main [data-inline-choice]")?.click();
  for (let t = 0; t < 3000 && !$("#main [data-inline-said]"); t += 50) await wait(50);
  check("answering one question leaves Needs you while another remains", H.needs.length === 1 && $("#main [data-true-state]")?.textContent.startsWith("Needs you"));
  $('#main [data-inline-ask="qitem-qa-idle2"] [data-inline-choice]')?.click();
  for (let t = 0; t < 3000 && !$("#main [data-true-state]")?.textContent.startsWith("Idle"); t += 50) await wait(50);
  check("answering its last question updates the header without leaving the conversation", $("#main [data-inline-said]")?.textContent === "Answered: Ship it." && $("#main [data-true-state]")?.textContent.startsWith("Idle"), $("#main [data-true-state]")?.textContent);
  ctrl.abort(); H.answerClearsNeeds = false;
  main().replaceChildren();

  // Team recovery: a stopped agent's page offers About's own Restart where the person is, on every tab, says
  // its draft is kept (never that it sends by itself), and Needs you's restart=1 opens the confirm at once.
  {
    _forgetRestarts();
    H.roster = [...H.roster.filter((x) => x.id !== "sleeper@team"), agent("sleeper", "team", { state: "stopped", capabilities: { conversation: false, work: true } })];
    try { localStorage.setItem(`studio:harness:agents:draft:${JSON.stringify(["sleeper@team", ""])}`, JSON.stringify("Finish the release notes")); } catch { /* storage off */ }
    let c = new AbortController();
    await place.main(main(), { agent: "sleeper@team", tab: "work", restart: "" }, fresh(), c.signal); await wait(50);
    const note = $("#main [data-stopped]");
    check("team recovery: a stopped agent says so in its header, on any tab", note?.textContent.includes("sleeper has stopped."), note?.textContent);
    check("team recovery: its kept draft is said, never promised to send by itself", note?.textContent.includes("Your draft is kept. Restart sleeper to send it."), note?.textContent);
    check("team recovery: Restart is right there, with no Remove beside it", !!$("#main [data-stopped] [data-restart]") && !$("#main [data-stopped] [data-remove]"));
    $("#main [data-stopped] [data-restart]")?.click(); await wait(50);
    check("team recovery: Restart asks first, as About's does", !!$('#main [data-stopped] [data-confirm="restart"]'));
    H.restartAnswers = [{ ok: true, resumed: true }];
    $("#main [data-stopped] [data-confirm-go]")?.click(); await wait(80);
    check("team recovery: what happened is said under it", $("#main [data-restart-said]")?.textContent === "sleeper is back in the same conversation.", $("#main [data-restart-said]")?.textContent);
    c.abort(); _forgetRestarts(); try { sessionStorage.clear(); } catch { /* storage off */ }
    c = new AbortController();
    await place.main(main(), { agent: "sleeper@team", tab: "work", restart: "1" }, fresh(), c.signal); await wait(80);
    check("team recovery: Needs you's Restart <agent> opens the confirm at once (restart=1)", !!$('#main [data-stopped] [data-confirm="restart"]'));
    c.abort(); main().replaceChildren();
    H.roster = H.roster.filter((x) => x.id !== "sleeper@team");
  }

  // A machine with no shell, and an agent that has dropped to its shell: Core still says its session runs, but the host marks it
  // shellBlocked (no typing there). The page treats it as stopped: the line and Restart in place, and the Restart really restarts it (its
  // first look must not take the running session for the agent being back). Elsewhere (agentGone alone) nothing new is offered.
  {
    _forgetRestarts();
    const now = new Date().toISOString();
    H.roster = [...H.roster.filter((x) => x.id !== "husk@team" && x.id !== "desk@team"),
      agent("husk", "team", { about: { activity: "idle", lastActivity: now, agentGone: true, shellBlocked: true } }),
      agent("desk", "team", { about: { activity: "idle", lastActivity: now, agentGone: true } })];
    let c = new AbortController();
    await place.main(main(), { agent: "husk@team", tab: "work", restart: "" }, fresh(), c.signal); await wait(50);
    check("no shell here: an agent dropped to its shell says it has stopped, with Restart right there", $("#main [data-stopped]")?.textContent.includes("husk has stopped.") && !!$("#main [data-stopped] [data-restart]"), $("#main [data-stopped]")?.textContent);
    $("#main [data-stopped] [data-restart]")?.click(); await wait(50);
    const sent = (H.writes ?? []).length;
    H.restartAnswers = [{ ok: true }];
    $("#main [data-stopped] [data-confirm-go]")?.click(); await wait(120);
    check("no shell here: its Restart is sent, never taken for 'running again'", (H.writes ?? []).length === sent + 1 && /\/agents\/husk%40team\/restart$/.test(H.writes.at(-1)?.path ?? ""), JSON.stringify(H.writes?.at(-1)));
    check("no shell here: what happened is said under it", $("#main [data-restart-said]")?.textContent === "husk started a new session.", $("#main [data-restart-said]")?.textContent);
    c.abort(); _forgetRestarts(); main().replaceChildren();
    c = new AbortController();
    await place.main(main(), { agent: "desk@team", tab: "work", restart: "" }, fresh(), c.signal); await wait(50);
    // Talk: an agent that dropped to its shell reads Stopped with Restart in place on every Studio, not only where none offers a shell.
    check("a Studio that offers a shell: an agent dropped to its shell reads stopped too, with Restart in place", !!$("#main [data-stopped]") && !!$("#main [data-restart-here]"));
    c.abort(); main().replaceChildren();
    H.roster = H.roster.filter((x) => x.id !== "husk@team" && x.id !== "desk@team");
  }
  // CodeRabbit 5031334649: the Restart confirm takes the agent as back only from a confirmed reading (running, and Core's enrichment read it:
  // agentGone false). A roster read that lists it running but couldn't enrich it (no agentGone at all) sends the Restart the person confirmed.
  {
    const now = new Date().toISOString();
    for (const [read, back] of [[{ activity: null }, false], [{ activity: "idle", lastActivity: now, agentGone: false, shellBlocked: false }, true]]) {
      _forgetRestarts();
      H.roster = [...H.roster.filter((x) => x.id !== "husk@team"), agent("husk", "team", { about: { activity: "idle", lastActivity: now, agentGone: true, shellBlocked: true } })];
      const c = new AbortController();
      await place.main(main(), { agent: "husk@team", tab: "work", restart: "" }, fresh(), c.signal); await wait(50);
      $("#main [data-stopped] [data-restart]")?.click(); await wait(50);
      // The agent's next roster read: running, with or without Core's enrichment.
      H.roster = [...H.roster.filter((x) => x.id !== "husk@team"), agent("husk", "team", { about: read })];
      const sent = (H.writes ?? []).length; H.restartAnswers = [{ ok: true }];
      $("#main [data-stopped] [data-confirm-go]")?.click(); await wait(120);
      const said = $("#main [data-restart-said]")?.textContent ?? "";
      if (back) check("a confirmed running reading (agentGone false): back already, nothing sent", (H.writes ?? []).length === sent && /running again/.test(said), `${(H.writes ?? []).length - sent} ${said}`);
      else check("an unenriched running reading: the confirmed Restart is sent, never 'running again'", (H.writes ?? []).length === sent + 1 && !/running again/.test(said), `${(H.writes ?? []).length - sent} ${said}`);
      c.abort(); _forgetRestarts(); main().replaceChildren();
    }
    H.roster = H.roster.filter((x) => x.id !== "husk@team");
  }
  // A page opened STOPPED keeps base's rule: a running row, enriched or not, is real evidence it came back (another tab's Restart), so the
  // confirm sends nothing and says so.
  {
    _forgetRestarts();
    H.roster = [...H.roster.filter((x) => x.id !== "husk@team"), agent("husk", "team", { state: "stopped", about: { activity: null } })];
    const c = new AbortController();
    await place.main(main(), { agent: "husk@team", tab: "work", restart: "" }, fresh(), c.signal); await wait(50);
    $("#main [data-stopped] [data-restart]")?.click(); await wait(50);
    H.roster = [...H.roster.filter((x) => x.id !== "husk@team"), agent("husk", "team", { about: { activity: null } })];
    const sent = (H.writes ?? []).length; H.restartAnswers = [{ ok: true }];
    $("#main [data-stopped] [data-confirm-go]")?.click(); await wait(120);
    const said = $("#main [data-restart-said]")?.textContent ?? "";
    check("a page opened stopped: an unenriched running read is back already, nothing sent", (H.writes ?? []).length === sent && /running again/.test(said), `${(H.writes ?? []).length - sent} ${said}`);
    c.abort(); _forgetRestarts(); main().replaceChildren();
    H.roster = H.roster.filter((x) => x.id !== "husk@team");
  }
  return out;
};
window.harnessReady = true;
