// A card with one action of its own (i.action): a network can raise a card in an agent's name that asks the person to do one thing, such as
// connect a chat. It reads from that agent, with its words, its one action and Later, and nothing to answer or refuse (no answer box, Done,
// Ask or Decline). Once closed, History shows its closing words (i.closedLine), never "an answer was recorded".
import test from 'node:test'; import assert from 'node:assert/strict';
import needsPlace, { isActionCard } from '../web/places/needs/index.mjs';
import { fakeEl } from './browser/tpl-string.mjs';

const ADVISOR = 'advisor-lead@kernel@studio-box';
const card = (extra = {}) => ({ id: 'card-chat-next-abc123', layer: 'current', state: 'pending', open: true, title: 'Connect a chat so you can talk to me',
  body: "I'm on Studio box with Operator and builder. Connect a chat you already use, such as Claude or ChatGPT, and you can ask us for things from it.",
  asker: { kind: 'agent', address: ADVISOR, name: 'advisor-lead', rig: 'kernel' }, from: { kind: 'unknown', address: 'network-hub@n-x' },
  action: { label: 'Connect a chat', href: '/account?n=net1&connect=add' }, assignee: { kind: 'you', address: 'p@external' }, ...extra });
async function draw(items, layer = 'current', open = '') {
  const prev = globalThis.document; globalThis.document = { querySelector: () => ({}) };
  globalThis.CSS ??= { escape: (x) => String(x).replace(/["\\]/g, "\\$&") };   // the browser's, for an open card's focus
  try {
    const el = fakeEl({ innerHTML: '', addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] });
    const data = { known: true, viewKey: 'v-1', items, counts: { current: items.length }, workstreams: [], canWrite: true, canAnswer: true };
    await needsPlace.main(el, { stream: 'all', layer, ...(open ? { open } : {}) }, { api: async () => data, store: { get: (_k, f) => f }, href: () => '/', badge() {} }, new AbortController().signal);
    return el.innerHTML;
  } finally { if (prev === undefined) delete globalThis.document; else globalThis.document = prev; }
}
const cardHtml = (html) => html.split('data-action-card=')[1]?.split('</article>')[0] ?? '';

test('an open action card: from the agent it speaks for, its words, its one action and Later; nothing to answer or refuse', async () => {
  const c = cardHtml(await draw([card()]));
  assert.match(c, /Connect a chat so you can talk to me/);
  // The network raises this card in its Studio, where studio-box is another computer: its Advisor reads with its place (#5330's kernel
  // names), never "your Advisor", and its address is the name's title.
  assert.match(c, /from <span title="advisor-lead@kernel@studio-box">Advisor · studio-box<\/span>/, 'from the Advisor, never from the network hub');
  assert.doesNotMatch(c, /your Advisor/);
  assert.doesNotMatch(c, /network-hub/);
  assert.match(c, /I'm on Studio box with Operator and builder\./);
  assert.match(c, /<a class="or-btn small primary" data-card-action href="\/account\?n=net1&amp;connect=add">Connect a chat<\/a>/);
  assert.match(c, /data-layer="later"[^>]*>Later</);
  for (const x of [/Decline/, /data-answer-open/, /data-done=/, /data-tstart/, /data-ask=/, /Or answ/]) assert.doesNotMatch(c, x, String(x));
});

test('saved for later: Bring back in place of Later, the action still there', async () => {
  const c = cardHtml(await draw([card({ layer: 'later' })], 'later'));
  assert.match(c, /data-card-action/);
  assert.match(c, /data-layer="current"[^>]*>Bring back</);
});

test('closed (History): Done, its closing words, and no action', async () => {
  const c = cardHtml(await draw([card({ layer: 'decided', state: 'done', open: false, closedLine: 'Claude 1 joined, so you can talk to Advisor there.' })], 'decided'));
  assert.match(c, /class="chip ok">Done</);
  assert.match(c, /data-closed-line>Claude 1 joined, so you can talk to Advisor there\.</);
  assert.doesNotMatch(c, /data-card-action|Later|an answer was recorded|details aren't available/i);
});

test("a page of the site outside Studio loads whole (target _self), so the shell never routes it inside Studio; a Studio place stays routed", async () => {
  const c = cardHtml(await draw([card({ action: { label: 'Connect a chat', href: '/account?n=net1&connect=add', page: true } })]));
  assert.match(c, /data-card-action href="\/account\?n=net1&amp;connect=add" target="_self">Connect a chat<\/a>/);
  const plain = cardHtml(await draw([card()]));
  assert.doesNotMatch(plain, /target=/, "a plain action has no target: the shell routes it as any Studio link");
  // The shell's own rule: a same-site link is routed inside Studio only when it has no target.
  const shell = (await import('node:fs')).readFileSync(new URL('../web/shell/app.mjs', import.meta.url), 'utf8');
  assert.match(shell, /h\.startsWith\("\/"\) && !h\.startsWith\("\/\/"\)[^\n]*!t\.target[^\n]*e\.preventDefault\(\); go\(h\);/);
});

test('an external action opens in a new tab, marked ↗', async () => {
  const c = cardHtml(await draw([card({ action: { label: 'Open Claude', href: 'https://claude.ai', external: true } })]));
  assert.match(c, /data-card-action href="https:\/\/claude\.ai" target="_blank" rel="noopener">Open Claude ↗<\/a>/);
});

test("an item with questions keeps its answer controls even when it carries an action: the action card is for nothing to answer", async () => {
  const q = card({ ask: { questions: [{ id: "q1", question: "Ship it?", options: [{ id: "y", label: "Ship" }, { id: "n", label: "Wait" }] }] } });
  assert.equal(isActionCard(q), false);
  const html = await draw([q]);
  assert.doesNotMatch(html, /data-action-card=/, "drawn as a question card");
  assert.match(html, /Ship it\?|data-pick=|data-answer-open=/, "its answer controls are there");
  assert.equal(isActionCard(card({ ask: { intent: "decision", questions: [] } })), false, "a decision isn't an action card");
  assert.equal(isActionCard(card({ revision: "r1" })), false, "a decision revision isn't either");
});

test("a malformed action counts as no action: the item draws exactly as an ordinary card", async () => {
  for (const action of [{ label: "Go" }, { href: "", label: "Go" }, { href: "/x", label: "  " }, { href: 7, label: "Go" }, "nope"]) {
    const it = card({ action });
    assert.equal(isActionCard(it), false, JSON.stringify(action));
    const html = await draw([it]);
    assert.doesNotMatch(html, /data-action-card=/, JSON.stringify(action));
  }
  assert.equal(isActionCard(card()), true, "a usable action with nothing to answer is still the action card");
});

test("keyboard triage reaches an action card: its header is the same focusable target as every card's (arrow keys, L for Later)", async () => {
  const html = await draw([card()]);
  assert.match(html, /<div class="hd" data-open="card-chat-next-abc123" role="button" tabindex="0" aria-expanded="false"/);
});

test("the selected action card is marked open, so a focused feed never dims it; the others aren't", async () => {
  const html = await draw([card(), card({ id: 'card-other-1', title: 'Another' })], 'current', 'card-chat-next-abc123');
  assert.match(html, /<article class="ask-card open" data-action-card="card-chat-next-abc123"/);
  assert.match(html, /<article class="ask-card" data-action-card="card-other-1"/);
  assert.match(html, /data-open="card-chat-next-abc123" role="button" tabindex="0" aria-expanded="true"/);
});

test("a refused Later or Bring back is said on the action card, as on any card (the page's note for that card)", async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../web/places/needs/index.mjs', import.meta.url), 'utf8');
  assert.match(src, /if \(isActionCard\(i\)\) return actionCard\(i, r, data, named, notes\.get\(keyOf\(i\)\) \?\? null\);/);
  assert.match(src, /n\?\.outcome === "refused" && typeof n\.why === "string" && n\.why \? html`<p class="warn" role="status" data-refused>\$\{n\.why\}<\/p>`/);
  // The layer write's refusal is stored under the card's own key (the Later button's data-id); signed out, the page says that instead.
  assert.match(src, /if \(res\.ok === false && !res\.signedOut\) notes\.set\(ds\.id, \{ outcome: "refused", why: res\.why \}\)/);
});
