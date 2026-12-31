// A long conversation record pages back a window at a time: the conversation provider (box-chat) answers olderFrom (where the record
// goes further back) and a generation token; Studio's conversation and earlier routes, and a paired agent's /current, take
// ?before=<olderFrom>&after=<line>&generation=<token> and pass them on; the page puts each older window above, under "Show earlier
// messages". A definite refusal (Core kept no record of the session) reaches the page as Core's code, so it says so once, with no Try
// again. The provider here is invented: these are the answers a paging box-chat gives, and an older one (no olderFrom) pages nothing.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { createHost, forgetPairedSessions } from "../server/host.mjs";
import { readFailWords, CONV_LINK_SLOW_LONG_MS, SESSION_WORDS, EARLIER_FOR_GOOD, OLDER_READS, earlierSaid, olderPage, olderWords, skippedMessageWords, gapPages, GAP_PAGES, foldThread, SEARCH_WORDS, SEARCH_ON_MS, sizeWords } from "../web/places/agents/index.mjs";
import { pageQuery, pairedConversationApi } from "../web/places/agents/machine-seat.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "W", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {} };
const AGENTS = [{ key: "agent-aaa", seat: "lead@team", runtime: "claude-code", logicalId: "lead.orch", available: true, conversation: "conv-1", state: "running" }];
const SEAT = encodeURIComponent("work-builder@peerwork");

/** A host over a fake box-chat: answer(verb, options) for each earlier read; every call is recorded. */
async function serve(t, answer) {
  const calls = [];
  const chat = { handle: async (req, verb, body, options) => { calls.push({ verb, options, headers: req.headers });
    if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
    if (verb === "remote/peer/work-builder@peerwork/sessions") return [200, { supported: true, host: "peer", sessions: [{ id: "01PCUR", current: true, startedAt: "2026-12-19T10:00:00.000Z" }, { id: "01POLD", current: false }] }];
    return answer(verb, options) ?? [200, { messages: [] }]; } };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }) };
  const cfg = { origins: [], dataDir: null, ...CFG };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const srv = http.createServer(h); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const origin = `http://127.0.0.1:${srv.address().port}`;
  await (await fetch(`${origin}/api/studio/agents`)).json();
  const get = async (/** @type {string} */ p) => { const r = await fetch(origin + p); return { status: r.status, body: await r.json() }; };
  return { calls, get };
}

test("an oversized message retains its position and size through Studio; its notice names only an available terminal", async (t) => {
  const { get } = await serve(t, (verb) => (/\/earlier\//.test(verb) ? [200, { messages: [
    { from: "user", text: "before" }, { id: "long-1", from: "user", text: "", skipped: "too_long", bytes: 1572870 }, { from: "agent", text: "after" },
  ] }] : null));
  for (const path of [`/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD`, `/api/studio/machines/peer/agents/${SEAT}/current`]) {
    const { body } = await get(path);
    assert.equal(body.messages.length, 3);
    assert.deepEqual(body.messages[1], { id: "long-1", from: "me", text: "", skipped: "too_long", bytes: 1572870, at: "" });
  }
  assert.equal(skippedMessageWords(true), "One message here is too long to show in Studio. Open this agent's terminal to read it.");
  assert.equal(skippedMessageWords(false), "One message here is too long to show in Studio.");
});

test("gapPages: a gap fills only when its pages reach the line the page already has; anything else is not used", async () => {
  // Pages of 10 bytes from before 200 down to after 100: the last page answers no olderFrom (it reached after).
  const asked = [];
  const read = async (page) => { asked.push(page.before); const b = page.before; return b - 10 <= page.after ? { ok: true, messages: [`m${b}`] } : { ok: true, messages: [`m${b}`], olderFrom: b - 10 }; };
  const whole = await gapPages(read, { before: 200, after: 100, generation: "0123456789abcdef" });
  assert.equal(whole.ok, true);
  assert.deepEqual(whole.messages, ["m110", "m120", "m130", "m140", "m150", "m160", "m170", "m180", "m190", "m200"], "oldest first, each once");
  // Longer than GAP_PAGES: not ok, no partial rows, and it stops at the bound.
  asked.length = 0;
  const long = await gapPages(read, { before: 100000, after: 0 });
  assert.deepEqual([long.ok, long.messages, asked.length], [false, [], GAP_PAGES]);
  // A failed page, or one that doesn't move toward after: not ok, nothing kept.
  let n = 0;
  assert.deepEqual(await gapPages(async (p) => (n++ ? { ok: false } : { ok: true, messages: ["a"], olderFrom: p.before - 10 }), { before: 200, after: 100 }), { ok: false, messages: [] });
  assert.deepEqual(await gapPages(async (p) => ({ ok: true, messages: ["a"], olderFrom: p.before }), { before: 200, after: 100 }), { ok: false, messages: [] });
  assert.deepEqual(await gapPages(async () => ({ ok: true, messages: ["a"], olderFrom: 100 }), { before: 200, after: 100 }), { ok: false, messages: [] });
  assert.deepEqual(await gapPages(async () => { throw new Error("down"); }, { before: 200, after: 100 }), { ok: false, messages: [] });
});

