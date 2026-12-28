// Show earlier messages: a long record pages back a window at a time, the reader keeps their place, a failure says so with Try again,
// the newest window moving on is filled in whole (up to GAP_PAGES pages) or the paging starts again, an earlier session pages back the same
// way, and a provider with no olderFrom offers no paging. Also the two refusal lines and the too-long notice. A record here is one line per
// message, 100 bytes each: message i is the line at 100 * i. The answers are invented, as a paging conversation provider gives them.
import { conversation, _forgetConversations } from "/web/places/agents/index.mjs";

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (f) => { for (let n = 0; n < 300; n++) { if (f()) return; await wait(20); } throw Error("browser condition timed out: " + String(f).slice(0, 90)); };
const m = (i) => ({ id: "qa-" + i, from: i % 2 ? "agent" : "me", text: `History message ${i}: — 🐢 ${"words ".repeat(30)}`, at: "2026-12-19T10:00:00.000Z" });
const GEN = "0123456789abcdef";
let readGen = GEN;   // the record's generation the newest read says (a new conversation: another one)
let start = 100, end = 120, fail = false, single = false, reads = 0, olderCalls = 0, mode = "paging", ctrl, olderDelay = 0, failedReads = 0, olderLog = [], holdReads = null, holdOlder = null;
const ctx = { workspace: "qa-history", lead: null, href: () => "#", store: { get: (_k, d) => d, set: () => {} }, api: async () => ({ ok: false }) };
/** The window ending at before (stopped at after): ten messages, or one with `single`. */
const window_ = (p, per) => {
  const hi = p.before / 100, lo = Math.max((p.after ?? 0) / 100, hi - per);
  return { ok: true, messages: Array.from({ length: hi - lo }, (_, i) => m(lo + i)), ...(lo > (p.after ?? 0) / 100 ? { olderFrom: lo * 100 } : {}), generation: GEN };
};
const api = {
  latest: null, plainMs: 100,
  read: async () => { if (holdReads) await holdReads; reads++; return { ok: true, canSend: true, messages: Array.from({ length: end - start }, (_, i) => m(start + i)), ...(mode === "old" ? {} : { olderFrom: start * 100, generation: readGen }) }; },
  sessions: async () => (mode === "refusal" || mode === "earlier" ? { ok: true, supported: true, current: { continuity: "resumed" }, earlier: [{ id: "01OLD" }] } : { ok: true, supported: false }),
  // An earlier session of 30 messages: its newest window holds 20-29, and it pages back ten at a time.
  earlier: async (_id, _o, page) => (mode === "refusal" ? { ok: false, error: "unsupported_runtime" } : page ? window_(page, 10)
    : { ok: true, messages: Array.from({ length: 10 }, (_, i) => m(20 + i)), olderFrom: 2000, generation: GEN }),
  older: async (p) => { olderCalls++; olderLog.push(`${p.before / 100}>${(p.after ?? 0) / 100}`); if (olderDelay) await wait(olderDelay); if (holdOlder) await holdOlder; if (fail) { fail = false; failedReads++; return { ok: false }; } return window_(p, single ? 1 : 10); },
};
const rows = () => [...document.querySelectorAll("#cv .msg:not([data-working])")];
const numbers = () => rows().map((x) => Number(/History message (\d+):/.exec(x.textContent)?.[1])).filter(Number.isFinite);
async function open(terminal = true) {
  ctrl?.abort(); _forgetConversations(); document.querySelector("#host").replaceChildren(); ctrl = new AbortController();
  await conversation(document.querySelector("#host"), { id: "qa-agent", name: "QA agent", capabilities: { terminal } }, {}, ctx, ctrl.signal, { canSend: true, api });
}

