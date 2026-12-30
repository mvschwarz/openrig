// A person's library in Work, in a real page: the project page's rows; "Not right?" as a real button (aria-expanded, focus into its
// choices, Esc closes it and returns focus); a choice says it's going to the Operator, with Undo, at the main area's foot and holds the
// send; Undo sends nothing; without Undo it's sent once and says "Got it…" only once the host answers it was taken; an answer that doesn't
// say is said as unknown, with no Try again; the Code session in the drawer with Show more and the path to copy.
import work from "/web/places/work/index.mjs";
import { makeRouter } from "/web/shell/router.mjs";

const $ = (sel, root = document) => root.querySelector(sel), $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));
const text = (el) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
const R = makeRouter([work]);
const CHAT = "Deck review · Claude chat · Dec 10 · https://claude.ai/chat/abc";
const SESSION = "Code session in ~/projects/site · Dec 9 · session:/home/me/.claude/projects/-site/a1.jsonl#2048";
const line = (raw, text, sources, inferred = false) => ({ raw, text, sources, sourceText: raw.split(" — ")[1] ?? null, inferred });
const cited = {
  done: [line(`Logo direction picked (blue mark). — ${CHAT}`, "Logo direction picked (blue mark).", [{ kind: "chat", label: "Deck review", via: "Claude chat", date: "Dec 10", url: "https://claude.ai/chat/abc" }])],
  open: [line(`Client deck, slides 6-9. — ${SESSION} (inferred)`, "Client deck, slides 6-9.", [{ kind: "session", label: "Code session in ~/projects/site", folder: "~/projects/site", date: "Dec 9", file: "/home/me/.claude/projects/-site/a1.jsonl", offset: 2048 }], true)],
  next: [line(`Send the deck to the client by Friday. — ${CHAT}`, "Send the deck to the client by Friday.", [{ kind: "chat", label: "Deck review", via: "Claude chat", date: "Dec 10", url: "https://claude.ai/chat/abc" }])],
};
const library = { status: { read: 12, total: 48, reading: true, line: "12 of 48 sessions read." }, projects: [{ id: "deck", title: "Mission — Client deck" }, { id: "site", title: "Mission — Portfolio site" }] };
const PLAN = { ok: true, mission: { id: "deck", folderKey: "deck", project: "mine", title: "Mission — Client deck", intent: "The deck for a client.", library, workshape: "sdlc", shape: null },
  slices: [{ key: "01-slides", id: "deck.1", title: "Slice 01 — Slides", cited }], items: [], itemsKnown: true, mayBeRelated: [] };
const SESSION_READ = { ok: true, folder: "~/projects/site", at: "2026-12-09T10:06:00Z", path: "/home/me/.claude/projects/-site/a1.jsonl", more: true, bytesRead: 900,
  messages: [{ who: "you", at: null, text: "Can you lay out slides 6-9?" }, { who: "claude", at: null, text: "Here's a first layout." }, { who: "you", at: null, text: "Make 6-9 the case studies.", cited: true }, { who: "claude", at: null, text: "Done for 6 and 7; 8 and 9 next." }] };

// A session long enough to be cut, windowed as the server reads it (library.mjs readExchange): 2 before the cited message and 3 after, 4 more
// each side per Show more, and `more` while anything is left out.
const LONG = Array.from({ length: 41 }, (_, i) => ({ who: i % 2 ? "claude" : "you", at: null, text: i === 20 ? "The cited ask." : `Message ${i + 1}.` }));
const cut = (k) => { const from = Math.max(0, 20 - 2 - 4 * k), to = Math.min(LONG.length, 20 + 1 + 3 + 4 * k);
  return { ...SESSION_READ, more: from > 0 || to < LONG.length, messages: LONG.slice(from, to).map((m, i) => ({ ...m, ...(from + i === 20 ? { cited: true } : {}) })) }; };

