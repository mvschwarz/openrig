// The explainer-first Needs you in a real browser. Open a card (the rest dims), see
// how it came up, ask the owner inside the card, read the answer there, decide, and see today's session when nothing is left.
import needs from "/web/places/needs/index.mjs";

const lead = { kind: "agent", name: "payments-lead", address: "payments-lead@shop", rig: "shop" };
const A = "qitem-20261123000001-aaaaaaaa", B = "qitem-20261123000002-bbbbbbbb";
const card = (id, title, extra = {}) => ({ id, title, body: "Customers ask for refunds after the window closes.", state: "pending", open: true, layer: "current",
  assignee: { kind: "you", address: "ada@external" }, from: lead, asker: lead, reference: id === A ? { ref: "PAY-0042" } : null,
  ask: { intent: "decision", questions: [{ id: "q", question: "Refund up to?", options: [{ id: "a", label: "US$200", recommended: true }, { id: "b", label: "US$100" }] }], answers: null, detail: null, recorded: null },
  revision: "r1", holdsUp: 1, updatedAt: new Date().toISOString(), workstream: null, alsoIn: [], ...extra });
const H = {
  items: [card(A, "Raise the refund limit to US$200?", { project: "shop", mission: "payments", slice: "refund-rules", path: { through: [{ kind: "agent", name: "builder", address: "builder@shop" }, lead], settled: 3 } }), card(B, "Turn on weekend refunds?")],
  conv: [{ from: "agent", text: "Morning. I'm on the refund work.", at: new Date(Date.now() - 600000).toISOString() }],
  sends: [], answers: [], layers: [], convReads: 0, went: null,
};
const store = new Map();
const clone = (x) => JSON.parse(JSON.stringify(x));
const ctx = {
  workspace: "harness", lead: null, has: () => true,
  href: (r) => `#${encodeURIComponent(JSON.stringify(r))}`, go: () => {}, badge: () => {}, refreshSidebar: async () => {},
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    if (path.startsWith("/api/places/needs/items")) return { known: true, viewKey: "ada", items: clone(H.items), counts: { current: H.items.length }, workstreams: [], unregistered: [], none: H.items.length, canWrite: true, canAnswer: true };
    if (path === `/api/studio/agents/${encodeURIComponent(lead.address)}/conversation`) { H.convReads++; return { canSend: true, messages: clone(H.conv) }; }
    // The roster Needs you reads each poll (its 'agents working' line); H.stuck: the owner is at a choice in its terminal.
    if (path === "/api/studio/agents") return { agents: [{ id: lead.address, about: { activity: H.stuck ? "needs-input" : H.working ? "working" : "idle" } }] };
    if (path === `/api/studio/agents/${encodeURIComponent(lead.address)}/send`) {
      if (H.refuse) { const r = H.refuse; H.refuse = null; return r; }
      H.sends.push(opts.body);
      const ab = opts.body.about;
      H.conv.push({ from: "me", text: opts.body.text, at: new Date().toISOString(), about: { item: ab.item, ref: ab.ref ?? "", title: ab.title } });
      // The owner answers a moment later, in its own conversation (unless it's stuck at a choice in its terminal).
      if (!H.stuck) setTimeout(() => H.conv.push({ from: "agent", text: "Fraud checks pass up to **US$250**. I'd go to 200.", at: new Date().toISOString() }), 1500);
      return { delivered: true, outcome: "delivered" };
    }
    if (path === "/api/places/needs/layer") {
      H.layers.push(opts.body);
      H.items = H.items.filter((i) => i.id !== opts.body.id);
      return { ok: true, id: opts.body.id, record: { layer: opts.body.layer } };
    }
    // The names route: read only for an open Standing card (H.names counts the reads).
    if (path.startsWith("/api/places/decisions/names")) {
      H.names = (H.names ?? 0) + 1;
      const q = new URL(path, "http://x").searchParams;
      // An untagged ask whose asker has no tagged open work: its rig, after H.namesMs (a hosted Studio's read is not instant).
      if (q.get("asker") === "probe@hosted") { await new Promise((r) => setTimeout(r, H.namesMs ?? 0)); return { ok: true, names: { rig: "hosted" }, reaches: [], area: null, reach: "rig" }; }
      return q.get("project") === "shop" ? { ok: true, names: { project: "Shop", mission: "Payments", slice: "Refund rules" }, reaches: ["slice", "mission", "project"] } : { ok: false };
    }
    if (path === "/api/places/needs/answer") {
      H.answers.push(opts.body);
      const it = H.items.find((i) => i.id === opts.body.id);
      H.items = H.items.filter((i) => i.id !== opts.body.id);
      // The record saved (the answer route answers decision: { id, title }).
      return { ok: true, outcome: "recorded", item: { ...it, open: false }, decision: { id: `decision-${it.id.slice(-4)}`, title: opts.body.decision?.title ?? `${it.title}: picked` } };
    }
    return { ok: true, items: [] };
  },
};
let ctrl = null, route = { layer: "current", stream: "all", open: "" };
// The shell draws a fresh main slot for every route entry (app.mjs #slot-main), so each entry here gets a fresh element too.
const host = () => document.getElementById("host").firstElementChild ?? document.getElementById("host");
const freshSlot = () => { const h = document.getElementById("host"), d = document.createElement("div"); h.replaceChildren(d); return d; };
const open = async (id = "") => { ctrl?.abort(); ctrl = new AbortController(); route = { ...route, open: id }; await needs.main(freshSlot(), route, { ...ctx }, ctrl.signal); };   // a new ctx per draw, as the shell makes
// The router: ctx.go re-enters the view at the URL it names (a card opened or closed, or the same view after a decision).
ctx.go = (to) => { H.went = to; let r = null; try { r = JSON.parse(decodeURIComponent(String(to).slice(1))); } catch {}
  const next = r?.needs ? r.needs.open ?? "" : route.open; setTimeout(() => open(next), 0); };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f, ms = 12000) => { const t = Date.now(); while (Date.now() - t < ms) { if (f()) return true; await wait(100); } return false; };