test("the earlier routes take before, after and generation to box-chat, and carry olderFrom and generation back", async (t) => {
  forgetPairedSessions?.();
  const msg = (text) => ({ from: "agent", text, at: "2026-12-19T09:00:00.000Z" });
  const { calls, get } = await serve(t, (verb, o) => (/\/earlier\//.test(verb)
    ? [200, { session: "x", windowed: true, generation: "0123456789abcdef", ...(o?.before === undefined ? { olderFrom: 5000 } : o.before > 1000 ? { olderFrom: 1000 } : {}), messages: [msg(`${verb} ${o?.before ?? "newest"}`)] }] : null));
  const earlier = (q) => get(`/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD${q}`);
  // The newest window: olderFrom and the generation come back.
  let r = await earlier("");
  assert.deepEqual([r.body.ok, r.body.olderFrom, r.body.generation, r.body.messages.length], [true, 5000, "0123456789abcdef", 1]);
  assert.equal("before" in (calls.at(-1).options ?? {}), false, "no before: box-chat reads the newest window");
  // A page back.
  r = await earlier("&before=5000&generation=0123456789abcdef");
  assert.deepEqual(calls.at(-1).options, { before: 5000, generation: "0123456789abcdef" });
  assert.equal(r.body.olderFrom, 1000);
  r = await earlier("&before=1000&after=10&generation=0123456789abcdef");
  assert.deepEqual(calls.at(-1).options, { before: 1000, after: 10, generation: "0123456789abcdef" });
  assert.equal("olderFrom" in r.body, false, "the record's start: nothing further back");
  // Anything that isn't a plain offset or token never reaches box-chat.
  const earlierCalls = () => calls.filter((c) => /\/earlier\//.test(c.verb)).length, before = earlierCalls();
  for (const q of ["&before=-1", "&before=1.5", "&before=abc", "&before=99999999999999999", "&after=3", "&before=5&after=6", "&before=5&generation=XYZ", "&generation=0123456789abcdef"]) {
    const bad = await earlier(q);
    assert.deepEqual([bad.status, bad.body.ok], [400, false], q);
  }
  assert.equal(earlierCalls(), before, "nothing malformed was passed on");
  // A paired agent's earlier session and its current one: the same.
  r = await get(`/api/studio/machines/peer/agents/${SEAT}/earlier?session=01POLD&before=5000&generation=0123456789abcdef`);
  { const { pressMs: pm, ...opts } = calls.at(-1).options; assert.ok(pm > 0 && pm <= 9500, `a paired read carries the time its answer has left (${pm})`); assert.deepEqual([calls.at(-1).verb, opts], ["remote/peer/work-builder@peerwork/earlier/01POLD", { before: 5000, generation: "0123456789abcdef" }]); }
  assert.equal(r.body.olderFrom, 1000);
  r = await get(`/api/studio/machines/peer/agents/${SEAT}/current`);
  assert.deepEqual([r.body.current, r.body.olderFrom, r.body.generation], [true, 5000, "0123456789abcdef"], "the current conversation says where it goes further back");
  r = await get(`/api/studio/machines/peer/agents/${SEAT}/current?before=5000&after=10&generation=0123456789abcdef`);
  { const { pressMs: pm, ...opts } = calls.at(-1).options; assert.ok(pm > 0 && pm <= 9500, `a paired read carries the time its answer has left (${pm})`); assert.deepEqual([calls.at(-1).verb, opts], ["remote/peer/work-builder@peerwork/earlier/01PCUR", { before: 5000, after: 10, generation: "0123456789abcdef" }], "the current session's id, paged back"); }
  assert.equal((await get(`/api/studio/machines/peer/agents/${SEAT}/current?before=x`)).status, 400);
  // Only a well-formed olderFrom and token pass on.
  const odd = await serve(t, (verb) => (/\/earlier\//.test(verb) ? [200, { olderFrom: -4, generation: "not a token", messages: [] }] : null));
  const o = await odd.get(`/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD`);
  assert.deepEqual(["olderFrom" in o.body, "generation" in o.body], [false, false]);
});

test("a session Core kept no record of: box-chat's code reaches the page, which says so once, with no Try again", async (t) => {
  // What box-chat answers now for Core's 409 unsupported_runtime (its code kept), and what it answered before (the code dropped).
  let answer = [404, { result: "unavailable", reason: "No record of that earlier session was kept.", error: "unsupported_runtime" }];
  const { get } = await serve(t, (verb) => (/\/earlier\//.test(verb) ? answer : null));
  const local = async () => (await get(`/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD`)).body;
  const paired = async () => (await get(`/api/studio/machines/peer/agents/${SEAT}/earlier?session=01POLD`)).body;
  for (const read of [local, paired]) {
    const r = await read();
    assert.deepEqual([r.ok, r.error], [false, "unsupported_runtime"]);
    assert.deepEqual(earlierSaid(r, "lead"), ["lead's earlier session can't be opened here: no record of it was kept.", false], "no Try again");
  }
  // Another definite refusal: can't be opened, no Try again.
  answer = [404, { result: "unavailable", reason: "That earlier session isn't this agent's.", error: "session_not_for_node" }];
  assert.deepEqual(earlierSaid(await local(), "lead"), ["lead's earlier session can't be opened here.", false]);
  // The old answer, with Core's code dropped, read as passing: "just now" and a Try again that could never work.
  answer = [404, { result: "unavailable", reason: "That earlier session isn't this agent's." }];
  assert.deepEqual(earlierSaid(await local(), "lead"), ["Couldn't read lead's earlier session just now.", true]);
});

test("olderPage: the window ending at before goes above; empty windows are read past, a few per press; a failure keeps Core's code", async () => {
  // A record of five windows: [0] is the oldest. Window 2 holds no messages (one long tool output).
  const windows = [{ messages: ["a", "b"] }, { messages: ["c"], olderFrom: 100 }, { messages: [], olderFrom: 200 }, { messages: ["d", "e"], olderFrom: 300 }, { messages: ["f"], olderFrom: 400 }];
  const at = { 100: 0, 200: 1, 300: 2, 400: 3 };
  const asked = [];
  const read = async (page) => { asked.push(page); const w = windows[at[page.before]]; return { ok: true, messages: w.messages.map((text) => ({ from: "agent", text })), ...(w.olderFrom !== undefined ? { olderFrom: w.olderFrom } : {}) }; };
  let all = ["f"], from = 400;
  while (from !== undefined) {
    const p = await olderPage(read, { before: from, generation: "0123456789abcdef" });
    assert.equal(p.ok, true);
    all = [...p.messages.map((m) => m.text), ...all]; from = p.olderFrom;
  }
  assert.deepEqual(all, ["a", "b", "c", "d", "e", "f"], "every message once, in order");
  assert.deepEqual(asked.map((x) => x.before), [400, 300, 200, 100], "the empty window was read past in the same press");
  assert.ok(asked.every((x) => x.generation === "0123456789abcdef"), "each read names the generation it started on");
  // A run of empty windows longer than OLDER_READS: the press stops with the place to go on from.
  let n = 0;
  const empty = await olderPage(async (page) => { n++; return { ok: true, messages: [], olderFrom: page.before - 1 }; }, { before: 1000 });
  assert.deepEqual([n, empty.ok, empty.messages, empty.olderFrom], [OLDER_READS, true, [], 1000 - OLDER_READS]);
  // A failure: Core's code, or none.
  assert.deepEqual(await olderPage(async () => ({ ok: false, error: "record_changed" }), { before: 5 }), { ok: false, error: "record_changed" });
  assert.deepEqual(await olderPage(async () => { throw new Error("down"); }, { before: 5 }), { ok: false });
});

test("a page back that fails: 'just now' with Try again, or for good with no Try again", () => {
  assert.deepEqual(olderWords({ ok: false }), ["Couldn't read the earlier messages just now.", true]);
  assert.deepEqual(olderWords({ ok: false, error: "older_core_too_slow" }), [SESSION_WORDS.olderTooSlow, true], "a slow link to an older OpenRig says so, with Try again");
  assert.deepEqual(olderWords({ ok: false, error: "read_too_slow" }), [SESSION_WORDS.olderSlowLink, true], "a read too slow for the link, the Core's reads not yet known, says only that");
  assert.deepEqual(olderWords({ ok: false, error: "record_unreadable" }), ["Couldn't read the earlier messages just now.", true]);
  // Gone: a record moved aside and put back keeps its generation (the file's device, inode and birth time), so Try again can help.
  assert.deepEqual(olderWords({ ok: false, error: "record_gone" }), ["Couldn't read the earlier messages just now.", true]);
  assert.deepEqual(olderWords({ ok: false, gone: true }), ["Couldn't read the earlier messages just now.", true]);
  for (const error of ["record_changed", "invalid_before", "record_truncated", "unsupported_runtime"]) assert.deepEqual(olderWords({ ok: false, error }), ["These earlier messages can't be opened here.", false], error);
  assert.ok(EARLIER_FOR_GOOD.has("record_changed") && EARLIER_FOR_GOOD.has("invalid_before"), "box-chat's own two");
  assert.equal(SESSION_WORDS.older, "Show earlier messages");
  assert.equal(SESSION_WORDS.olderReading, "Reading earlier messages…");
  assert.equal(SESSION_WORDS.later, "Show later messages");
  assert.equal(SESSION_WORDS.laterReading, "Reading later messages…");
  assert.equal(SESSION_WORDS.laterCant, "Couldn't read the later messages just now.");
  assert.equal(pageQuery({ before: 42 }), "before=42");
  assert.equal(pageQuery({ before: 42, after: 7, generation: "0123456789abcdef" }), "before=42&after=7&generation=0123456789abcdef");
  assert.equal(pageQuery(null), ""); assert.equal(pageQuery({ before: "42" }), "");
});

test("a paired agent's Conversation: its read says where it goes further back, and older reads the window ending there", async () => {
  const calls = [];
  const ctx = { api: async (u) => { calls.push(u);
    if (/only=typing/.test(u)) return { ok: true, typing: "on" };
    if (/\/current$/.test(u)) return { ok: true, current: true, olderFrom: 9000, generation: "0123456789abcdef", messages: [{ from: "agent", text: "newest" }] };
    if (/\/current\?before=9000/.test(u)) return { ok: true, current: true, olderFrom: 4000, generation: "0123456789abcdef", messages: [{ from: "agent", text: "older" }] };
    if (/\/current\?before=4000/.test(u)) return { ok: true, none: true };
    if (/\/current\?before=1/.test(u)) return { ok: false, why: "x", error: "record_unreadable" };
    return null; } };
  const api = pairedConversationApi(ctx, { machine: "peer", seat: "work-builder@peerwork", agent: "work-builder", machineName: "Peer box" });
  assert.deepEqual(await api.read({}), { canSend: true, messages: [{ from: "agent", text: "newest" }], olderFrom: 9000, generation: "0123456789abcdef" });
  assert.deepEqual(await api.older({ before: 9000, generation: "0123456789abcdef" }, {}), { ok: true, messages: [{ from: "agent", text: "older" }], olderFrom: 4000, generation: "0123456789abcdef" });
  assert.ok(calls.includes(`/api/studio/machines/peer/agents/${SEAT}/current?before=9000&generation=0123456789abcdef`));
  assert.deepEqual(await api.older({ before: 4000 }, {}), { ok: false, error: "record_changed" }, "the seat stopped since: no current session to page through");
  assert.deepEqual(await api.older({ before: 1 }, {}), { ok: false, error: "record_unreadable" });
  assert.equal(typeof api.earlier, "function");
  await api.earlier("01POLD", {}, { before: 77, generation: "0123456789abcdef" });
  assert.equal(calls.at(-1), `/api/studio/machines/peer/agents/${SEAT}/earlier?session=01POLD&before=77&generation=0123456789abcdef`);
});

test("the page: Show earlier messages above the earlier session and the paired thread; the reader's place kept; send matching untouched", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const fold = src.slice(src.indexOf("const earlierEl = "), src.indexOf("const draw = async ({ local = false } = {}) => {"));
  // The earlier session: its first answer's olderFrom and generation; each press reads the window ending there and goes above.
  assert.match(fold, /got = r\.messages; olderFrom = Number\.isSafeInteger\(r\.olderFrom\) \? r\.olderFrom : undefined; gen = typeof r\.generation === "string" \? r\.generation : "";/);
  assert.match(fold, /olderPage\(\(page\) => api\.earlier\(prev\.id, \{ signal \}, page\), \{ before: olderFrom, \.\.\.\(gen \? \{ generation: gen \} : \{\}\) \}\)/);
  assert.match(fold, /const box = earlierEl\.querySelector\("\[data-earlier-msgs\]"\), fromEnd = box \? box\.scrollHeight - box\.scrollTop : 0;\s*got = \[\.\.\.\(p\.messages \?\? \[\]\), \.\.\.\(got \?\? \[\]\)\]; olderFrom = p\.olderFrom; paint\(\);\s*if \(box\) box\.scrollTop = box\.scrollHeight - fromEnd;/, "prepended, the reader stays put");
  assert.match(fold, /<div class="v2a-earlier-msgs" data-earlier-msgs>\$\{olderBar\(\)\}\$\{unsureGot \? [^\n]*?: nothing\}\$\{earlierTpl\(got\)\}<\/div>/, "the button sits above its messages (an unconfirmed page between, said so)");
  assert.match(fold, /if \(!p\.ok\) \{ \[olderErr, olderRetry\] = olderWords\(p\); paint\(\); return; \}/);
  // The paired thread: its read's olderFrom keeps the pages above in step; they draw above the window; Send matching keeps to the window.
  const draw = src.slice(src.indexOf("const draw = async ({ local = false } = {}) => {"), src.indexOf("const send = async (text, fromBox, again = null) => {"));
  assert.match(draw, /if \(!local && paging\) olderSync\(r\);/);
  assert.match(draw, /const loaded = older\.pages\.length \? older\.pages\.flatMap\(\(p\) => p\.messages\) : \[\];\s*const view = loaded\.length \? \[\.\.\.loaded, \.\.\.messages\] : messages;/);
  assert.match(draw, /shown = messages;/, "send matching sees only the newest window");
  assert.match(draw, /const keys = messageKeys\(view\);/);
  // Each loaded page draws into its own block, the newest window into one more; a block renders only when its signature changes.
  assert.match(draw, /if \(sig !== k\.sig\) \{ drawBlock\(k\.el, parts\[i\], !!p\.unconfirmed\); k\.sig = sig; \}/);
  assert.match(draw, /if \(nsig !== newestSig\) \{ drawBlock\(f\.newest, parts\[ends\.length\]\); newestSig = nsig; \}/);
  assert.match(draw, /render\(olderBar\(\), f\.earlier\); render\(hello, f\.hello\);\n\s+render\(html`\$\{laterBar\(\)\}\$\{paging && older\.unsure \? html`<p class="sub" role="note" data-history-unsure>\$\{SESSION_WORDS\.unsureGap\}<\/p>` : nothing\}`, f\.later\);/);
  // The reader's place: the row at the top goes back where it was after a draw that changed what's above it.
  assert.match(draw, /const anchor = atEnd \? null : visibleAnchor\(\);/);
  assert.match(draw, /else if \(anchor\?\.el\.isConnected\) scroll\.scrollTop \+= anchor\.el\.getBoundingClientRect\(\)\.top - scroll\.getBoundingClientRect\(\)\.top - anchor\.at;/);
  const more = src.slice(src.indexOf("const olderMore = async () => {"), src.indexOf("const laterMore = async () => {"));
  assert.match(more, /const p = [^\n]*\(w \? await gapPages\(readOlder, next\.page\) : await olderPage\(readOlder, next\.page\)\);/, "a page let go above is read again with its own window; else a new page back");
  assert.match(more, /if \(epoch !== older\.epoch \|\| \(w \? older\.above\.at\(-1\) !== w : older\.from !== before\)\) \{ draw\(\{ local: true \}\); return; \}/, "a press that no longer fits is dropped");
  assert.match(more, /keepCapped\(capPages\(\[page, \.\.\.dropUnsure\("top"\)\], \{ end: "bottom", reader: 0 \}\)\);/, "past the cap, the bottom pages go");
  const later = src.slice(src.indexOf("const laterMore = async () => {"), src.indexOf("const olderBar = () =>"));
  assert.match(later, /const p = next\.forward \? await Promise\.resolve\(api\.later\?\.\(next\.page, \{ signal \}\)\)[^\n]*\n\s*: await gapPages\(readOlder, /, "an exact window read again; an open one read forward");
  assert.match(later, /if \(!p\.ok\) \{ older\.laterErr = SESSION_WORDS\.laterCant; draw\(\{ local: true \}\); return; \}/);
  assert.match(later, /const to = next\.forward && Number\.isSafeInteger\(p\.laterFrom\) && p\.laterFrom > w\.from && p\.laterFrom < w\.to \? p\.laterFrom : w\.to;\s*older\.below = to < w\.to \? \[\{ \.\.\.w, from: to \}, \.\.\.older\.below\.slice\(1\)\] : older\.below\.slice\(1\);/, "an open window keeps what's left of it, open");
  assert.match(later, /const kept = dropUnsure\("bottom"\);\n\s+keepCapped\(capPages\(\[\.\.\.kept, mint\(w\.from, to, p\.messages \?\? \[\]\)\], \{ end: "top", reader: kept\.length \}\)\);/, "past the cap, the top pages go");
  // What the newest window leaves behind as it moves on is read again, stopped at frontier, and joins the pages above (or the windows let
  // go below them): no hole.
  const sync = src.slice(src.indexOf("const olderSync = ("), src.indexOf("const olderMore = async () => {"));
  assert.match(sync, /const gap = await gapPages\(\(page\) => api\.older\?\.\(page, \{ signal \}\), \{ before: target, after: stop, \.\.\.\(gen \? \{ generation: gen \} : \{\}\) \}\);/, "the gap is read whole by gapPages, or not used");
  assert.match(sync, /else if \(!gap\.ok \|\| older\.frontier !== stop\) olderReset\(target, gen\);\s*else \{\s*Object\.assign\(older, addGap\(older, gap\.pages \?\? \[\], mint, older\.reading\)\); older\.frontier = target; older\.unsure = false; older\.v\+\+;/);
  // A newest window that moves on again while a gap is read is kept and synced once that gap lands, so nothing between them is left as a hole.
  assert.match(sync, /if \(older\.filling\) \{ older\.next = r; return; \}/, "kept while a gap is read");
  // Taken before a reset could clear it, and synced whether the gap was read or not (a failed gap read kept it too).
  assert.match(sync, /const again = older\.next; older\.next = null;\s*(?:\/\/[^\n]*\n\s*)+if \(gap\.unconfirmed && older\.frontier === stop\)[^\n]*\n\s*(?:\/\/[^\n]*\n\s*)+else if \(!gap\.ok \|\| older\.frontier !== stop\) olderReset\(target, gen\);[\s\S]{0,600}?if \(again\) olderSync\(again\);/, "synced when it lands, even after a failed gap read");
  assert.match(sync, /if \(epoch !== older\.epoch\) \{ older\.next = null; if \(!signal\.aborted\) void draw\(\{ local: true \}\); return; \}/, "dropped when the paging started again (and the page redraws)");
  // Nothing folds or continues across the unread stretch that pages let go below the loaded run leave before the newest window.
  assert.match(draw, /const gap = older\.below\.length && loaded\.length \? loaded\.length : 0, gapAt = gap \? view\[gap\] : null;\s*const entries = foldThread\(view, keys, gap\);/);
  assert.match(draw, /if \(p && m && m !== gapAt && p\.from === "agent"/, "a reply after the gap never reads as continuing the one before it");
  assert.match(sync, /if \(step\.kind === "reset"\) \{ olderReset\(from, gen, r\.messages \?\? \[\]\); return; \}/, "a new record starts again (syncStep; widening-window retention is exercised in the browser)");
  assert.match(sync, /olderSyncStep\(r\);\s*older\.loaded = true;\s*if \(waitingHit && !older\.filling\) \{/, "after any read (with or without olderFrom), a hit that waited opens, unless a gap fill is pending (it opens when that ends)");
  // This machine's agents page back through Studio's own conversation route; only the full Conversation does (a wall's tile doesn't).
  assert.match(src, /older: \/\*\* @type \{null \| \(\(page: any, o: any\) => Promise<any>\)\} \*\/ \(\(page, o\) => ctx\.api\(`\$\{base\}\/conversation\?\$\{pageQuery\(page\)\}`, o\)\),/);
  assert.match(src, /const paging = v2 && typeof api\.older === "function";/);
});

test("this machine's agent's current conversation: its read says where it goes further back, and ?before pages it through box-chat", async (t) => {
  const msg = (text) => ({ from: "agent", text, at: "2026-12-19T09:00:00.000Z" });
  const { calls, get } = await serve(t, (verb, o) => {
    if (verb !== "agent-aaa") return null;
    if (o?.before === 3) return [409, { result: "unavailable", reason: "The original conversation changed or couldn't be confirmed. Existing work is kept.", error: "record_changed" }];
    return [200, { messages: [msg(o?.before === undefined ? "newest" : `before ${o.before}`)], generation: "0123456789abcdef", ...(o?.before === undefined ? { olderFrom: 9000 } : o.before > 4000 ? { olderFrom: 4000 } : {}) }];
  });
  const conv = (q = "") => get(`/api/studio/agents/${encodeURIComponent("lead@team")}/conversation${q}`);
  let r = await conv();
  assert.deepEqual([r.body.canSend, r.body.olderFrom, r.body.generation, r.body.messages.map((m) => m.text)], [true, 9000, "0123456789abcdef", ["newest"]]);
  const reads = () => calls.filter((c) => c.verb === "agent-aaa");
  assert.equal("before" in reads().at(-1).options, false, "the thread's own read: the newest window");
  assert.equal(reads().at(-1).headers["x-openrig-conversation"], "conv-1", "the selected conversation, as before");
  r = await conv("?before=9000&generation=0123456789abcdef");
  assert.deepEqual([reads().at(-1).options.before, reads().at(-1).options.generation, reads().at(-1).headers["x-openrig-conversation"]], [9000, "0123456789abcdef", "conv-1"]);
  assert.deepEqual(r.body, { ok: true, olderFrom: 4000, generation: "0123456789abcdef", messages: [{ from: "agent", text: "before 9000", at: "2026-12-19T09:00:00.000Z" }] });
  r = await conv("?before=4000&after=10&generation=0123456789abcdef");
  assert.deepEqual([reads().at(-1).options.after, "olderFrom" in r.body], [10, false], "after passes; the record's start has no olderFrom");
  // A page back that's refused: 200 with Core's or box-chat's code, so the page can say it for good.
  r = await conv("?before=3");
  assert.deepEqual([r.status, r.body.ok, r.body.error], [200, false, "record_changed"]);
  const n = reads().length;
  for (const q of ["?before=-1", "?after=4", "?before=5&after=9", "?generation=0123456789abcdef", "?before=5&generation=nope"]) assert.equal((await conv(q)).status, 400, q);
  assert.equal(reads().length, n, "nothing malformed reached box-chat");
});

test("ordinary native message ids survive every history route, even when the words repeat", async (t) => {
  forgetPairedSessions?.();
  const messages = [{ id: "native-at-100", from: "user", text: "same words" }, { id: "native-at-200", from: "agent", text: "same words" }];
  const { get } = await serve(t, () => [200, { messages, olderFrom: 100, generation: "0123456789abcdef" }]);
  for (const route of [
    `/api/studio/agents/${encodeURIComponent("lead@team")}/conversation`,
    `/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD`,
    `/api/studio/machines/peer/agents/${SEAT}/current`,
    `/api/studio/machines/peer/agents/${SEAT}/earlier?session=01POLD`,
  ]) {
    const r = await get(route);
    assert.equal(r.status, 200, route);
    assert.deepEqual(r.body.messages.map((m) => m.id), ["native-at-100", "native-at-200"], route);
    assert.deepEqual(r.body.messages.map((m) => m.text), ["same words", "same words"]);
  }
});

test("an older conversation provider (no olderFrom, no generation, its old refusals): nothing to page, and today's words", async (t) => {
  forgetPairedSessions?.();
  // What a provider without paging answers: the newest window alone; it ignores before/after/generation, and its refusals carry no code.
  let refusal = false;
  const { get } = await serve(t, (verb) => (refusal && /\/earlier\//.test(verb) ? [404, { result: "unavailable", reason: "That earlier session isn't this agent's." }]
    : [200, { windowed: true, messages: [{ id: "n1", from: "agent", text: "newest" }] }]));
  for (const route of [
    `/api/studio/agents/${encodeURIComponent("lead@team")}/conversation`,
    `/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD`,
    `/api/studio/machines/peer/agents/${SEAT}/current`,
    `/api/studio/machines/peer/agents/${SEAT}/earlier?session=01POLD`,
  ]) {
    const r = await get(route);
    assert.equal(r.status, 200, route);
    assert.deepEqual(["olderFrom" in r.body, "generation" in r.body], [false, false], `${route}: no olderFrom, so the page offers no Show earlier messages`);
  }
  refusal = true;
  const r = (await get(`/api/studio/agents/${encodeURIComponent("lead@team")}/earlier?session=01OLD`)).body;
  assert.equal("error" in r, false);
  assert.deepEqual(earlierSaid(r, "lead"), ["Couldn't read lead's earlier session just now.", true], "the words it said before paging");
});

test("foldThread: OpenRig's checks on either side of an unread stretch never fold into one; across loaded pages they still do", () => {
  const check = (n) => ({ id: `c${n}`, from: "other", handoff: true, sender: "OpenRig", text: `Stuck sweep: queue-stuck on qitem-${n}`, at: "2026-12-26T08:00:00Z" });
  const said = (n) => ({ id: `a${n}`, from: "agent", text: `Reply ${n}`, at: "2026-12-26T08:00:00Z" });
  const msgs = [said(1), check(2), check(3), check(4), said(5)], keys = msgs.map((m) => m.id);
  const stuck = (es) => es.filter((e) => e.stuck).map((e) => e.stuck.map((m) => m.id));
  assert.deepEqual(stuck(foldThread(msgs, keys)), [["c2", "c3", "c4"]], "no gap: one fold");
  assert.deepEqual(stuck(foldThread(msgs, keys, 3)), [["c2", "c3"], ["c4"]], "a gap before c4: the newest window's check stays below it");
  assert.equal(foldThread(msgs, keys, 3).flatMap((e) => e.stuck ?? (e.m ? [e.m] : e.run ?? [])).length, msgs.length, "every message once");
});

test("search and a page forward: the routes take find / forward to box-chat, and pass back only known-shaped hits and places", async (t) => {
  forgetPairedSessions?.();
  const { calls, get } = await serve(t, (verb, o) => {
    if (o?.find !== undefined) return [200, { generation: "0123456789abcdef", search: { supported: true, scannedFrom: o.findUntil ? 0 : 900, done: !!o.findUntil, hits: [
      { offset: 4000, id: "m-abc123", from: "user", at: "2026-12-26T09:00:00.000Z", snippet: "where is the zebra" },
      { offset: 3000, from: "agent", skipped: "too_long", bytes: 2000000 },
      { offset: -1, from: "agent", snippet: "bad" }, { offset: 2000, id: "not an id", from: "robot", at: "never", snippet: "x".repeat(900) }] } }];
    if (o?.forward !== undefined) return [200, { generation: "0123456789abcdef", laterFrom: o.forward + 100, messages: [{ id: "m-def", from: "agent", text: "after the hit", at: "2026-12-26T09:00:00.000Z" }] }];
    return /\/earlier\//.test(verb) || verb === "agent-aaa" ? [200, { generation: "0123456789abcdef", olderFrom: 5000, messages: [] }] : null;
  });
  const conv = (q) => get(`/api/studio/agents/${encodeURIComponent("lead@team")}/conversation?${q}`);
  let r = await conv("find=zebra");
  assert.equal(r.body.ok, true, JSON.stringify([r.status, r.body, calls.at(-1)]));
  assert.deepEqual(calls.at(-1).options.find, "zebra");
  assert.deepEqual(r.body.hits, [
    { offset: 4000, from: "user", id: "m-abc123", at: "2026-12-26T09:00:00.000Z", snippet: "where is the zebra" },
    { offset: 3000, from: "agent", skipped: "too_long" },
    { offset: 2000, from: "agent", snippet: "x".repeat(400) },
  ]);
  assert.deepEqual([r.body.scannedFrom, r.body.done, r.body.generation], [900, false, "0123456789abcdef"]);
  r = await conv("find=zebra&findUntil=900&generation=0123456789abcdef&tools=1");
  assert.deepEqual(calls.at(-1).options.find, "zebra");
  assert.deepEqual([calls.at(-1).options.findUntil, calls.at(-1).options.generation, calls.at(-1).options.tools], [900, "0123456789abcdef", true]);
  assert.equal(r.body.done, true);
  r = await conv("forward=1200&forwardUntil=5000&generation=0123456789abcdef");
  assert.deepEqual([calls.at(-1).options.forward, calls.at(-1).options.forwardUntil, calls.at(-1).options.generation], [1200, 5000, "0123456789abcdef"]);
  assert.deepEqual([r.body.ok, r.body.laterFrom, r.body.messages.map((m) => m.text)], [true, 1300, ["after the hit"]]);
  // Nothing malformed reaches box-chat.
  const asked = () => calls.filter((c) => c.verb === "agent-aaa").length, n = asked();
  for (const q of ["find=", "find=%20%20", `find=${"z".repeat(101)}`, "find=z&findUntil=0", "find=z&findUntil=-3", "find=z&tools=yes", "find=z&generation=XYZ", "forward=-1", "forward=1.5", "forward=10&forwardUntil=5"]) {
    const bad = await conv(q);
    assert.deepEqual([bad.status, bad.body.ok], [400, false], q);
  }
  assert.equal(asked(), n, "nothing malformed was passed on");
  // A paired agent's current session searches and pages forward the same way.
  r = await get(`/api/studio/machines/peer/agents/${SEAT}/current?find=zebra`);
  assert.deepEqual([calls.at(-1).verb, calls.at(-1).options.find, r.body.ok, r.body.current], ["remote/peer/work-builder@peerwork/earlier/01PCUR", "zebra", true, true]);
  r = await get(`/api/studio/machines/peer/agents/${SEAT}/current?forward=10&forwardUntil=5000`);
  assert.deepEqual([calls.at(-1).options.forward, r.body.laterFrom], [10, 110]);
  // A conversation provider that can't search: said as that.
  const old = await serve(t, (verb) => (verb === "agent-aaa" ? [200, { generation: "0123456789abcdef", search: { supported: false } }] : null));
  const o = await old.get(`/api/studio/agents/${encodeURIComponent("lead@team")}/conversation?find=zebra`);
  assert.deepEqual([o.body.ok, o.body.supported], [false, false]);
});

test("a search that hasn't matched goes on by itself for SEARCH_ON_MS, saying how far back it has looked", () => {
  assert.equal(SEARCH_ON_MS, 30_000);
  assert.equal(SEARCH_WORDS.further("20 Dec", "1.2 GB", "5.0 GB"), "Searching further back to 20 Dec · 1.2 GB of 5.0 GB…");
  assert.equal(SEARCH_WORDS.further("", "", ""), "Searching further back…");
  assert.deepEqual([sizeWords(5.0e9), sizeWords(1.24e9), sizeWords(340e6), sizeWords(800)], ["5.0 GB", "1.2 GB", "340 MB", "1 KB"]);
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  const run = src.slice(src.indexOf("const searchRun = async"), src.indexOf("const markHit = "));
  assert.match(run, /search\.on = search\.on && !search\.hits\.length && !search\.done && search\.open && Date\.now\(\) < search\.onUntil;/, "only while nothing matched, the search is open and within the time");
  assert.match(run, /if \(asked !== search\.asked\) return;/, "new words drop a scan's answer");
  assert.match(src, /if \(search\.q\.trim\(\) !== search\.asked\) search\.on = false;/, "typing new words stops it");
  assert.match(src, /data-search-close @click=\$\{\(\) => \{ search\.open = false; search\.on = false;/, "closing stops it");
});

test("a first read cut by a slow link names the machine and says it's trying again, and after a minute that it can take a while", () => {
  const slow = { ok: false, why: "x", error: "conversation_too_slow" };
  assert.equal(readFailWords(slow, "Studio Mac", 1000, 2000), "The link to Studio Mac is too slow to read this conversation just now. Trying again…");
  assert.equal(readFailWords(slow, "Studio Mac", 1000, 1000 + CONV_LINK_SLOW_LONG_MS), "The link to Studio Mac is too slow to read this conversation just now. Trying again… This can take a while over a slow link. Studio keeps trying.");
  assert.equal(readFailWords(slow, undefined, null, 5), "The link to that machine is too slow to read this conversation just now. Trying again…");
  assert.equal(readFailWords({ ok: false, why: "Core refused it." }, "Studio Mac", null, 5), "The conversation couldn't be read: Core refused it.", "anything else, as before");
});

// A provider that ignores the place asked for (an older one after a rollback, with a paging tab still open) sends its newest messages with no
// paging token. Taken as the asked window they'd show twice and close a stretch still unread, so they're never that window: they come back
// marked unconfirmed, with no place to read on from (the page shows them, says so, and keeps the stretch unread). Another record's token is
// refused, as a read that failed. A valid final page (no olderFrom) still passes.
test("a page back or forward with no token comes back unconfirmed with no place to read on; another record's is refused; on every route", async (t) => {
  forgetPairedSessions?.();
  let gen = null;   // null: the provider sends no token; a string: that token
  const { get } = await serve(t, () => [200, { windowed: true, ...(gen ? { generation: gen } : {}), messages: [{ id: "n1", from: "agent", text: "newest" }] }]);
  const T = "0123456789abcdef", L = encodeURIComponent("lead@team");
  const routes = [`/api/studio/agents/${L}/conversation?before=5000&generation=${T}`, `/api/studio/agents/${L}/earlier?session=01OLD&before=5000&generation=${T}`,
    `/api/studio/machines/peer/agents/${SEAT}/current?before=5000&generation=${T}`, `/api/studio/machines/peer/agents/${SEAT}/earlier?session=01POLD&before=5000&generation=${T}`,
    `/api/studio/agents/${L}/conversation?forward=200&forwardUntil=900&generation=${T}`, `/api/studio/agents/${L}/earlier?session=01OLD&forward=200&generation=${T}`];
  for (const route of routes) {
    gen = null; let r = await get(route);
    assert.deepEqual([r.status, r.body.ok, r.body.unconfirmed, r.body.messages?.[0]?.text, "olderFrom" in r.body, "laterFrom" in r.body, "generation" in r.body], [200, true, true, "newest", false, false, false], `${route}: no token`);
    gen = "fedcba9876543210"; r = await get(route);
    assert.deepEqual([r.body.ok, r.body.error], [false, "window_unconfirmed"], `${route}: another record's token`);
    gen = T; r = await get(route);
    assert.equal(r.body.ok, true, `${route}: its own token, and no olderFrom (a final page)`);
  }
  // Not paged (the newest window): no token needed, as before.
  gen = null;
  assert.equal((await get(`/api/studio/agents/${L}/earlier?session=01OLD`)).body.ok, true);
});

// A machines list that failed (machines.mjs: { machines: [], why }) is a slow link, never "that machine isn't connected": only a complete list
// can say a machine is absent (CodeRabbit on #5312).
test("a paired agent's read when the machines list failed: a slow link, never 'not connected'; a complete list without it still is", async (t) => {
  const make = async (list) => {
    const chat = { handle: async (req, verb) => (verb === "roster" ? [200, { groups: [{ agents: AGENTS }] }] : [200, { messages: [] }]) };
    const machines = { machines: async () => list, agents: async () => ({ status: 404, body: {} }) };
    const cfg = { origins: [], dataDir: null, ...CFG };
    const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) });
    const srv = http.createServer(h); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
    const r = await fetch(`http://127.0.0.1:${srv.address().port}/api/studio/machines/peer/agents/${SEAT}/current`);
    return { status: r.status, body: await r.json() };
  };
  const failed = await make({ machines: [], why: "The machines couldn't be read just now." });
  assert.deepEqual([failed.status, failed.body.ok, failed.body.error], [200, false, "conversation_too_slow"]);
  const complete = await make({ machines: [{ id: "other", name: "other" }] });
  assert.equal(complete.status, 404, "a complete list without it: not connected");
});

// A provider that ignores pressMs (an older one) and hangs on the record read: the press still ends at its deadline, as too slow, never left
// waiting (CodeRabbit on #5312).
test("a paired press whose record read hangs ends at its deadline as too slow", async (t) => {
  forgetPairedSessions?.();
  const chat = { handle: async (req, verb) => {
    if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
    if (verb === "remote/peer/work-builder@peerwork/sessions") return [200, { supported: true, host: "peer", sessions: [{ id: "01PCUR", current: true, startedAt: "2026-12-19T10:00:00.000Z" }, { id: "01POLD", current: false, startedAt: "2026-12-18T10:00:00.000Z" }] }];
    if (/\/earlier\//.test(verb)) return new Promise(() => {});   // never answers
    return [200, { messages: [] }]; } };
  const machines = { machines: async () => ({ machines: [{ id: "peer", name: "peerwork" }] }),
    agents: async (_get, id) => (id === "peer" ? { status: 200, body: { machine: { id }, agents: [{ seat: "work-builder@peerwork" }] } } : { status: 404, body: {} }) };
  const cfg = { origins: [], dataDir: null, ...CFG, pairedPressMs: 600, pairedOpenMs: 600 };
  const h = await createHost(cfg, { boxChat: chat, accessGate: null, places: { machines }, fetchImpl: async () => new Response("{}", { status: 404 }) });
  const srv = http.createServer(h); await new Promise((r) => srv.listen(0, "127.0.0.1", r)); t.after(() => srv.close()); cfg.port = srv.address().port;
  const o = `http://127.0.0.1:${srv.address().port}`;
  await (await fetch(`${o}/api/studio/agents`)).json();
  for (const p of [`/current?before=5000&generation=0123456789abcdef`, `/earlier?session=01POLD&before=5000&generation=0123456789abcdef`]) {
    const t0 = Date.now(), r = await (await fetch(`${o}/api/studio/machines/peer/agents/${SEAT}${p}`)).json();
    assert.deepEqual([r.ok, r.error], [false, "read_too_slow"], p);
    assert.ok(Date.now() - t0 < 3000, `${p}: ended at its deadline (${Date.now() - t0} ms)`);
  }
});

// Back while a gap fill is pending would restore the saved pages without the stretch it's reading and move the epoch, so the fill's result
// and the newer window queued behind it would be thrown away (CodeRabbit on #5312). Back waits for the fill, as it waits for a press, and the
// search bar redraws when either ends.
test("Back and opening a hit wait for a pending gap fill as for a press, and the page redraws when the fill ends either way", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const was = search\.saved; if \(!was \|\| older\.busy \|\| older\.filling\) return;/);
  assert.equal((src.match(/data-search-back \?disabled=\$\{!!older\.busy \|\| !!older\.filling\}/g) ?? []).length, 2, "both Back buttons wait for it");
  assert.match(src, /searchBusy = !!older\.busy \|\| !!older\.filling;/);
  assert.match(src, /if \(searchBusy !== \(!!older\.busy \|\| !!older\.filling\)\) renderSearch\(\);/);
  // A fill whose result is thrown away still redraws (its Back drawn disabled comes back; a waiting hit opens), and opening a hit waits for a
  // pending fill as for a press, on every path a waiting hit is opened.
  assert.match(src, /if \(epoch !== older\.epoch\) \{ older\.next = null; if \(!signal\.aborted\) void draw\(\{ local: true \}\); return; \}/);
  assert.match(src, /if \(!older\.loaded \|\| older\.busy \|\| older\.filling\) \{ waitingHit = hit;/);
  assert.match(src, /if \(waitingHit && !older\.filling\) \{ const h = waitingHit;/);
  assert.match(src, /if \(waitingHit && older\.loaded && !older\.busy && !older\.filling\) \{ const h = waitingHit;/);
});

// O2 (fail open): a page an older reader sends without its token is shown, marked, with no place further back; a gap it answers stays unread.
test("olderPage shows an unconfirmed page as it came with no place further back; gapPages never fills a gap with one, and hands its messages back", async () => {
  const unsure = { ok: true, unconfirmed: true, messages: [{ id: "n1", from: "agent", text: "newest" }] };
  assert.deepEqual(await olderPage(async () => unsure, { before: 5000, generation: "0123456789abcdef" }), { ok: true, unconfirmed: true, messages: unsure.messages });
  const g = await gapPages(async () => unsure, { before: 5000, after: 4000, generation: "0123456789abcdef" });
  assert.deepEqual([g.ok, g.unconfirmed, g.messages.length, g.shown?.[0]?.text, "pages" in g], [false, true, 0, "newest", false]);
  // After two confirmed pages, an unconfirmed one still fills nothing: the whole gap stays unread.
  let n = 0; const mixed = async (pg) => (++n < 3 ? { ok: true, messages: [{ id: `m${n}`, from: "agent", text: `m${n}` }], olderFrom: pg.before - 100, generation: "0123456789abcdef" } : unsure);
  assert.deepEqual([(await gapPages(mixed, { before: 5000, after: 1000 })).ok, n], [false, 3]);
});

test("the page keeps an unconfirmed page at an edge only, never lets it go as a window, and never drops kept pages for a read with no token", () => {
  const src = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /older\.above = \[\.\.\.older\.above, \.\.\.c\.top\.filter\(real\)\.map\(windowOf\)\]; older\.below = \[\.\.\.c\.bottom\.filter\(real\)\.map\(windowOf\), \.\.\.older\.below\];/, "let go above and below: only real windows");
  assert.match(src, /if \(!gen && older\.gen && \(older\.pages\.length \|\| older\.above\.length \|\| older\.below\.length\)\) \{ if \(!older\.unsure\) \{ older\.unsure = true; older\.v\+\+; \} return; \}\n\s+const step = syncStep/, "no token: kept, said, never reset");
  assert.match(src, /if \(gap\.unconfirmed && older\.frontier === stop\) \{ older\.unsure = true; older\.v\+\+; \}\n(?:\s*\/\/[^\n]*\n)*\s+else if \(!gap\.ok \|\| older\.frontier !== stop\) olderReset\(target, gen\);/, "a gap answered unconfirmed stays unread; the pages stay");
  assert.match(src, /if \(p\.unconfirmed\) \{ const rest = dropUnsure\("top"\); older\.pages = \[mintUnsure\(w \? w\.to : [^\n]+\), \.\.\.rest\]; older\.v\+\+; await draw\(\{ local: true \}\); return; \}/, "Show earlier: shown at the top, from unchanged");
  assert.match(src, /if \(p\.unconfirmed\) \{ const rest = dropUnsure\("bottom"\); older\.pages = \[\.\.\.rest, mintUnsure\(w\.from, [^\n]+\)\]; older\.v\+\+; await draw\(\{ local: true \}\); return; \}/, "Show later: shown at the bottom, the windows below unchanged");
  assert.match(src, /keepCapped\(capPages\(\[page, \.\.\.dropUnsure\("top"\)\]/, "a real page read at the top replaces the unconfirmed one there");
});

test("addGap never joins real messages onto an unconfirmed page, so dropping that page later never takes them with it", async () => {
  const { addGap } = await import("../web/places/agents/history-pages.mjs");
  let id = 0; const mint = (from, to, messages) => ({ id: ++id, from, to, messages, v: 0 });
  const unsure = { id: 100, from: 9000, to: 9000, messages: [{ id: "n1" }], v: 0, unconfirmed: true };
  const r = addGap({ pages: [unsure], below: [] }, [{ from: 9000, to: 9500, messages: [{ id: "g1" }, { id: "g2" }] }], mint);
  assert.equal(r.pages.length, 2, "the gap is its own page");
  assert.deepEqual(r.pages[0], unsure, "the unconfirmed page is left as it was");
  assert.deepEqual(r.pages[1].messages.map((m) => m.id), ["g1", "g2"]);
  assert.equal(r.pages[1].unconfirmed, undefined, "the real page isn't marked unconfirmed");
  // A real last page still grows, as before.
  const real = addGap({ pages: [mint(8000, 9000, [{ id: "a" }])], below: [] }, [{ from: 9000, to: 9500, messages: [{ id: "b" }] }], mint);
  assert.deepEqual(real.pages.map((p) => p.messages.length), [2]);
});

test("a search's highlight falls on the match in the original text, even where lowercasing changes the length", async () => {
  const { foldedHits } = await import("../web/places/agents/index.mjs");
  const cut = (t, q) => foldedHits(t, q).map(([a, b]) => t.slice(a, b));
  assert.deepEqual(cut("İxZ", "x"), ["x"], "İ lowercases to two code units: the x, never the Z");
  assert.deepEqual(cut("Deploy then DEPLOY", "deploy"), ["Deploy", "DEPLOY"]);
  assert.deepEqual(cut("İİ x", "i̇"), ["İ", "İ"], "a needle that is a folded character maps back to that whole character");
  assert.deepEqual(foldedHits("abc", ""), []);
});
