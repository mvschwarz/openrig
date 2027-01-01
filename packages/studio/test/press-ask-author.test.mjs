// The bar over a Press piece (Studio's frame, never inside the agent's page): "Made by <author> · <time>". An author this Studio can talk
// to (an agent on its roster with a conversation) is a link to that conversation, with "Ask <author> about this" beside it, which opens
// the conversation with the piece named in its box. A person, an agent not on this Studio's roster (removed, or on another machine), or
// one with no conversation here stays plain text, with no Ask. Front pages, journals and posts alike.
import test from "node:test";
import assert from "node:assert/strict";
import home, { barTpl, PWORDS } from "../web/places/home/index.mjs";
import agentsPlace, { kept as browserStore, setConversationDraft, takeArrival } from "../web/places/agents/index.mjs";
import { agentsOf } from "../web/places/work/list.mjs";
import { fakeEl, toHtml } from "./browser/tpl-string.mjs";

const AUTHOR = "checkout-lead@harbor";
// The shell's href: the place's own address under its path (app.mjs href).
const ctx = { href: (/** @type {any} */ t) => (t.agent ? `/agents${agentsPlace.href(t)}` : "/") };
const roster = (/** @type {any} */ extra = {}) => agentsOf({ agents: [{ id: AUTHOR, name: "checkout-lead", app: "claude-code", capabilities: { conversation: true }, ...extra }] });
const crumbs = [{ label: "Thu 3 Dec", link: "/home/2026-12-03" }, { label: "Checkout" }];
const post = (author = AUTHOR) => ({ kind: "post", date: "2026-12-03", crumbs, piece: { kind: "post", date: "2026-12-03", slug: "checkout", rev: 1, rel: "2026-12-03/posts/checkout.md", title: "Checkout", author, at: null } });
const front = { kind: "front-page", date: "2026-12-03", crumbs, piece: { kind: "front-page", date: "2026-12-03", slug: "front-page", rev: 2, rel: "2026-12-03/front-page.r2.html", title: "The morning page", author: AUTHOR, at: null } };
const journal = { kind: "journal", date: "2026-12-03", crumbs, piece: { kind: "journal", date: "2026-12-03", slug: "booking", rev: 1, rel: "2026-12-03/journals/booking.html", title: "Booking", author: AUTHOR, at: null } };
const CONV = "/agents/checkout-lead%40harbor";

test("the words", () => {
  assert.equal(PWORDS.askAbout("checkout-lead"), "Ask checkout-lead about this");
  assert.equal(PWORDS.aboutPiece("post", "Checkout", "2026-12-03/posts/checkout.md"), "About your post “Checkout” (2026-12-03/posts/checkout.md): ");
});

test("an agent author this Studio can talk to: its name links to its conversation, and Ask <author> about this names the piece", () => {
  assert.equal(ctx.href({ agent: AUTHOR, tab: "conv" }), CONV, "the agent page's Conversation tab (its default)");
  const bar = toHtml(barTpl(post(), roster(), {}, ctx));
  assert.match(bar, new RegExp(`Made by <span class="v2-mark"[^]*?<\/svg><\/span><a class="or-link" href="${CONV}" data-author-link aria-label="checkout-lead's conversation"><b>checkout-lead</b></a></span>`), "the link says where it goes");
  assert.match(bar, new RegExp(`</span><a class="or-btn small" href="${CONV}" data-ask-author="${AUTHOR}" data-ask-about="About your post “Checkout” \\(2026-12-03/posts/checkout\\.md\\): ">Ask checkout-lead about this</a>`));
  assert.doesNotMatch(bar, /→<\/a>/, "no arrow on Ask");
  // Front pages and journals the agent wrote, the same, each naming its own piece and file.
  assert.match(toHtml(barTpl(front, roster(), {}, ctx)), /data-ask-about="About your front page “The morning page” \(2026-12-03\/front-page\.r2\.html\): ">Ask checkout-lead about this</);
  assert.match(toHtml(barTpl(journal, roster(), {}, ctx)), /data-ask-about="About your journal “Booking” \(2026-12-03\/journals\/booking\.html\): ">Ask checkout-lead about this</);

  // A version that can't be read (an older ?r=N) is named by its own file, never the slot's newest.
  const broken = { ...post(), broken: { rel: "2026-12-03/posts/checkout.r1.md", reasons: ["Its first line isn't a title."] }, piece: { ...post().piece, rev: 2, rel: "2026-12-03/posts/checkout.r2.md" } };
  assert.match(toHtml(barTpl(broken, roster(), {}, ctx)), /data-ask-about="About your post “Checkout” \(2026-12-03\/posts\/checkout\.r1\.md\): "/);
});