const $ = (s) => host().querySelector(s), $$ = (s) => [...host().querySelectorAll(s)];
window.harness = { H, open, store };
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  await open(A);
  const opened = $(".ask-card.open"), other = $$(".ask-card").find((c) => !c.classList.contains("open"));
  const side = document.getElementById("slot-side");
  // Wait for the actual dim, bounded: a loaded headless browser may paint the transition after a fixed 300 ms has already elapsed.
  await until(() => Number(getComputedStyle(other).opacity) < 0.6 && Number(getComputedStyle(side).opacity) < 0.6, 2000);
  check("an open card dims the rest of the list", !!$(".feed.focus") && Number(getComputedStyle(other).opacity) < 0.6 && getComputedStyle(opened).opacity === "1", other && getComputedStyle(other).opacity);
  check("the dimmed card is still reachable (no inert, no aria-hidden)", !other.closest("[inert],[aria-hidden=true]"));
  check("the Needs you sidebar dims too", Number(getComputedStyle(side).opacity) < 0.6, getComputedStyle(side).opacity);
  check("a closed card has no settled count", !other.textContent.includes("settled"));
  check("the card says how it came up", opened.textContent.includes("Came up through builder → payments-lead · 3 already settled below you"), $(".path")?.textContent);
  const ask = $("[data-tstart]");
  check("Ask names the owner and stays in the card", ask?.textContent === "Ask payments-lead", ask?.textContent);
  const shownBoxes = () => $$(".ask-card.open textarea").filter((t) => t.offsetParent !== null);
  // One question with options answers in one press: the own words fold under "More ways to answer", so no text box shows before Ask.
  check("no text box before Ask (own words fold under More ways to answer)", shownBoxes().length === 0 && /More ways to answer/.test($("[data-more-fold]")?.textContent ?? ""), shownBoxes().length);
  ask.click();
  check("the thread opens inside the card", await until(() => $(".ask-card.open .thread textarea[data-tq]")));
  await wait(200);
  const ta = $("textarea[data-tq]");
  const order = [".why", ".path", ".thread", "[data-press]", "textarea[data-own]", "[data-decide]"].map((q) => $(".ask-card.open " + q));
  check("description, path, thread, the options to press, then (folded) own words and Decide", order.every(Boolean) && order.every((n, k) => !k || (order[k - 1].compareDocumentPosition(n) & Node.DOCUMENT_POSITION_FOLLOWING)), order.map((n) => !!n).join());
  check("focus goes to the question box", document.activeElement === ta, document.activeElement?.tagName);
  ta.value = "Is US$200 safe?"; ta.dispatchEvent(new Event("input", { bubbles: true }));
  $("[data-tsend]").click();
  check("the question goes to the owner with the item's reference", await until(() => H.sends.length === 1) && H.sends[0].about.item === A && H.sends[0].text === "Is US$200 safe?", JSON.stringify(H.sends[0]));
  check("our question shows in the card, waiting", await until(() => $(".thread")?.textContent.includes("Is US$200 safe?") && $(".thread").textContent.includes("Waiting for payments-lead to answer…")), $(".thread")?.textContent);
  check("the box is empty again after a sent question", $("textarea[data-tq]")?.value === "", $("textarea[data-tq]")?.value);
  check("the owner's answer arrives in the card without leaving Needs you", await until(() => $(".thread .tmsg:not(.me) strong")?.textContent === "US$250"), $(".thread")?.textContent);
  check("the earlier, unrelated conversation isn't in the thread", !$(".thread").textContent.includes("Morning."));
  check("once answered, the ask box folds to 'Ask a follow-up'", !$("textarea[data-tq]") && $("[data-tfollow]")?.textContent === "Ask a follow-up");
  // Keep Studio light: once the agent has replied, the thread stops reading; "Check again" looks for more.
  const readsAtReply = H.convReads; await wait(9000);
  check("light: the thread stops reading once the agent has replied", H.convReads === readsAtReply, `${readsAtReply} -> ${H.convReads}`);
  check("light: 'Check again' looks for more", [...host().querySelectorAll(".thread [data-tcheck]")].some((b) => b.textContent === "Check again"));
  $("[data-tfollow]").click();
  check("Ask a follow-up brings the box back, focused", await until(() => !!$("textarea[data-tq]") && document.activeElement === $("textarea[data-tq]")));
  // A replayed question keeps its explanation only until this question appears as a user turn.
  H.refuse = { ok: false, status: 409, held: true, waits: true, code: "draft_input_busy" };
  const heldBox = $("textarea[data-tq]"); heldBox.value = "Will this cover holidays?"; heldBox.dispatchEvent(new Event("input", { bubbles: true }));
  $("[data-tsend]").click();
  await until(() => /your question is waiting/.test($(".thread")?.textContent ?? ""));
  H.conv.push({ from: "me", text: "A different question", at: new Date().toISOString(), about: { item: A } });
  check("the held question keeps reading until new user turns appear", await until(() => /A different question/.test($(".thread")?.textContent ?? "")), $(".thread")?.textContent);
  check("an unrelated user turn does not settle a held question", /your question is waiting/.test($(".thread")?.textContent ?? ""), $(".thread")?.textContent);
  H.conv.push({ from: "agent", text: "A different answer", at: new Date().toISOString() });
  check("the held question reads unrelated replies without treating them as settlement", await until(() => /A different answer/.test($(".thread")?.textContent ?? "")), $(".thread")?.textContent);
  check("an agent reply does not settle a held question", /your question is waiting/.test($(".thread")?.textContent ?? ""), $(".thread")?.textContent);
  H.conv.push({ from: "me", text: "Will this cover holidays?", at: new Date().toISOString(), about: { item: A } });
  check("matching question arrival clears its stale held explanation", await until(() => /Will this cover holidays/.test($(".thread")?.textContent ?? "") && !/your question is waiting/.test($(".thread")?.textContent ?? "")), $(".thread")?.textContent);
  $("[data-tfollow]")?.click(); await wait(100);
  // The owner is waiting on a choice in its own terminal: the send is refused, the words say where to act, and the link goes there.
  H.refuse = { ok: false, status: 409, waiting: true, why: "waiting for input" };
  const fq = $("textarea[data-tq]"); fq.value = "And for repeat customers?"; fq.dispatchEvent(new Event("input", { bubbles: true }));
  $("[data-tsend]").click();
  check("a terminal-choice refusal says where to act, with 'Open its terminal →'",
    await until(() => /waiting on a choice in its terminal/.test($(".thread")?.textContent ?? "") && $(".thread a.lnk[href*='term']")?.textContent === "Open its terminal →"), $(".thread")?.textContent);
  check("a refused question stays in the box to send again", $("textarea[data-tq]")?.value === "And for repeat customers?", $("textarea[data-tq]")?.value);
  // The question is delivered, then the owner stops at a choice in its terminal. The roster says so
  // (activity needs-input), and the waiting thread says where to act instead of "Waiting… to answer" for ten minutes.
  H.stuck = true;
  $("[data-tsend]").click();
  await until(() => H.sends.at(-1)?.text === "And for repeat customers?");
  document.dispatchEvent(new Event("visibilitychange"));   // the page's next roster read (as its poll would)
  check("a delivered question whose owner is stuck at a terminal choice says so, with 'Open its terminal →'",
    await until(() => /waiting on a choice in its terminal and can't carry on until you answer it there/.test($(".thread")?.textContent ?? "") && $(".thread p.warn a.lnk[href*='term']")?.textContent === "Open its terminal →"), $(".thread")?.textContent);
  // Answered there: the agent writes an interim line and keeps working. That isn't the answer: the thread says it's still
  // working and keeps reading; once its real answer is in and it's idle, the reads stop.
  H.stuck = false; H.working = true;
  H.conv.push({ from: "agent", text: "Checking the repeat-customer rules first.", at: new Date().toISOString() });
  document.dispatchEvent(new Event("visibilitychange"));
  check("after an interim line, 'still working on it…', not an answer", await until(() => /payments-lead is still working on it…/.test($(".thread")?.textContent ?? "")), $(".thread")?.textContent);
  const r0 = H.convReads; await wait(5000);
  check("the thread keeps reading while its agent works", H.convReads > r0, `${r0} -> ${H.convReads}`);
  H.working = false;
  H.conv.push({ from: "agent", text: "Repeat customers: same limit.", at: new Date().toISOString() });
  document.dispatchEvent(new Event("visibilitychange"));
  check("the real answer arrives", await until(() => ($(".thread")?.textContent ?? "").includes("Repeat customers: same limit.") && !/still working/.test($(".thread").textContent)), $(".thread")?.textContent);
  const r1 = H.convReads; await wait(12000);
  check("answered and idle: the reads stop", H.convReads <= r1 + 1, `${r1} -> ${H.convReads}`);
  check("the conversation is one click away", !!$(".thread a.lnk"));
  // More ways to answer, right there. A2b first: a typed answer is what saves, and the line follows it as it's typed (in place: the caret
  // stays in the box).
  $("[data-more-fold]").click(); await wait(50);
  const ownA = $("textarea[data-own]"); ownA.focus(); ownA.value = "Only for repeat customers"; ownA.dispatchEvent(new Event("input", { bubbles: true })); await wait(30);
  check("a typed answer shows in 'Saves as' as it's typed, the caret kept", /Saves to Decisions as\s*“Raise the refund limit to US\$200: Only for repeat customers”\s*·\s*Rename/.test($(".dsave").textContent) && document.activeElement === ownA, $(".dsave").textContent);
  ownA.value = ""; ownA.dispatchEvent(new Event("input", { bubbles: true })); await wait(30);
  // Nothing typed and nothing pressed: "Saves as" is the server's own title, the subject without its '?' (a press is the choice, and sends).
  check("'Saves as' is the server's own title: the subject without its '?'", /Saves to Decisions as\s*“Raise the refund limit to US\$200”\s*·\s*Rename/.test($(".ask-card.open .dsave")?.textContent ?? ""), $(".ask-card.open .dsave")?.textContent);
  const keep = $("input[data-dkind]");
  check("'Agents follow this from now on' is a switch, off by default for a one-off, with no 'just this once' line; it sits above Decide",
    keep && keep.checked === false && keep.getAttribute("role") === "switch" && /Agents follow this from now on/.test($(".dsave").textContent) && !/just this once/.test($(".dsave").textContent) && !/Applies to/.test($(".dsave").textContent)
    && !!($(".dsave").compareDocumentPosition($("[data-decide]")) & Node.DOCUMENT_POSITION_FOLLOWING), $(".dsave").textContent);
  keep.click(); await wait(30);
  // Ticked, the hint goes and 'Applies to: <mission> · Change' comes; Change offers the levels in place, then Done.
  check("the names are read only once the card is Standing", (H.names ?? 0) <= 1);
  check("ticked, no 'just this once'; 'Applies to: Payments · Change'", await until(() => !/just this once/.test($(".dsave").textContent) && /Applies to: Payments · Change/.test($(".dsave").textContent)), $(".dsave").textContent);
  $("[data-dreachopen]").click(); await wait(30);
  const radios = [...host().querySelectorAll("input[data-dreach]")];
  check("Change offers 'Only Refund rules' / 'All of Payments' (chosen) / 'All of Shop', then Done",
    radios.length === 3 && /Only Refund rules\s*All of Payments\s*All of Shop\s*Done/.test($(".dreach").textContent.replace(/\s+/g, " ")) && radios[1].checked && !!$("[data-dreachdone]"), $(".dreach")?.textContent);
  radios[2].click(); await wait(20); $("[data-dreachdone]").click(); await wait(30);
  check("Done closes it on the choice: 'Applies to: Shop · Change'", /Applies to: Shop · Change/.test($(".dsave").textContent) && !$(".dreach"), $(".dsave").textContent);
  $("[data-dedit]").click();
  const dt = await until(() => document.activeElement === $("input[data-dtitle]")) && $("input[data-dtitle]");
  check("Edit opens 'Decision title', focused, prefilled", dt && /Decision title/.test(dt.closest("label")?.textContent ?? "") && dt.value === "Raise the refund limit to US$200", dt?.value);
  // An Edit had no way out. Esc (or Cancel) puts the title back; Save (or Enter) keeps the typed one; focus returns to Rename.
  dt.value = "Something else"; dt.dispatchEvent(new Event("input", { bubbles: true }));
  dt.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); await wait(30);
  check("Esc cancels a rename: the title before it, and Rename focused", /“Raise the refund limit to US\$200”\s*·\s*Rename/.test($(".dsave").textContent) && !$("input[data-dtitle]") && document.activeElement === $("[data-dedit]"), $(".dsave").textContent);
  $("[data-dedit]").click();
  const dt2 = await until(() => document.activeElement === $("input[data-dtitle]")) && $("input[data-dtitle]");
  check("Rename again: Save and Cancel beside the title", !!dt2 && !!$("[data-dsave]") && !!$("[data-dcancel]"));
  dt2.value = "Refund limit: US$200"; dt2.dispatchEvent(new Event("input", { bubbles: true }));
  $("[data-dsave]").click(); await wait(30);
  check("Save keeps the typed title", /“Refund limit: US\$200”\s*·\s*Rename/.test($(".dsave").textContent) && !$("input[data-dtitle]"), $(".dsave").textContent);
  // A press, with the fold open (the switch seen): held with Undo, then sent with the decision as shown.
  $("[data-press][data-o='a']").click();
  check("decided from the same card", await until(() => H.answers.length === 1), JSON.stringify(H.answers));
  check("the answer carries decision { title, kind, reach }", JSON.stringify(H.answers[0].decision) === JSON.stringify({ title: "Refund limit: US$200", kind: "standing", reach: "project" }), JSON.stringify(H.answers[0].decision));
  check("the closed card says 'Saved to Decisions →'", await until(() => [...host().querySelectorAll("a.lnk")].some((a) => a.textContent === "Saved to Decisions →")));
  // Deciding moves on to the next card (click through), or brings the list back when none is left.
  check("deciding moves on: the next card opens, or the list comes back", await until(() => !$(".feed.focus") || /"open":"(?!B)/.test(decodeURIComponent(String(H.went ?? "")))), H.went);
  // The last card, then nothing is waiting: the session line.
  await open(B); $("[data-press][data-o='b']").click();
  check("the session line when nothing waits", await until(() => /2 decisions · 1 minute · 0 waiting on you/.test(host().textContent)), host().textContent.slice(0, 300));
  return [...out, ...await window.harness.untagged()];   // the gate (e2e harnesses.spec) runs run() only
};

// An untagged Standing ask from an agent with no tagged work showed no 'Applies to' line
// until the person typed in the card, though the record was saved rig-wide. The names read is per card but kept in the view's notes, which
// outlive one entry of the view: when the view was entered again while the read was out (any ctx.go: a card opened, a decision elsewhere),
// the new entry saw it pending and waited for nothing, and the old entry's aborted read dropped it without drawing.
window.harness.untagged = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const P = "qitem-20261123000007-77777777", probe = { kind: "agent", name: "probe", address: "probe@hosted", rig: "hosted" };
  H.items = [card(P, "Report time zone: UTC or local?", { from: probe, asker: probe, ask: { ...card(P, "").ask, questions: [{ id: "q", question: "Report time zone?", options: [{ id: "a", label: "UTC" }, { id: "b", label: "Local" }] }], proposal: { title: "Report time zone", kind: "standing" } } })];
  H.answers = []; H.names = 0; H.namesMs = 600;
  await wait(600);   // the previous run's last re-entry
  await open(P);
  await wait(100); await open(P);   // the view is entered again while the names read is out
  $("[data-more-fold]")?.click();   // the switch and its reach are under More ways to answer
  check("the untagged Standing card shows its rig-wide reach with nothing typed", await until(() => /Applies to: all of the hosted rig's work/.test($(".dsave")?.textContent ?? ""), 3000), $(".dsave")?.textContent);
  $("[data-press][data-o='a']")?.click();
  check("and its press sends Standing with reach 'rig'", await until(() => H.answers.length === 1) && H.answers[0].decision?.kind === "standing" && H.answers[0].decision?.reach === "rig", JSON.stringify(H.answers[0]?.decision));
  H.namesMs = 0;
  return out;
};

// Fast triage: up/down move, Enter opens, L sets aside, A takes the recommendation; the place in the pile is
// kept, and the focus ring is visible.
window.harness.triage = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  // Its own ids: the run before this decided A and B, which then draw as this session's "Decided" lines.
  const D = "qitem-20261123000004-dddddddd", E = "qitem-20261123000005-eeeeeeee", C = "qitem-20261123000006-ffffffff";
  H.items = [card(D, "Raise the refund limit to US$200?"), card(E, "Turn on weekend refunds?"), card(C, "Refund window: 30 days?", { ask: { ...card(C, "").ask, proposal: { title: "Refund window", kind: "standing" } } })];
  H.answers = []; H.layers = [];
  await wait(600);   // let the previous run finish its last re-entry (a decision re-enters the view)
  await open("");
  const heads = () => $$(".ask-card .hd[data-open]");
  const key = (k) => document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true, cancelable: true }));
  heads()[0].focus();
  check("the focus ring is visible on a card header", getComputedStyle(heads()[0]).outlineStyle !== "none" && getComputedStyle(heads()[0]).outlineWidth !== "0px", getComputedStyle(heads()[0]).outlineStyle);
  check("the whole header is one target (pointer over the title and the from-line)", getComputedStyle(heads()[0]).cursor === "pointer");
  key("ArrowDown");
  check("down moves to the next card", document.activeElement === heads()[1]);
  key("ArrowUp"); key("ArrowDown");
  key("l");
  check("L sets the focused card aside (the same write as Later)", await until(() => H.layers.length === 1) && H.layers[0].id === E && H.layers[0].layer === "later", JSON.stringify(H.layers));
  check("after L, the next card takes focus (the place in the pile is kept)", await until(() => heads().length === 2 && document.activeElement === heads()[1]), document.activeElement?.textContent?.slice(0, 40));
  key("a");
  check("A accepts the recommendation on the focused card", await until(() => H.answers.length === 1) && H.answers[0].id === C && JSON.stringify(H.answers[0].choices) === JSON.stringify({ q: "a" }), JSON.stringify(H.answers));
  // The asker proposed a Standing decision, but "A" on a closed card never showed "Agents keep following this", so it
  // saves one-time.
  check("a quick answer to a Standing proposal saves one-time (the person never saw the Standing controls)", H.answers[0]?.decision?.kind === "one-time", JSON.stringify(H.answers[0]?.decision));
  check("after A, focus stays in the pile (the last card left)", await until(() => heads().length === 1 && document.activeElement === heads()[0]), document.activeElement?.className);
  key("Enter");
  check("Enter opens the focused card", await until(() => !!$(".ask-card.open")));
  return out;
};