function makeCtx() {
  const ctx = { posts: [], reads: [], href: R.href, go: () => {}, lead: null, has: () => false, refreshSidebar: () => {} };
  ctx.api = async (path, init) => {
    if (init?.method === "POST") { ctx.posts.push({ path, body: init.body }); return ctx.answer ?? { ok: true, outcome: "sent", id: "qitem-x" }; }
    ctx.reads.push(path);
    if (path.startsWith("/api/places/work/plan?")) return PLAN;
    if (path.startsWith("/api/places/work/list?")) return { ok: true, items: [], bookkeeping: [] };
    if (path.startsWith("/api/places/library/session?") && new URLSearchParams(path.split("?")[1]).get("ref")?.startsWith("/long")) return { ...SESSION_READ, more: false,
      messages: [...Array.from({ length: 24 }, (_, i) => ({ who: i % 2 ? "claude" : "you", at: null, text: `Earlier message ${i + 1}. `.repeat(8) })), { who: "you", at: null, text: "The cited ask, far down.", cited: true }, { who: "claude", at: null, text: "Its answer." }] };
    if (path.startsWith("/api/places/library/session?") && new URLSearchParams(path.split("?")[1]).get("ref")?.startsWith("/cut")) return cut(Number(new URLSearchParams(path.split("?")[1]).get("more")));
    if (path.startsWith("/api/places/library/session?")) { const more = new URLSearchParams(path.split("?")[1]).get("more"); return more === "1" ? { ...SESSION_READ, more: false, messages: [...SESSION_READ.messages, { who: "you", at: null, text: "And slide 10?" }] } : SESSION_READ; }
    if (path === "/api/places/machines/") return { ok: true, machines: [] };
    return { ok: true };
  };
  return ctx;
}