test("an author this Studio can't reach stays plain, with no Ask: not on the roster, no conversation here, a person, or no roster read", () => {
  const plain = (/** @type {string} */ h) => { assert.match(h, /Made by (?:<span class="v2-mark"[^]*?<\/svg><\/span>)?<b>[^<]+<\/b><\/span>/, h); assert.doesNotMatch(h, /data-author-link|data-ask-author|about this/, h); };
  plain(toHtml(barTpl(post(), new Map(), {}, ctx)));                                        // not on this Studio's roster (removed, or another machine's)
  plain(toHtml(barTpl(post(), roster({ capabilities: { conversation: false } }), {}, ctx)));  // listed, but its conversation can't be opened here
  plain(toHtml(barTpl(post("maya@external"), roster(), {}, ctx)));                           // a person
  plain(toHtml(barTpl(post(), roster())));                                                   // a bar drawn with no Studio to link through
});

test("pressing Ask puts the piece in the author's Conversation box (the Welcome asks' own way), and its link opens that conversation", async () => {
  const kept = new Map();
  const c = { ...ctx, lead: null, workspace: "W", go() {}, live() {}, api: async () => ({ ok: false, why: "Not now." }), store: { get: (/** @type {string} */ k, /** @type {any} */ d) => (kept.has(k) ? kept.get(k) : d), set: (/** @type {string} */ k, /** @type {any} */ v) => kept.set(k, v) } };
  const el = fakeEl({ innerHTML: "", addEventListener() {}, querySelector: () => null });
  await home.main(el, {}, c, new AbortController().signal);
  const about = PWORDS.aboutPiece("post", "Checkout", "2026-12-03/posts/checkout.md");
  const attrs = /** @type {Record<string, string>} */ ({ "data-ask-author": AUTHOR, "data-ask-about": about });
  el.onclick({ target: { closest: (/** @type {string} */ s) => (s === "[data-ask-author]" ? { getAttribute: (/** @type {string} */ k) => attrs[k] ?? null } : null) } });
  assert.equal(browserStore(c).get(`draft:${JSON.stringify([AUTHOR, ""])}`), about, "the box holds the piece, the person's to send or change");
  assert.ok(browserStore(c).get(`arrive:${AUTHOR}`), "the Conversation takes the box's focus when it opens");
});

test("a second Ask replaces an earlier Ask's unsent words, but never words the person typed or changed", () => {
  const kept = new Map();
  const c = { ...ctx, workspace: "W", store: { get: (/** @type {string} */ k, /** @type {any} */ d) => (kept.has(k) ? kept.get(k) : d), set: (/** @type {string} */ k, /** @type {any} */ v) => kept.set(k, v) } };
  const box = () => browserStore(c).get(`draft:${JSON.stringify([AUTHOR, ""])}`);
  const A = PWORDS.aboutPiece("post", "Checkout", "2026-12-03/posts/checkout.md"), B = PWORDS.aboutPiece("journal", "Booking", "2026-12-03/journals/booking.html");
  assert.equal(setConversationDraft(c, AUTHOR, A), true);
  // Back without sending, then Ask on another piece by the same author: the box names the new piece, and no "already had words" notice.
  assert.equal(setConversationDraft(c, AUTHOR, B), true, "Studio's own unsent words are replaced");
  assert.equal(box(), B);
  assert.deepEqual(takeArrival(c, AUTHOR), { kept: false, send: false });
  // The person adds their question to it and leaves without sending: a later Ask keeps their words and says so.
  browserStore(c).set(`draft:${JSON.stringify([AUTHOR, ""])}`, `${B}is it done?`);
  assert.equal(setConversationDraft(c, AUTHOR, A), false, "the person's own words are kept");
  assert.equal(box(), `${B}is it done?`);
  assert.deepEqual(takeArrival(c, AUTHOR), { kept: true, send: false });
});