window.harness = { run: async () => {
  const out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  await open();
  check("the newest window renders", numbers().length === 20);
  check("Show earlier messages is offered above it", document.querySelector("[data-older-show]")?.textContent === "Show earlier messages", document.querySelector("[data-older-show]")?.textContent);

  const cv = document.querySelector("#cv"); cv.scrollTop = 80;
  const anchor = rows()[2], top = anchor.getBoundingClientRect().top;
  document.querySelector("[data-older-show]").click(); await until(() => numbers().length === 30);
  check("a page back keeps the message the reader was on where it was", Math.abs(anchor.getBoundingClientRect().top - top) <= 2, `${top}->${anchor.getBoundingClientRect().top}`);

  fail = true; document.querySelector("[data-older-show]").click(); await until(() => document.querySelector("[data-older-cant]"));
  const cant = document.querySelector("[data-older-cant]");
  check("a passing failure says so, with Try again", cant.textContent.includes("Couldn't read the earlier messages just now.") && cant.querySelector("button")?.textContent === "Try again", cant.textContent);
  cant.querySelector("button").click(); await until(() => numbers().length === 40);
  check("Try again reads the page, with no duplicates", new Set(numbers()).size === 40);

  const first = rows()[0]; start = 95; const was = reads; await until(() => reads > was); await wait(100);
  check("a widening newest window keeps the earlier history already loaded", numbers()[0] === 80 && numbers().length === 40 && rows()[0] === first, numbers().join(","));

  // A busy record can move on by many pages between reads: up to GAP_PAGES fill in whole; a longer gap starts the paging again.
  single = true; start = 150; end = 220; let calls = olderCalls; await until(() => reads > was + 1); await wait(1000);
  let ns = numbers();
  check("a gap of up to 64 pages fills with no hole", ns.length === 140 && ns.every((v, i) => v === 80 + i), `${ns.length} rows; ${olderCalls - calls} gap reads; ${ns.slice(0, 5)} ... ${ns.slice(-5)}`);
  start = 230; end = 300; calls = olderCalls; const r2 = reads; await until(() => reads > r2); await wait(1000);
  ns = numbers();
  check("a longer gap starts the paging again: no hole and no partial rows", ns.length === 70 && ns.every((v, i) => v === 230 + i) && olderCalls - calls === 64 && !!document.querySelector("[data-older-show]"),
    `${ns.length} rows; ${olderCalls - calls} gap reads; ${ns.slice(0, 5)} ... ${ns.slice(-5)}`);
  single = false;

  // The newest window moves on while a gap read is under way (queued), and that gap read fails: the paging starts again from the gap's
  // start, and the queued window is still synced, so the stretch between them is read too, never a hole.
  { // History loaded first (a page back), so the newest window moving on is a gap to read under it.
    document.querySelector("[data-older-show]")?.click(); await until(() => numbers()[0] === 220);
    olderLog = []; olderDelay = 4000; fail = true; const f0 = failedReads; start = 240; end = 310; const r3 = reads; await until(() => reads > r3);
    start = 250; end = 320; const r4 = reads; await until(() => reads > r4);
    // No newer read until the person has pressed Show earlier (the next newest-window read would heal it on its own).
    let release = () => {}; holdReads = new Promise((r) => { release = r; });
    await until(() => failedReads > f0); olderDelay = 0; await wait(300);
    // Show earlier then reads the stretch just before the newest window: nothing between the two windows is skipped.
    document.querySelector("[data-older-show]")?.click(); await wait(800);
    const n3 = numbers(); holdReads = null; release();
    check("a failed gap read keeps the newer window that queued behind it: Show earlier skips nothing", n3.at(-1) === 319 && n3.length >= 20 && n3.every((v, i) => v === n3[0] + i),
      `${n3.length} rows; ${n3.slice(0, 3)} ... ${n3.slice(-3)}; failed ${failedReads}; reads ${olderLog.join(" ")}`);
    check("(that case's gap read did fail while the newer window waited)", failedReads === f0 + 1, `failed ${failedReads}; reads ${olderLog.join(" ")}`); }

  // An older provider: its read has no olderFrom, so there is nothing to page and no button.
  mode = "old"; start = 100; end = 120; await open(); await wait(100);
  check("with no olderFrom (an older provider) there is no Show earlier messages", numbers().length === 20 && !document.querySelector("[data-older-show]") && !document.querySelector("[data-older]"));

  // An earlier session pages back the same way, inside its fold, and keeps its place.
  mode = "earlier"; await open(); await until(() => document.querySelector("[data-earlier-toggle]"));
  document.querySelector("[data-earlier-toggle]").click(); await until(() => document.querySelector("[data-earlier-msgs] [data-older-show]"));
  const fold = () => [...document.querySelectorAll("[data-earlier-msgs] .msg")].map((x) => Number(/History message (\d+):/.exec(x.textContent)?.[1]));
  check("an earlier session shows its newest window with Show earlier messages above", fold().join() === "20,21,22,23,24,25,26,27,28,29", fold().join());
  document.querySelector("[data-earlier-msgs] [data-older-show]").click(); await until(() => fold().length === 20);
  document.querySelector("[data-earlier-msgs] [data-older-show]").click(); await until(() => fold().length === 30);
  check("its pages go above, in order, to the record's start (then no button)", fold().every((v, i) => v === i) && !document.querySelector("[data-earlier-msgs] [data-older-show]"), fold().join());

  mode = "refusal"; await open(); await until(() => document.querySelector("[data-earlier-toggle]"));
  document.querySelector("[data-earlier-toggle]").click(); await until(() => document.querySelector("[data-earlier-cant]"));
  const no = document.querySelector("[data-earlier-cant]");
  check("a session with no record kept says so for good, with no Try again", no.textContent.includes("QA agent's earlier session can't be opened here: no record of it was kept.") && !no.querySelector("button"), no.textContent);

  for (const terminal of [true, false]) {
    mode = "marker"; const read = api.read;
    api.read = async () => ({ ok: true, canSend: true, messages: [m(1), { id: "skip", from: "me", text: "", skipped: "too_long", bytes: 2000000 }, m(2)] });
    await open(terminal);
    const notice = document.querySelector("[data-skipped-message]");
    check(`the too-long notice ${terminal ? "with" : "without"} a terminal`, notice?.textContent.trim() === "One message here is too long to show in Studio." + (terminal ? " Open this agent's terminal to read it." : ""), notice?.textContent);
    api.read = read;
  }

  // Search: nothing runs until the person searches; a hit opens in place, pages both ways from there, and Back returns.
  mode = "paging"; start = 100; end = 120; fail = false; single = false;
  let searches = 0;
  api.search = async (ask) => { searches++; const k = Number(/message (\d+)/.exec(ask.find)?.[1]);
    return { ok: true, generation: GEN, hits: Number.isFinite(k) ? [{ offset: k * 100, id: "qa-" + k, from: k % 2 ? "agent" : "user", at: "2026-12-19T10:00:00.000Z", snippet: `History message ${k}: …` }] : [], done: true }; };
  // laterUnsure: the page forward comes back without its token (unconfirmed), as an older reader sends it. A flag, since conversation()
  // takes its api when it opens.
  let laterUnsure = false, laterCalls = 0;
  api.later = async (p) => { laterCalls++; if (laterUnsure) return { ok: true, unconfirmed: true, messages: [m(p.forward / 100), m(p.forward / 100 + 1)] };
    const lo = p.forward / 100, until = (p.forwardUntil ?? end * 100) / 100, hi = Math.min(until, lo + 10);
    return { ok: true, messages: Array.from({ length: hi - lo }, (_, i) => m(lo + i)), ...(hi < until ? { laterFrom: hi * 100 } : {}) }; };
  await open(); await until(() => document.querySelector("[data-search-open]"));
  check("Search is offered above the thread, and nothing ran", !!document.querySelector("[data-search-open]") && searches === 0);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q = document.querySelector("[data-search-q]"); q.value = "message 37"; q.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  check("a search lists its hit with who said it", searches === 1 && document.querySelectorAll("[data-search-hit]").length === 1 && document.querySelector("[data-search-count]")?.textContent === "1 match", document.querySelector("[data-search-count]")?.textContent);
  document.querySelector("[data-search-hit]").click(); await until(() => numbers().includes(37));
  check("the hit opens in place: its page forward, then the newest window", numbers().join() === [37, 38, 39, 40, 41, 42, 43, 44, 45, 46, ...Array.from({ length: 20 }, (_, i) => 100 + i)].join(), numbers().join());
  check("after a hit opens, the search folds to one line with Show results and Back", !!document.querySelector("[data-search-folded]") && !document.querySelector("[data-search-hits]") && !!document.querySelector("[data-search-show]") && !!document.querySelector("[data-search-back]"), document.querySelector("#csearch")?.textContent);
  document.querySelector("[data-search-show]").click(); await until(() => document.querySelector("[data-search-hits]"));
  check("Show results opens the list again", !document.querySelector("[data-search-folded]"));
  const hitRow = document.querySelector('[data-mid="qa-37"]');
  check("the hit is marked", hitRow?.classList.contains("v2a-hit") && !!hitRow.querySelector("mark[data-hit]"), hitRow?.outerHTML.slice(0, 200));
  check("Show later messages and Show earlier messages are both offered", !!document.querySelector("[data-later-show]") && !!document.querySelector("[data-older-show]"));
  document.querySelector("[data-later-show]").click(); await until(() => numbers().includes(56));
  check("Show later messages reads on forward from the page", numbers().slice(0, 20).join() === Array.from({ length: 20 }, (_, i) => 37 + i).join(), numbers().slice(0, 20).join());
  // The search bar redrawn while that read is in flight (searching again, here) draws Back disabled; once the read lands, Back works again.
  // Under load the bar redrew mid-read by itself, and Back stayed disabled for good (this step's CI timeout).
  // The read is held on a promise (as holdReads holds the newest read), so a slow runner can't let it land before the check.
  let releaseOlder = () => {}; holdOlder = new Promise((r) => { releaseOlder = r; });
  document.querySelector("[data-older-show]").click(); await wait(50);
  document.querySelector(".v2a-search-form").requestSubmit(); await wait(100);
  check("while a page read is in flight, Back waits (disabled)", document.querySelector("[data-search-back]")?.disabled === true, document.querySelector("[data-search-back]")?.outerHTML);
  holdOlder = null; releaseOlder(); await until(() => numbers()[0] < 37);
  check("once it lands, Back works again", document.querySelector("[data-search-back]")?.disabled === false, document.querySelector("[data-search-back]")?.outerHTML);
  check("Show earlier messages pages back from the hit", numbers()[0] === 27 && numbers().indexOf(37) === 10, numbers().slice(0, 12).join());
  document.querySelector("[data-search-back]").click(); await until(() => !numbers().includes(37));
  check("Back returns to where the person was: the newest window, no stretch to read", numbers().join() === Array.from({ length: 20 }, (_, i) => 100 + i).join() && !document.querySelector("[data-later-show]") && !document.querySelector("[data-search-back]"), numbers().join());
  // A hit already on the page (the newest window holds it): it's marked where it is, and Back is still offered (CodeRabbit on #5312).
  { const q2 = document.querySelector("[data-search-q]") ?? (document.querySelector("[data-search-show]")?.click(), null);
    await until(() => document.querySelector("[data-search-q]") || document.querySelector("[data-search-open]"));
    if (!document.querySelector("[data-search-q]")) { document.querySelector("[data-search-open]")?.click(); await until(() => document.querySelector("[data-search-q]")); }
    const q3 = document.querySelector("[data-search-q]"); q3.value = "message 105"; q3.dispatchEvent(new Event("input"));
    document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector('[data-search-hit="10500"]'));
    document.querySelector('[data-search-hit="10500"]').click(); await until(() => document.querySelector('[data-mid="qa-105"].v2a-hit'));
    check("a hit already on the page is marked in place, and Back is offered", !!document.querySelector("[data-search-back]") && numbers().join() === Array.from({ length: 20 }, (_, i) => 100 + i).join(), document.querySelector("[data-search-folded]")?.outerHTML?.slice(0, 200));
    document.querySelector("[data-search-back]")?.click(); await wait(50); void q2; }
  // A page forward from a hit that comes back without its token (unconfirmed): shown marked at the hit, and the stretch from it to the newest
  // window stays to be read (Show later messages), never counted as read.
  { laterUnsure = true; const callsBefore = laterCalls;
    document.querySelector("[data-search-show]")?.click(); await wait(30);
    if (!document.querySelector("[data-search-q]")) { document.querySelector("[data-search-open]")?.click(); await until(() => document.querySelector("[data-search-q]")); }
    const q4 = document.querySelector("[data-search-q]"); q4.value = "message 37"; q4.dispatchEvent(new Event("input"));
    document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector('[data-search-hit="3700"]'));
    document.querySelector('[data-search-hit="3700"]').click();
    try { await until(() => document.querySelector("[data-page-unsure]")); } catch { /* said in the check below */ }
    check("an unconfirmed page from a hit: shown marked, and Show later messages still reads the stretch to the newest window", !!document.querySelector("[data-page-unsure]") && numbers().slice(0, 2).join() === "37,38" && !!document.querySelector("[data-later-show]"), `${numbers().slice(0, 4).join()} later=${laterCalls - callsBefore} err=${document.querySelector("[data-search-cant]")?.textContent ?? ""} folded=${!!document.querySelector("[data-search-folded]")}`);
    laterUnsure = false; document.querySelector("[data-search-back]")?.click(); await until(() => !numbers().includes(37)); }
  // A word only far back: the search goes on by itself, saying how far it has got, until the hit; Stop stops it.
  let scans = 0;
  api.search = async (ask) => { scans++; await wait(30); const far = scans >= 3;
    return { ok: true, generation: "0123456789abcdef", hits: far ? [{ offset: 500, id: "qa-5", from: "agent", snippet: "History message 5: …" }] : [], scannedFrom: far ? 0 : 9000 - scans * 1000, done: far, scannedAt: "2026-12-19T10:00:00.000Z", total: 10000 }; };
  await open(); document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q2 = document.querySelector("[data-search-q]"); q2.value = "rare words"; q2.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-further]"));
  check("while nothing matches it goes on by itself and says how far back", /Searching further back/.test(document.querySelector("[data-search-further]").textContent) && !!document.querySelector("[data-search-stop]"), document.querySelector("[data-search-further]")?.textContent);
  await until(() => document.querySelector("[data-search-hit]"));
  check("it stops at the first hit, after three scans", scans === 3 && !document.querySelector("[data-search-further]") && document.querySelectorAll("[data-search-hit]").length === 1, `${scans} scans`);
  scans = -100; q2.value = "never"; q2.dispatchEvent(new Event("input")); document.querySelector(".v2a-search-form").requestSubmit();
  await until(() => document.querySelector("[data-search-stop]")); document.querySelector("[data-search-stop]").click(); const at = scans; await wait(300);
  check("Stop stops it", scans <= at + 1 && !document.querySelector("[data-search-further]") && !!document.querySelector("[data-search-more]"), `${scans - at} scans after Stop`);
  // A hit clicked before the thread's first read has come back: said, and opened as soon as it has.
  let slowRead = null;
  const read0 = api.read;
  api.read = () => new Promise((r) => { slowRead = () => r(read0()); });
  api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [{ offset: 3700, id: "qa-37", from: "agent", snippet: "History message 37: …" }], done: true });
  ctrl?.abort(); _forgetConversations(); document.querySelector("#host").replaceChildren(); ctrl = new AbortController();
  conversation(document.querySelector("#host"), { id: "qa-agent", name: "QA agent", capabilities: { terminal: true } }, {}, ctx, ctrl.signal, { canSend: true, api });
  await until(() => document.querySelector("[data-search-open]")); document.querySelector("[data-search-open]").click();
  await until(() => document.querySelector("[data-search-q]"));
  const q3 = document.querySelector("[data-search-q]"); q3.value = "message 37"; q3.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector("[data-search-waiting]"));
  check("a hit clicked before the thread loads says it will open", !!document.querySelector("[data-search-waiting]"));
  await until(() => slowRead); slowRead(); await until(() => numbers().includes(37));
  check("and opens once the thread has loaded", numbers()[0] === 37 && !document.querySelector("[data-search-waiting]"), numbers().slice(0, 3).join());
  api.read = read0;
  // Back after the newest window widened back over what the person had: never the same messages twice.
  mode = "paging"; start = 100; end = 120; single = false; fail = false;
  api.search = async (ask) => { const k = Number(/message (\d+)/.exec(ask.find)?.[1]); return { ok: true, generation: GEN, hits: [{ offset: k * 100, id: "qa-" + k, from: "agent", snippet: `History message ${k}: …` }], done: true }; };
  api.later = async (p) => { const lo = p.forward / 100, until = (p.forwardUntil ?? end * 100) / 100, hi = Math.min(until, lo + 10);
    return { ok: true, messages: Array.from({ length: hi - lo }, (_, i) => m(lo + i)), ...(hi < until ? { laterFrom: hi * 100 } : {}) }; };
  await open(); await until(() => numbers().length === 20);
  document.querySelector("[data-older-show]").click(); await until(() => numbers()[0] === 90);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q5 = document.querySelector("[data-search-q]"); q5.value = "message 37"; q5.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => numbers()[0] === 37);
  start = 95; const r5 = reads; await until(() => reads > r5 + 1); await wait(150);   // the newest window now starts at 95
  document.querySelector("[data-search-back]").click(); await until(() => numbers()[0] === 90);
  const ns5 = numbers();
  check("Back after the newest window widened back: no message twice, nothing missing", new Set(ns5).size === ns5.length && ns5.join() === Array.from({ length: 30 }, (_, i) => 90 + i).join(), ns5.join());
  // A new conversation while on a hit: the search ends, its hits and Back go, and only the new record shows.
  start = 100; end = 120; await open(); await until(() => numbers().length === 20);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q6 = document.querySelector("[data-search-q]"); q6.value = "message 37"; q6.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => numbers()[0] === 37);
  const r6 = reads; readGen = "fedcba9876543210"; start = 1002; end = 1004;
  await until(() => reads > r6 + 1); await wait(150);
  check("a new conversation ends the search: no hits, no Back, its words say so, only the new record shows", !document.querySelector("[data-search-hit]") && !document.querySelector("[data-search-back]") && /started again/.test(document.querySelector("#csearch")?.textContent ?? "") && numbers().join() === "1002,1003", `${numbers().join()} | ${document.querySelector("#csearch")?.textContent}`);
  readGen = GEN; start = 100; end = 120;
  // A hit in tool output already on the page: the message just before it (by time) is outlined, and the page says why.
  const read3 = api.read;
  api.read = async () => ({ ok: true, canSend: true, generation: "0123456789abcdef", messages: [
    { ...m(1), at: "2026-12-19T10:01:00.000Z" }, { ...m(2), at: "2026-12-19T10:02:00.000Z" }, { ...m(3), at: "2026-12-19T10:04:00.000Z" }] });
  api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [{ offset: 250, from: "tool", at: "2026-12-19T10:03:00.000Z", snippet: "wombat.txt" }], done: true });
  await open(); await until(() => numbers().length === 3);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q7 = document.querySelector("[data-search-q]"); q7.value = "wombat"; q7.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector(".v2a-hit"));
  check("a tool-output hit on the page outlines the message just before it, and says so", document.querySelector(".v2a-hit")?.getAttribute("data-mid") === "qa-2" && /isn't shown in the thread/.test(document.querySelector("[data-search-note]")?.textContent ?? ""), document.querySelector(".v2a-hit")?.getAttribute("data-mid"));
  api.read = read3;
  // The first page is the newest window as read: opening a conversation reads no earlier page by itself (Show earlier does, on a press).
  mode = "paging"; start = 100; end = 120;
  const reads0 = olderCalls;
  await open(); await until(() => numbers().length === 20); await wait(300);
  check("the first page is the newest window, with no earlier page read on open", numbers()[0] === 100 && numbers().length === 20 && olderCalls === reads0, `${numbers()[0]}..${numbers().at(-1)}, ${olderCalls - reads0} page reads`);
  // A wake event and an early hit: a wake event just before a tool hit is the row outlined; a hit before every shown message outlines the first one,
  // "just after it"; a hit with no time outlines nothing and says only that tool output isn't shown.
  const readBefore = api.read;
  const toolCase = async (messages, hit) => {
    api.read = async () => ({ ok: true, canSend: true, generation: "0123456789abcdef", messages });
    api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [hit], done: true });
    await open(); await until(() => document.querySelectorAll("#cv .msg").length >= messages.length);
    document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
    const q = document.querySelector("[data-search-q]"); q.value = "wombat"; q.dispatchEvent(new Event("input"));
    document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
    document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector("[data-search-note]") || document.querySelector(".v2a-hit"));
    return { mid: document.querySelector(".v2a-hit")?.getAttribute("data-mid") ?? null, note: document.querySelector("[data-search-note]")?.textContent ?? "" };
  };
  const wake = { id: "qa-wake", from: "other", event: true, text: "Woken by a queue handoff", at: "2026-12-19T10:02:00.000Z" };
  let r = await toolCase([{ ...m(1), at: "2026-12-19T10:01:00.000Z" }, wake, { ...m(3), at: "2026-12-19T10:04:00.000Z" }], { offset: 250, from: "tool", at: "2026-12-19T10:03:00.000Z", snippet: "wombat" });
  check("a wake event just before a tool hit is the row outlined, 'just before it'", r.mid === "qa-wake" && /just before it/.test(r.note), JSON.stringify(r));
  r = await toolCase([{ ...m(1), at: "2026-12-19T10:01:00.000Z" }, { ...m(2), at: "2026-12-19T10:02:00.000Z" }], { offset: 0, from: "tool", at: "2026-12-19T10:00:00.000Z", snippet: "wombat" });
  check("a tool hit before every shown message outlines the first one, 'just after it'", r.mid === "qa-1" && /just after it/.test(r.note), JSON.stringify(r));
  r = await toolCase([{ ...m(1), at: "2026-12-19T10:01:00.000Z" }, { ...m(2), at: "2026-12-19T10:02:00.000Z" }], { offset: 150, from: "tool", snippet: "wombat" });
  check("a tool hit with no time outlines nothing and says only that tool output isn't shown", r.mid === null && r.note === "Tool output isn't shown in the thread.", JSON.stringify(r));
  api.read = readBefore;
  // Folded and too-long hits: a too-long hit opened far back outlines its own notice row, with no tool words; a hit inside a closed fold
  // opens the fold and outlines that row; a hit clicked while a press is reading opens once it lands.
  mode = "paging"; start = 100; end = 120; api.read = readBefore;
  const later0 = api.later;
  api.later = async (p) => p.forward === 3500 ? { ok: true, messages: [{ from: "agent", text: "", skipped: "too_long", bytes: 2000000 }, m(36), m(37)], laterFrom: 3800 } : later0(p);
  api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [{ offset: 3500, from: "agent", skipped: "too_long" }], done: true });
  await open(); await until(() => numbers().length === 20);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q9 = document.querySelector("[data-search-q]"); q9.value = "huge"; q9.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector(".v2a-hit"));
  check("a too-long hit far back outlines its own notice row, with no tool words", document.querySelector(".v2a-hit")?.hasAttribute("data-skipped-message") && !document.querySelector("[data-search-note]"), document.querySelector(".v2a-hit")?.outerHTML.slice(0, 80));
  api.later = later0;
  const identity = { id: "qa-id", from: "other", sender: "OpenRig", text: "OpenRig-generated identity context (not a project task): …", at: "2026-12-19T10:00:00.000Z" };
  const startup = { id: "qa-start", from: "me", text: "# Your first move (Chief of staff)\n\n1. Your FIRST action is this command…", at: "2026-12-19T10:00:01.000Z" };
  const setup = { id: "qa-setup", from: "agent", text: "rig watchdog list --json returned []", at: "2026-12-19T10:00:02.000Z" };
  r = await toolCase([identity, startup, setup, { id: "qa-promise", from: "agent", text: "Your first projects appear in Work soon.", at: "2026-12-19T10:00:03.000Z" }], { offset: 120, id: "qa-setup", from: "agent", at: "2026-12-19T10:00:02.000Z", snippet: "watchdog" });
  const hit10 = document.querySelector(".v2a-hit");
  check("a hit inside a closed fold opens the fold and outlines its own row", hit10?.getAttribute("data-mid") === "qa-setup" && !!hit10?.closest("details[open]") && !document.querySelector("[data-search-note]"), hit10?.outerHTML.slice(0, 80));
  api.read = readBefore;
  // A hit on an OpenRig notice line itself (folded under "notices from OpenRig"): the fold opens and the notice line is outlined.
  const notice = { id: "qa-notice", from: "other", sender: "OpenRig", text: "OpenRig: your guidance has just changed. Re-read your instructions.", at: "2026-12-19T10:00:05.000Z" };
  r = await toolCase([{ ...m(1), at: "2026-12-19T10:00:00.000Z" }, notice, { ...m(3), at: "2026-12-19T10:00:10.000Z" }], { offset: 100, id: "qa-notice", from: "user", at: "2026-12-19T10:00:05.000Z", snippet: "guidance" });
  const hit12 = document.querySelector(".v2a-hit");
  check("a hit on an OpenRig notice opens its fold and outlines that line", hit12?.getAttribute("data-mid") === "qa-notice" && !!hit12?.closest("details[open]"), hit12?.outerHTML.slice(0, 80));
  api.read = readBefore;
  // A hit clicked while a press of Show earlier is reading: held, then opened when the read lands.
  let releaseFill, held = true; const older0 = api.older;
  api.older = (p) => (held ? new Promise((res) => { releaseFill = () => { held = false; res(older0(p)); }; }) : older0(p));
  api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [{ offset: 11000, id: "qa-110", from: "agent", snippet: "History message 110: …" }], done: true });
  await open(); await until(() => numbers().length === 20);
  document.querySelector("[data-older-show]").click(); await until(() => releaseFill);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q11 = document.querySelector("[data-search-q]"); q11.value = "message 110"; q11.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector("[data-search-waiting]"));
  check("a hit clicked while a press is reading says it will open", !!document.querySelector("[data-search-waiting]"));
  releaseFill(); await until(() => document.querySelector(".v2a-hit"));
  check("and opens once the read lands", document.querySelector(".v2a-hit")?.getAttribute("data-mid") === "qa-110" && !document.querySelector("[data-search-waiting]"), document.querySelector(".v2a-hit")?.getAttribute("data-mid"));
  api.older = older0;
  // A tool-output hit far back: the page opens at it, and its first message (never a day line) is outlined, "just after it".
  mode = "paging"; start = 100; end = 120;
  api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [{ offset: 3500, from: "tool", at: "2026-12-19T09:00:00.000Z", snippet: "wombat.txt" }], done: true });
  await open(); await until(() => numbers().length === 20);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q8 = document.querySelector("[data-search-q]"); q8.value = "wombat"; q8.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector(".v2a-hit"));
  const out8 = document.querySelector(".v2a-hit");
  check("a far tool-output hit outlines the opened page's first message, not a day line, 'just after it'", out8?.classList.contains("msg") && out8?.getAttribute("data-mid") === "qa-35" && /just after it/.test(document.querySelector("[data-search-note]")?.textContent ?? ""), `${out8?.className} ${out8?.getAttribute("data-mid")}`);
  // A short conversation (its newest window is all of it: no olderFrom): a hit is marked in place, a message shown in parts by its first part.
  const read2 = api.read;
  api.read = async () => ({ ok: true, canSend: true, generation: "0123456789abcdef", messages: [m(1), m(2), { ...m(3), id: "qa-3:0" }, { ...m(3), id: "qa-3:1", text: "the second part" }, m(4)] });
  api.search = async () => ({ ok: true, generation: "0123456789abcdef", hits: [{ offset: 300, id: "qa-3", from: "agent", snippet: "History message 3: …" }], done: true });
  await open(); await until(() => numbers().length >= 4);
  document.querySelector("[data-search-open]").click(); await until(() => document.querySelector("[data-search-q]"));
  const q4 = document.querySelector("[data-search-q]"); q4.value = "message 3"; q4.dispatchEvent(new Event("input"));
  document.querySelector(".v2a-search-form").requestSubmit(); await until(() => document.querySelector("[data-search-hit]"));
  document.querySelector("[data-search-hit]").click(); await until(() => document.querySelector(".v2a-hit"));
  check("in a short conversation a hit is marked in place, by its first part", document.querySelector(".v2a-hit")?.getAttribute("data-mid") === "qa-3:0" && !!document.querySelector(".v2a-hit mark[data-hit]") && !document.querySelector("[data-search-waiting]"), document.querySelector(".v2a-hit")?.getAttribute("data-mid"));
  api.read = read2;
  delete api.search; delete api.later;
  // Fail open (an older reader after a rollback): a page back answered without its token shows what came back, says the history there may be
  // incomplete, and keeps Show earlier at the same place; the next real page replaces it. A newest read with no token keeps every loaded page.
  {
    mode = "paging"; start = 100; end = 120; single = false; fail = false; olderDelay = 0;
    // The page takes its api when it opens, so the older reader is switched by a flag the fake reads.
    const older1 = api.older, asked = []; let unsure = false;
    api.older = async (p) => (unsure ? (asked.push(p.before), { ok: true, unconfirmed: true, messages: [m(118), m(119)] }) : older1(p));
    await open(); await until(() => numbers().length === 20);
    document.querySelector("[data-older-show]").click(); await until(() => numbers().length === 30);
    unsure = true;
    document.querySelector("[data-older-show]").click(); await until(() => document.querySelector("[data-page-unsure]"));
    check("unconfirmed: what came back shows at the top, said as possibly incomplete, and Show earlier stays", numbers().slice(0, 2).join() === "118,119" && numbers().length === 32 && !!document.querySelector("[data-older-show]") && /may be missing/.test(document.querySelector("[data-page-unsure]").textContent), numbers().slice(0, 4).join());
    document.querySelector("[data-older-show]").click(); await wait(200);
    check("unconfirmed: the next press asks the same place again and replaces it, never stacks", asked.length === 2 && asked[0] === asked[1] && asked[0] === 9000 && document.querySelectorAll("[data-page-unsure]").length === 1 && numbers().length === 32, `${asked} ${numbers().length}`);
    unsure = false; document.querySelector("[data-older-show]").click(); await until(() => !document.querySelector("[data-page-unsure]"));
    const ns2 = numbers();
    check("unconfirmed: a real page there replaces it, and the history runs on with no hole", ns2.length === 40 && ns2.every((v, i) => v === 80 + i), ns2.slice(0, 4).join());
    // The newest read answers with no token (an older reader): the loaded pages stay, and the gap is said, never read as filled.
    mode = "old"; let r5 = reads; await until(() => reads > r5); await wait(80);
    check("a newest read with no token keeps every loaded page and says history may be missing", numbers().length === 40 && !!document.querySelector("[data-history-unsure]"), `${numbers().length} ${!!document.querySelector("[data-history-unsure]")}`);
    mode = "paging"; r5 = reads; await until(() => reads > r5); await wait(80);
    check("a read with its token again picks up where it stood, and the line goes", numbers().length === 40 && !document.querySelector("[data-history-unsure]"), `${numbers().length}`);
    api.older = older1;
  }
  ctrl.abort();
  return out;
} };