window.harness = {};
window.harness.run = async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const ctx = makeCtx(), ctrl = new AbortController();
  await work.main($("#main"), { mission: "deck", project: "mine" }, ctx, ctrl.signal);
  await wait(50);
  const rows = $$(".lib-row");
  check("three rows, one per line, labelled Done, Open and Next", rows.length === 3 && rows.map((r) => text($(".lib-lab", r))).join(",") === "Done,Open,Next", rows.map((r) => text(r)).join(" | "));
  check("the progress line at the top", /12 of 48 so far/.test(text($(".lib-progress"))), text($(".lib-progress")));
  check("the title as the person says it", text($("h1")) === "Client deck", text($("h1")));
  check("no chats offer when the server doesn't offer it (a network binding, or an unread list)", !$("[data-chats-offer]"));
  const chat = $(".lib-row[data-section=done] .lib-meta a");
  check("a chat source opens its link in a new tab, with ↗", chat?.getAttribute("href") === "https://claude.ai/chat/abc" && chat.target === "_blank" && text(chat).endsWith("↗"), chat?.outerHTML);
  const see = $("[data-session-link]");
  check("a Code session source is 'See the session', no ↗, into the drawer", text(see) === "See the session" && !text(see.parentElement).includes("↗") && /peek=session%3A/.test(see.getAttribute("href")), see?.outerHTML);
  check("an inferred line isn't marked (Not right? puts a wrong guess right)", !/inferred|best guess/i.test(text($(".lib-row[data-section=open]"))), text($(".lib-row[data-section=open]")));
  const rest = getComputedStyle($(".lib-row .lib-nr"));
  check("Not right? is quiet at rest: muted, no underline", rest.textDecorationLine === "none" && rest.color !== getComputedStyle($(".lib-row .lib-text")).color, `${rest.textDecorationLine} ${rest.color}`);
  // The rows sit in Work's page width without spilling.
  check("no row spills past the page", rows.every((r) => r.scrollWidth <= r.clientWidth + 1), rows.map((r) => `${r.scrollWidth}/${r.clientWidth}`).join(" "));

  // Not right?: a real button, its choices, focus, Esc.
  let nr = $(".lib-row[data-section=open] .lib-nr");
  nr.click(); await wait(60);
  nr = $(".lib-row[data-section=open] .lib-nr");
  const menu = $("#" + nr.getAttribute("aria-controls"));
  check("Not right? opens: aria-expanded, its four choices", nr.getAttribute("aria-expanded") === "true" && menu && $$("[role=menuitem]", menu).map(text).join(",") === "Already done,Not mine,Wrong project,Edit", menu?.outerHTML);
  check("focus moves into the choices", document.activeElement?.closest(".lib-menu") === menu, document.activeElement?.outerHTML);
  check("the focused choice shows the kit's ring", getComputedStyle(document.activeElement).outlineStyle === "solid", getComputedStyle(document.activeElement).outline);
  document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
  await wait(60);
  nr = $(".lib-row[data-section=open] .lib-nr");
  check("Esc closes it and focus returns to Not right?", nr.getAttribute("aria-expanded") === "false" && !$(".lib-menu") && document.activeElement === nr, document.activeElement?.outerHTML);
  // Wrong project lists the other project.
  nr.click(); await wait(60);
  $$(".lib-menu [role=menuitem]").find((b) => text(b) === "Wrong project").click(); await wait(60);
  check("Wrong project lists the other project", $$(".lib-menu [role=menuitem]").map(text).join(",") === "Portfolio site", text($(".lib-menu")));
  $(".lib-menu .lib-back").click(); await wait(60);
  // Edit inline.
  $$(".lib-menu [role=menuitem]").find((b) => text(b) === "Edit").click(); await wait(60);
  const input = $(".lib-menu .lib-edit");
  check("Edit is inline, with the line's words to change", input && input.value === "Client deck, slides 6-9." && document.activeElement === input, input?.value);
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); await wait(60);
  check("Esc leaves Edit too", !$(".lib-menu"));

  // A choice: held for Undo at the main area's foot, never success words yet; Undo sends nothing.
  $(".lib-row[data-section=open] .lib-nr").click(); await wait(60);
  $$(".lib-menu [role=menuitem]").find((b) => text(b) === "Already done").click(); await wait(60);
  const host = $("#main > .lib-toast-host");
  check("held, with Undo, the last thing in the main area, and no 'Got it' yet", host && host === $("#main").lastElementChild && /Sending this to your Operator in a moment\./.test(text(host)) && !/Got it/.test(text(host)) && !!$("[data-undo]", host), host?.outerHTML);
  $("[data-undo]", host).click(); await wait(60);
  check("Undo: it says nothing was sent", /Undone\. Nothing was sent\./.test(text($("#main > .lib-toast-host"))));
  await wait(5300);
  check("and nothing was sent after the hold", ctx.posts.length === 0, JSON.stringify(ctx.posts));
  // Again, without Undo: held about 5 seconds, then sent once.
  $(".lib-row[data-section=next] .lib-nr").click(); await wait(60);
  $$(".lib-menu [role=menuitem]").find((b) => text(b) === "Not mine").click();
  await wait(4500);
  check("held: not sent at 4.5 s", ctx.posts.length === 0);
  await wait(900);
  check("sent once after the hold, naming the line exactly", ctx.posts.length === 1 && ctx.posts[0].path === "/api/places/library/correction" && ctx.posts[0].body.choice === "notMine"
    && ctx.posts[0].body.line === cited.next[0].raw && ctx.posts[0].body.slice === "01-slides" && ctx.posts[0].body.mission === "deck" && ctx.posts[0].body.project === "mine", JSON.stringify(ctx.posts));
  await wait(60);
  check("'Got it…' once the host answers it was taken", /Got it\. Your Operator will file it this way from now on\./.test(text($("#main > .lib-toast-host"))), text($("#main > .lib-toast-host")));
  // An answer that doesn't say whether it was taken: unknown, and no Try again (it could send it twice).
  ctx.answer = { ok: false, outcome: "unknown", why: "x" };
  $(".lib-row[data-section=open] .lib-nr").click(); await wait(60);
  $$(".lib-menu [role=menuitem]").find((b) => text(b) === "Already done").click();
  await wait(5400);
  const un = $("#main > .lib-toast-host");
  check("unknown: said plainly, with no Try again", /couldn't confirm the correction was sent/.test(text(un)) && !/Got it/.test(text(un)) && !$$("button", un).some((b) => text(b) === "Try again"), un?.outerHTML);
  ctx.answer = null;

  // The session, in the drawer.
  const dr = $("#drawer");
  const head = await work.peek(dr, { kind: "session", ref: "/home/me/.claude/projects/-site/a1.jsonl#2048" }, ctx, ctrl.signal);
  await wait(50);
  check("the drawer's title: the folder and the date", head?.kind === "Code session" && /^~\/projects\/site · /.test(head?.name ?? ""), JSON.stringify(head));
  check("the exchange, the cited part marked", $$(".lib-msg", dr).length === 4 && text($(".lib-msg.cited .lib-say", dr)) === "Make 6-9 the case studies.", text(dr));
  // Copy: a real button drawn as a link; after a click it reads "Copied" for about 2 s, then its words come back.
  let clip = null; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (t) => { clip = t; } } });
  const copy = $("[data-copy-path]", dr);
  check("Copy the session's path is a real button drawn as a link", copy?.tagName === "BUTTON" && copy.type === "button" && copy.classList.contains("or-link") && text(copy) === "Copy the session's path", copy?.outerHTML);
  copy.click(); await wait(80);
  check("after a click it copies the path and reads Copied", clip === "/home/me/.claude/projects/-site/a1.jsonl" && text($("[data-copy-path]", dr)) === "Copied", `${clip} ${text($("[data-copy-path]", dr))}`);
  await wait(2100);
  check("then its words come back", text($("[data-copy-path]", dr)) === "Copy the session's path", text($("[data-copy-path]", dr)));
  $$("button", dr).find((b) => text(b) === "Show more").click(); await wait(80);
  check("Show more reads a wider part, and goes when there's no more", $$(".lib-msg", dr).length === 5 && !$$("button", dr).some((b) => text(b) === "Show more"), text(dr));
  // A session long enough to be cut: Show more under the last message and above Copy, for as long as something is left out.
  const drc = document.createElement("div"); drc.id = "drawer"; dr.replaceWith(drc);
  await work.peek(drc, { kind: "session", ref: "/cut.jsonl#1" }, ctx, ctrl.signal); await wait(80);
  const placed = () => { const msgs = $$(".lib-msg", drc), sm = $("[data-more]", drc), cp = $("[data-copy-path]", drc);
    return !!sm && !!cp && sm.getBoundingClientRect().top >= msgs.at(-1).getBoundingClientRect().bottom && sm.getBoundingClientRect().bottom <= cp.getBoundingClientRect().top
      && sm.compareDocumentPosition(cp) === Node.DOCUMENT_POSITION_FOLLOWING; };
  check("a cut read: Show more under the last message, above Copy the session's path", $$(".lib-msg", drc).length === 6 && placed(), text(drc));
  $("[data-more]", drc).click(); await wait(80);
  check("Show more widens it, and stays while it's still cut", $$(".lib-msg", drc).length === 14 && placed(), `${$$(".lib-msg", drc).length}`);
  for (let i = 0; i < 4 && $("[data-more]", drc); i++) { $("[data-more]", drc).click(); await wait(80); }
  check("once nothing is left out, Show more goes", $$(".lib-msg", drc).length === LONG.length && !$("[data-more]", drc), `${$$(".lib-msg", drc).length}`);
  drc.replaceWith(dr);
  check("the drawer's body draws no title of its own: the shell's drawer head shows the one peek returns", !$("h1, h2, .vhk", dr), dr.innerHTML.slice(0, 200));
  // A long session: the cited part is brought into view in the drawer's own scroll; the page and the main area under it don't move.
  const before = [document.scrollingElement.scrollTop, $("#main").scrollTop];
  const dr2 = document.createElement("div"); dr2.id = "drawer"; dr.replaceWith(dr2);   // a fresh drawer body, as the shell makes per peek
  await work.peek(dr2, { kind: "session", ref: "/long.jsonl#1" }, ctx, ctrl.signal); await wait(120);
  const c = $(".lib-msg.cited", dr2)?.getBoundingClientRect(), b = dr2.getBoundingClientRect();
  check("a cited part far down is scrolled into the drawer's view", dr2.scrollTop > 0 && c && c.top >= b.top && c.bottom <= b.bottom, `${dr2.scrollTop} ${JSON.stringify(c)} ${JSON.stringify(b)}`);
  check("only the drawer scrolled: the page and the main area stay put", document.scrollingElement.scrollTop === before[0] && $("#main").scrollTop === before[1], JSON.stringify(before));
  ctrl.abort();
  return out;
};
window.harnessReady = true;
