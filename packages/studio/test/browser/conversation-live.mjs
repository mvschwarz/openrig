// The Agents conversation under the live-update case (the go/stop test): a fake ctx whose reads the test controls.
import { conversation, firstSend, _forgetConversations } from "/web/places/agents/index.mjs";

const msg = (i, from = i % 2 ? "agent" : "me") => ({ from, text: `Message ${i}: ${"words ".repeat(i % 5 + 1)}`, at: new Date(Date.UTC(2026, 10, 21, 20, i)).toISOString() });
const H = {
  messages: Array.from({ length: 30 }, (_, i) => msg(i)),
  reads: 0, fail: false, hold: null,   // hold: a promise the next read waits on (a slow, then stale, response)
  sent: [], canSend: true, requests: [],
};
const store = new Map();
const ctx = {
  workspace: "harness", lead: null,
  href: (r) => `#${new URLSearchParams(Object.entries(r).filter(([, v]) => typeof v === "string")).toString()}`,
  store: { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) },
  api: async (path, opts = {}) => {
    // wakeHold: the queue request hasn't answered yet (the person may leave meanwhile).
    if (path.endsWith("/wake-request")) { (H.wakeRequests ??= []).push(opts.body); const hold = H.wakeHold; H.wakeHold = null; if (hold) await hold;
      return H.wakeAnswer ?? { ok: true, request: `qitem-wake-${opts.body.id}` }; }
    // A picture saved for the conversation (the host's /picture): its path on the agent's machine; pictureFail: refused, with why.
    if (path.endsWith("/picture")) { (H.pictures ??= []).push(opts.body?.data ?? ""); const ph = H.pictureHold; if (ph) await ph; return H.pictureFail ? { ok: false, why: "That picture is too big. The limit is 10 MB." } : { ok: true, path: `/home/ana/.openrig/uploads/lead@team/pasted-20260101T12000${H.pictures.length}-abc12${H.pictures.length}.png`, name: `pasted-20260101T12000${H.pictures.length}-abc12${H.pictures.length}.png` }; }
    if (path.endsWith("/held")) {
      // requestRefused: let go, but the row was refused (the words come back to the box).
      if (opts.body?.as === "request") { (H.requested ??= []).push({ heldId: opts.body.heldId, text: opts.body.text }); if (H.requestDelayMs) await new Promise((r) => setTimeout(r, H.requestDelayMs)); const answer = H.requestAnswer; H.requestAnswer = null; if (answer) return answer; return H.requestUnknown ? { ok: false, status: 502, retired: true, unknown: true, why: "x" } : H.requestRefused ? { ok: false, status: 502, retired: true, why: "It wasn't put in the queue." } : { ok: true, request: "qitem-h" }; }
      // cancelAnswer: what the held route answers this once (a Cancel after a conversion, a 409 that isn't a delivery, a host's why).
      (H.cancelled ??= []).push(opts.body?.heldId); if (H.cancelDelayMs) await new Promise(r => setTimeout(r, H.cancelDelayMs)); const once = H.cancelAnswer; H.cancelAnswer = null; return once ?? { ok: true };
    }
    if (path.endsWith("/send")) {
      // sendHold: the send hasn't answered yet; noEcho: the record doesn't have the message yet; sendFail: refused.
      const hold = H.sendHold; H.sendHold = null; if (hold) await hold;
      if (H.sendFail) return { ok: false, why: "It's busy" };
      // sendHeld: the agent's typing guard holds it for the agent's own unsent text; Core types it by itself once that clears.
      (H.sentAbout ??= []).push(opts.body.about ?? null);
      // sendAsleep: a sleeping agent this computer can't wake from a message yet (the host's 409 asleep).
      if (H.sendAsleep) return { ok: false, status: 409, asleep: true, cantWake: true, update: true, ...(H.asleepAbout ? { about: H.asleepAbout } : {}), why: "The agent isn't running." };
      if (H.sendHeld) return { ok: false, status: 409, held: true, waits: true, heldId: "guard-send-0b1c2d3e-aaaa", code: H.heldCode ?? "draft_input_busy", why: "OpenRig is holding it.", ...(H.heldAbout ? { about: H.heldAbout } : {}) };
      H.sent.push(opts.body.text);
      if (!H.noEcho) H.messages = [...H.messages, { from: "me", by: "you", text: opts.body.text, at: new Date().toISOString() }];
      // sendUnknown: the send answered without saying whether it was delivered.
      return H.sendUnknown ? { ok: true } : { ok: true, delivered: true };
    }
    // hangResolve: a link check that never answers (the operator's Conversation that stayed at "Loading the conversation…").
    if (path.includes("/files/resolve")) return H.hangResolve ? new Promise(() => {}) : { ok: false };
    H.reads++;
    const snapshot = H.messages.slice(), failing = H.fail, hold = H.hold; H.hold = null;
    if (hold) await hold;
    if (H.holdAll) await H.holdAll;   // holdAll: every read waits until it's released (a page's first read, with whatever reads open with it)
    if (failing) return { ok: false, why: "Core isn't answering." };
    // readOnce: the next read answers ok with this record instead (a short or empty answer).
    const once = H.readOnce; H.readOnce = null; if (once) return { ok: true, canSend: H.canSend, messages: once(snapshot) };
    return { ok: true, canSend: H.canSend, messages: snapshot };
  },
};
const agent = { id: "lead@team", name: "lead", capabilities: {} };
let ctrl = null;
window.harness = {
  H, msg,
  async open(extra = {}, route = {}) { ctrl?.abort(); ctrl = new AbortController(); await conversation(document.getElementById("host"), agent, route, ctx, ctrl.signal, { canSend: H.canSend, echoLateMs: 5000, ...extra }); },
  leave() { ctrl?.abort(); document.getElementById("host").replaceChildren(); },
  reload() { this.leave(); _forgetConversations(); return this.open(); },
  rows: () => [...document.querySelectorAll("#cv .msg:not([data-working])")],   // the messages; "<agent> is working…" is a sign, not a message
  cv: () => document.getElementById("cv"),
  ta: () => document.querySelector("#send textarea"),
  wait: (ms) => new Promise((r) => setTimeout(r, ms)),
};
// The whole case, in order. Each check is { name, ok, detail }; a browser test asserts every ok.
window.harness.run = async () => {
  const h = window.harness, out = [], check = (name, ok, detail = "") => out.push({ name, ok: !!ok, detail: String(detail) });
  const tick = () => h.wait(2400);   // one 2-second read, and a little
  localStorage.clear();
  await h.open();
  check("first read draws every row", h.rows().length === 30, h.rows().length);
  // 1. Typing a draft while rows arrive: the draft, the caret and focus stay; existing rows are the same nodes (updated in place).
  const ta = h.ta(); ta.focus(); ta.value = "half a thought"; ta.dispatchEvent(new Event("input")); ta.setSelectionRange(4, 4);
  const first = h.rows()[0]; first.dataset.mark = "kept";
  H.messages = [...H.messages, msg(30), msg(31)]; await tick();
  check("rows arrive while typing", h.rows().length === 32, h.rows().length);
  check("the draft is untouched", h.ta().value === "half a thought", h.ta().value);
  check("focus stays in the draft", document.activeElement === h.ta(), document.activeElement?.tagName);
  check("the caret stays", h.ta().selectionStart === 4, h.ta().selectionStart);
  check("existing rows are updated in place (same nodes)", h.rows()[0] === first && h.rows()[0].dataset.mark === "kept");
  // 2. Reading older messages: the scroll position holds while a row arrives (no repair needed).
  const cv = h.cv(); cv.scrollTop = 120; const before = cv.scrollTop;
  H.messages = [...H.messages, msg(32)]; await tick();
  check("scroll position holds while reading back", Math.abs(h.cv().scrollTop - before) <= 1, `${before} -> ${h.cv().scrollTop}`);
  // 3. At the end: the newest row is followed.
  cv.scrollTop = cv.scrollHeight; H.messages = [...H.messages, msg(33)]; await tick();
  check("at the end, the newest row is followed", cv.scrollTop + cv.clientHeight >= cv.scrollHeight - 2, `${cv.scrollTop}+${cv.clientHeight}/${cv.scrollHeight}`);
  // 4. A stale response: a slow read is overtaken by a newer one (a send's read) and must not draw over it.
  let release; H.hold = new Promise((r) => { release = r; });
  await h.wait(2300);   // the next poll's read starts and is held, with the messages as they were
  h.ta().value = "sent while a read was slow"; h.ta().dispatchEvent(new Event("input"));
  document.querySelector("#send").requestSubmit(); await h.wait(300);
  const afterSend = h.rows().length;
  release(); await h.wait(300);
  check("the newer read drew the sent message", h.rows().at(-1)?.textContent.includes("sent while a read was slow"), h.rows().at(-1)?.textContent.slice(0, 60));
  check("the stale read didn't draw over it", h.rows().length === afterSend, `${afterSend} -> ${h.rows().length}`);
  // 5. Switching places and back: no reads after leaving; the draft comes back.
  h.ta().value = "keep me"; h.ta().dispatchEvent(new Event("input"));
  h.leave(); const reads = H.reads; await h.wait(4500);
  check("no reads after leaving (the route's signal stopped them)", H.reads === reads, `${reads} -> ${H.reads}`);
  await h.open();
  check("back again: the draft is restored", h.ta().value === "keep me", h.ta().value);
  check("back again: the rows are drawn", h.rows().length === afterSend, h.rows().length);
  // 6. Disconnect and reconnect: rows stay through the failure; the status says so; then it recovers in place.
  const kept = h.rows()[0]; kept.dataset.mark = "kept2";
  H.fail = true; await tick();
  check("disconnected: the status says it couldn't be read", /couldn't be read/.test(document.getElementById("read-status").textContent), document.getElementById("read-status").textContent);
  check("disconnected: the rows stay", h.rows().length === afterSend && h.rows()[0] === kept, h.rows().length);
  H.fail = false; H.messages = [...H.messages, msg(40)]; await tick();
  check("reconnected: the status clears", document.getElementById("read-status").textContent === "", document.getElementById("read-status").textContent);
  check("reconnected: the new row arrives, old rows in place", h.rows().length === afterSend + 1 && h.rows()[0] === kept, h.rows().length);
  check("reconnected: the draft is untouched", h.ta().value === "keep me", h.ta().value);
  // Escaping by default: a message with markup in a plain-text body draws as text.
  H.messages = [...H.messages, { from: "other", sender: "x", text: "<img src=x onerror=alert(1)>", at: new Date().toISOString() }]; await tick();
  check("plain-text bodies escape markup", !document.querySelector("#cv img[src='x']") && h.rows().at(-1).textContent.includes("<img src=x"), h.rows().at(-1).innerHTML.slice(0, 120));
  // A run of notices from OpenRig folds into one closed line, keyed, so it grows in place and keeps its open state.
  const notice = (t) => ({ from: "other", sender: "OpenRig", text: t, at: new Date().toISOString() });
  // Two plain notices. (A skill-change notice now opens its own guidance line, "OpenRig updated <name>'s guidance", agents/fold.mjs GUIDANCE,
  // so it isn't part of this run.)
  H.messages = [...H.messages, notice("2 held messages were kept for this seat."), notice("OpenRig post-compaction turn boundary. Please acknowledge.")]; await tick();
  const fold = () => document.querySelector("#cv [data-sys-notes]");
  check("a run of OpenRig notices folds into one closed line", !!fold() && fold().dataset.sysNotes === "2" && /2 notices from OpenRig/.test(fold().querySelector("summary")?.textContent ?? "") && !fold().querySelector("details").open, fold()?.outerHTML.slice(0, 160));
  const foldNode = fold(); foldNode.querySelector("details").open = true;
  H.messages = [...H.messages, notice("OpenRig: this seat's skills. Nothing to do.")]; await tick();
  check("a growing run updates the same line in place and stays open", fold() === foldNode && fold().dataset.sysNotes === "3" && fold().querySelector("details").open, `${fold() === foldNode} ${fold()?.dataset.sysNotes}`);
  H.messages = [...H.messages, { from: "other", sender: "OpenRig", text: "OpenRig says hello in its own words", at: new Date().toISOString() }]; await tick();
  check("a message from OpenRig that isn't a notice's shape stays its own row", document.querySelectorAll("#cv [data-sys-notes]").length === 1 && h.rows().at(-1).textContent.includes("OpenRig says hello"), h.rows().at(-1).textContent.slice(0, 80));
  // 7. The pending bubble (a buyer's first message used to vanish after Send). The words show at once,
  // dimmed, 'Sending…' then 'Sent'; they stay while the record lacks them, with the late line past the clock; the record's copy replaces them.
  const pending = () => document.querySelector("#cv [data-pending]");
  const sendText = (t) => { h.ta().value = t; h.ta().dispatchEvent(new Event("input")); document.querySelector("#send").requestSubmit(); };
  let answer; H.sendHold = new Promise((r) => { answer = r; }); H.noEcho = true;
  // Send just after the page's own 2 s poll has read, so the next poll is ~2 s away and can't land inside the 20 ms below (under a loaded
  // parallel run a poll did land there, once in 94 s).
  const beforePoll = H.reads;
  for (let i = 0; i < 60 && H.reads === beforePoll; i++) await h.wait(50);
  const readsAtSend = H.reads;
  sendText("Hi! I'm new here."); await h.wait(20);
  check("pending: the words show at once, before the send answers", pending()?.textContent.includes("Hi! I'm new here.") && /Sending…/.test(pending()?.textContent ?? ""), pending()?.textContent);
  check("pending: showing it took no read of the conversation", H.reads === readsAtSend, `${readsAtSend} -> ${H.reads}`);
  check("pending: it's last and dimmed", h.rows().at(-1) === pending() && pending()?.style.opacity === "0.6", pending()?.getAttribute("style"));
  answer(); await h.wait(300);
  check("pending: 'Sent' once the send answers", /· Sent/.test(pending()?.textContent ?? ""), pending()?.textContent);
  await tick();
  check("pending: it stays while the record lacks it", !!pending() && !pending().querySelector("[data-pending-late]"), pending()?.textContent);
  await h.wait(5200);
  check("pending: past the clock, the late line", /Not in the conversation yet\. It may still be on its way\./.test(pending()?.querySelector("[data-pending-late]")?.textContent ?? ""), pending()?.textContent);
  H.messages = [...H.messages, { from: "me", by: "you", text: "Hi! I'm new here.", at: new Date().toISOString() }]; await tick();
  const mine = h.rows().filter((r) => r.textContent.includes("Hi! I'm new here."));
  check("pending: the record's copy replaces it (one row, not pending)", !pending() && mine.length === 1, `${mine.length} ${!!pending()}`);
  // The same words again: the earlier copy doesn't count as the new one.
  sendText("Hi! I'm new here."); await h.wait(300); await tick();
  check("pending: a repeat waits for its own copy", !!pending() && h.rows().filter((r) => r.textContent.includes("Hi! I'm new here.")).length === 2, h.rows().length);
  H.messages = [...H.messages, { from: "me", by: "you", text: "Hi! I'm new here.", at: new Date().toISOString() }]; await tick();
  check("pending: and goes when it arrives", !pending(), "");
  // Refused: the box cleared with the bubble, so the bubble keeps the words, marked
  // Not sent with its reason and Retry; it survives a reload, and Retry sends it once, as itself.
  H.sendFail = true; sendText("not now"); await h.wait(300);
  check("refused: the bubble stays, Not sent, with Retry; the box is clear", !!pending()?.matches("[data-failed]") && /Not sent\./.test(pending()?.textContent ?? "") && pending()?.textContent.includes("not now") && !!pending()?.querySelector("[data-resend]") && h.ta().value === "", `${pending()?.textContent} | ${h.ta().value}`);
  await h.reload();
  check("refused: after a reload it's still there, Not sent, with Retry", !!pending()?.matches("[data-failed]") && pending()?.textContent.includes("not now") && !!pending()?.querySelector("[data-resend]"), pending()?.textContent);
  H.sendFail = false; H.noEcho = false;
  const sentBeforeRetry = H.sent.length;
  pending()?.querySelector("[data-resend]")?.click(); await h.wait(300); await tick();
  check("refused: Retry sends it once, and the record's copy replaces it", H.sent.length === sentBeforeRetry + 1 && H.sent.at(-1) === "not now" && !pending(), `${JSON.stringify(H.sent.slice(sentBeforeRetry))} ${!!pending()}`);
  check("refused: nothing is kept once it's sent", !Object.keys(localStorage).some((k) => k.includes("unconfirmed:")), Object.keys(localStorage).join(","));
  // 7b. Held by the agent's typing guard (it has unsent text in its own input): the bubble says why and that it goes by itself, with
  // Cancel and never Retry (Core still has it); it survives a reload; Cancel retires it; and once Core types it, the record's copy replaces it.
  H.sendHeld = true; H.noEcho = true; sendText("held words"); await h.wait(300);
  check("held: the bubble says why and that it goes by itself, with Cancel, never Retry; the box is clear",
    !!pending()?.matches("[data-held]") && /Waiting/.test(pending()?.textContent ?? "") && /terminal input is busy, so this is waiting\. It goes once the input is clear and activity settles\./.test(pending()?.textContent ?? "")
      && !!pending()?.querySelector("[data-cancel-held]") && !pending()?.querySelector("[data-resend]") && h.ta().value === "", pending()?.textContent);
  await h.reload();
  check("held: after a reload it's still waiting, with Cancel", !!pending()?.matches("[data-held]") && !!pending()?.querySelector("[data-cancel-held]"), pending()?.textContent);
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  check("held: Cancel retires that held message, and its bubble goes", (H.cancelled ?? []).at(-1) === "guard-send-0b1c2d3e-aaaa" && !pending(), JSON.stringify(H.cancelled));
  sendText("goes later"); await h.wait(300);
  check("held again: waiting", !!pending()?.matches("[data-held]"), pending()?.textContent);
  H.messages = [...H.messages, { from: "me", by: "you", text: "goes later", at: new Date().toISOString() }]; await tick();
  check("held: once Core types it, the record's copy replaces the bubble", !pending(), pending()?.textContent ?? "");
  // Put it in the agent's queue instead: the same words, by that held id; the bubble goes and the line says where it went.
  sendText("as a request"); await h.wait(300);
  check("held: it offers to put it in the agent's queue instead", !!pending()?.querySelector("[data-request-held]") && /Send as a queue request instead/.test(pending()?.textContent ?? ""), pending()?.textContent);
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  const sentLine = () => document.getElementById("sent").textContent;
  check("held: to the queue, the same words go by that held id; the bubble goes; the line says it's in the queue",
    JSON.stringify((H.requested ?? []).at(-1)) === JSON.stringify({ heldId: "guard-send-0b1c2d3e-aaaa", text: "as a request" }) && !pending() && /Added to lead's queue\. It picks it up from there/.test(sentLine()), `${JSON.stringify(H.requested)} | ${sentLine()}`);
  // Let go but the queue refused it: it won't be typed, so the bubble keeps its words as Not sent, with Retry, whatever is in the box.
  H.requestRefused = true; sendText("comes back"); await h.wait(300);
  h.ta().value = "the next message, half written"; h.ta().dispatchEvent(new Event("input"));
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  check("held: refused by the queue, the bubble keeps its words as Not sent with Retry; the box keeps what was typed since",
    !!pending()?.matches("[data-failed]") && /comes back/.test(pending()?.textContent ?? "") && /wasn't put in the queue, and it won't be typed/.test(pending()?.textContent ?? "")
      && !!pending()?.querySelector("[data-resend]") && h.ta().value === "the next message, half written", `${pending()?.outerHTML} | ${h.ta().value}`);
  h.ta().value = ""; h.ta().dispatchEvent(new Event("input"));
  // Its Retry files that same request again (one request per held message, so another tab's or Studio's filing can't be doubled), never an
  // ordinary send; after a reload too. Refused again: Not sent, with Retry, still.
  const sentBeforeHeldRetry = H.sent.length, asked = () => (H.requested ?? []).filter((x) => x.heldId === "guard-send-0b1c2d3e-aaaa" && x.text === "comes back").length;
  const askedBefore = asked();
  pending()?.querySelector("[data-resend]")?.click(); await h.wait(300);
  check("held: Retry on a refused request files the same request again, never an ordinary send", asked() === askedBefore + 1 && H.sent.length === sentBeforeHeldRetry
    && !!pending()?.matches("[data-failed]") && !!pending()?.querySelector("[data-resend]"), `${JSON.stringify((H.requested ?? []).slice(-2))} | sent ${H.sent.length - sentBeforeHeldRetry}`);
  // Two quick taps while the first Retry's request is still on its way: one request, never an ordinary send.
  H.requestDelayMs = 300;
  // Every send the page makes is counted (sentAbout records each call, held or not): an ordinary send here would be the duplicate.
  const askedTwice = asked(), sendsBefore = (H.sentAbout ?? []).length;
  pending()?.querySelector("[data-resend]")?.click(); await h.wait(20); pending()?.querySelector("[data-resend]")?.click();
  await h.wait(700); H.requestDelayMs = 0;
  check("held: two quick Retry taps file one request and send nothing", asked() === askedTwice + 1 && (H.sentAbout ?? []).length === sendsBefore,
    `${asked() - askedTwice} requests | ${(H.sentAbout ?? []).length - sendsBefore} sends`);
  await h.reload();
  H.requestRefused = false;
  pending()?.querySelector("[data-resend]")?.click(); await h.wait(300);
  check("held: after a reload, its Retry still files that request; filed, the bubble goes and the line says it's in the queue", asked() === askedTwice + 2 && H.sent.length === sentBeforeHeldRetry
    && !pending() && /Added to lead's queue/.test(sentLine()), `${asked() - askedTwice} | sent ${H.sent.length - sentBeforeHeldRetry} | ${sentLine()} | ${pending()?.outerHTML ?? ""}`);
  H.sendHeld = true; H.noEcho = true;
  // Maybe filed (the answer didn't come back): the words stay, with no button to send them again; after a reload too.
  H.requestUnknown = true; H.heldAbout = "About (qitem-20261227000000-abcd): The plan\n\n"; sendText("maybe filed"); await h.wait(300);
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  check("held: the request carries the line it was about, then the words", (H.requested ?? []).at(-1)?.text === "About (qitem-20261227000000-abcd): The plan\n\nmaybe filed", JSON.stringify((H.requested ?? []).at(-1)));
  const unknownBubble = () => h.cv().querySelector("[data-queue-unknown]");
  check("held: maybe filed, the words stay and say so, with no way to send them again", /maybe filed/.test(unknownBubble()?.textContent ?? "") && /couldn't confirm it went in the queue/.test(unknownBubble()?.textContent ?? "") && !unknownBubble()?.querySelector("button"), unknownBubble()?.outerHTML);
  await h.reload();
  check("held: maybe filed, still there after a reload, still with no button", !!unknownBubble() && !unknownBubble()?.querySelector("button"), h.cv().innerHTML.slice(-400));
  H.requestUnknown = false; H.heldAbout = null;
  // A retired conversion has no native copy: identical recorded text cannot confirm its queue outcome.
  H.messages = [...H.messages, { from: "me", by: "you", text: "maybe filed", at: new Date().toISOString() }]; await tick();
  check("held: an identical native copy preserves the uncertain queue outcome", !!unknownBubble() && /couldn't confirm it went in the queue/.test(unknownBubble().textContent), h.cv().innerHTML.slice(-300));
  // Reset this completed fixture explicitly: its retained warning must not act as the next scenario's pending message.
  h.leave(); store.clear(); localStorage.clear(); _forgetConversations(); await h.open();
  // The host's answer to an older conversion whose refusal came after a newer one started (which may have filed it): couldn't confirm.
  // That tab keeps the words with no way to send them again, never Not sent with a Retry.
  sendText("older tab"); await h.wait(300);
  H.requestAnswer = { ok: false, status: 502, retired: true, unknown: true, why: "We couldn't confirm it went in the queue. Check its queue in Work before you send it again." };
  [...h.cv().querySelectorAll("[data-held]")].find((x) => /older tab/.test(x.textContent ?? ""))?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  const olderTab = () => [...h.cv().querySelectorAll("[data-queue-unknown]")].find((x) => /older tab/.test(x.textContent ?? ""));
  check("held: an older conversion's late refusal reads couldn't confirm in its own tab, with no Retry and no Not sent",
    !!olderTab() && /couldn't confirm it went in the queue/.test(olderTab()?.textContent ?? "") && !olderTab()?.querySelector("button")
      && ![...h.cv().querySelectorAll("[data-failed]")].some((x) => /older tab/.test(x.textContent ?? "")), olderTab()?.outerHTML ?? h.cv().innerHTML.slice(-400));
  H.messages = [...H.messages, { from: "me", by: "you", text: "older tab", at: new Date().toISOString() }]; await tick();
  check("held: an older conversion warning survives identical native text", !!olderTab(), h.cv().innerHTML.slice(-300));
  h.leave(); store.clear(); localStorage.clear(); _forgetConversations(); await h.open();
  const statusLine = () => document.getElementById("sent")?.textContent ?? "";   // the status line under the box
  // Held because OpenRig couldn't read its input (draft_input_unknown): never "a half-typed message"; the reason survives a reload.
  H.heldCode = "draft_input_unknown"; sendText("input unknown"); await h.wait(300);
  const unknownWords = (t) => /OpenRig couldn't confirm lead's input is free, so this is waiting\. It goes once it is\./.test(t) && !/half-typed/.test(t);
  check("held, input unknown: the bubble says OpenRig couldn't confirm its input is free, not a half-typed message", unknownWords(pending()?.textContent ?? ""), pending()?.textContent);
  await h.reload();
  check("held, input unknown: the same after a reload", unknownWords(pending()?.textContent ?? ""), pending()?.textContent);
  H.heldCode = null;
  // Cancel after another tab sent it as a queue request: never "Cancelled: it won't be sent".
  H.cancelAnswer = { ok: true, converted: true, request: "qitem-held-0b1c2d3e-aaaa" };
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  check("held: Cancel after it was sent as a queue request says so, never that it won't be sent",
    /already sent to lead's queue as a request, so it wasn't cancelled/.test(statusLine()) && !/won't be sent/.test(statusLine()) && !pending(), statusLine());
  // A refused Cancel, by what the message's record shows: on its way (the bubble goes), not sent (Not sent with Retry), not readable (it stays).
  sendText("refused retire"); await h.wait(300);
  H.cancelAnswer = { ok: false, status: 409, onWay: true };
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  check("held: a refused Cancel whose record says it's on its way says so, never 'already went' or Core's words",
    /It may be on its way to lead now\. Check the conversation in a moment\./.test(statusLine()) && !/already went|retained/.test(statusLine()) && !pending(), statusLine());
  sendText("record unreadable"); await h.wait(300);
  H.cancelAnswer = { ok: false, status: 409, unknown: true };
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  check("held: a refused Cancel whose record can't be read keeps the bubble, still Waiting, and says it couldn't confirm",
    !!pending()?.matches("[data-held]") && /couldn't confirm whether it's still waiting/.test(statusLine()), `${statusLine()} | ${pending()?.outerHTML ?? ""}`);
  // A record that reads sending (or pending, or failed) isn't final either: Core's retry may still type it, so the bubble stays, with no Retry.
  H.cancelAnswer = { ok: false, status: 409, unknown: true };
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  check("held: a refused Cancel whose record reads sending keeps the bubble Waiting, with no Retry (a retry would type it twice)",
    !!pending()?.matches("[data-held]") && !pending()?.querySelector("[data-resend]") && /couldn't confirm whether it's still waiting/.test(statusLine()), pending()?.outerHTML);
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  // A home without the retire route: its own why, not the page's fixed words.
  sendText("old home"); await h.wait(300);
  H.cancelAnswer = { ok: false, status: 502, why: "This computer's OpenRig can't do that for a held message yet." };
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  check("held: a home that can't retire says its own why", /can't do that for a held message yet/.test(statusLine()) && !!pending()?.matches("[data-held]"), statusLine());
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(300);
  // Retry after a refused conversion files the same request with what it was about when first sent, even when the page is reopened
  // without that item's title.
  const route = { about: "qitem-20261227000000-abcd", ref: "OPS-1", title: "The plan" };
  await h.open({}, route);
  // The host answers a held send with its About line, as it does for one sent about an item.
  H.requestRefused = true; H.heldAbout = "About (qitem-20261227000000-abcd): The plan\n\n"; sendText("about the plan"); await h.wait(300);
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  h.leave(); _forgetConversations(); await h.open({}, { about: "qitem-20261227000000-abcd" });
  H.requestRefused = false; H.sendHeld = false; H.noEcho = false;
  const sentBeforeAbout = H.sent.length;
  pending()?.querySelector("[data-resend]")?.click(); await h.wait(300);
  check("held: Retry after a refused conversion files the request with its original About line, never an ordinary send",
    (H.requested ?? []).at(-1)?.text === `${H.heldAbout ?? ""}about the plan` && /^About \(qitem-20261227000000-abcd\)/.test((H.requested ?? []).at(-1)?.text ?? "") && H.sent.length === sentBeforeAbout,
    JSON.stringify((H.requested ?? []).slice(-1)));
  H.heldAbout = null;
  await h.open();
  H.requestRefused = false; H.sendHeld = false; H.noEcho = false;
  // 8. An unconfirmed send (the words stayed in the box under 'Sent.', and the next message was typed
  // after them). The box clears; the bubble says 'Not confirmed yet', then the late line with Send again, which sends the same words once.
  H.sendUnknown = true; H.noEcho = true; const sentBefore = H.sent.length;
  sendText("Keep it as it is until the reviewer has looked."); await h.wait(300);
  check("unconfirmed: the box clears, as for a confirmed send", h.ta().value === "", h.ta().value);
  check("unconfirmed: the bubble says 'Not confirmed yet'", /Not confirmed yet/.test(pending()?.textContent ?? ""), pending()?.textContent);
  check("unconfirmed: no Send again before it's late", !pending()?.querySelector("[data-resend]"), "");
  await h.wait(5200); await tick();   // past the 5 s clock, and one 2-second read to draw it
  const again = pending()?.querySelector("[data-resend]");
  check("unconfirmed: once late, the late line with Send again", !!again && /Not in the conversation yet/.test(pending()?.textContent ?? "") && again.textContent === "Send again", pending()?.textContent);
  H.sendUnknown = false; again?.click(); await h.wait(300);
  check("unconfirmed: Send again sends the same words once more", H.sent.length === sentBefore + 2 && H.sent.at(-1) === "Keep it as it is until the reviewer has looked.", JSON.stringify(H.sent.slice(sentBefore)));
  H.messages = [...H.messages, { from: "me", by: "you", text: "Keep it as it is until the reviewer has looked.", at: new Date().toISOString() }]; await tick();
  check("unconfirmed: the record's copy replaces the bubble", !pending(), "");
  H.sendUnknown = true;
  // 8b. An unconfirmed message's words survive a reload and the next message; each keeps its own Send again.
  const one = "First: hold the zine.", two = "Second: and tell the reviewer.";
  sendText(one); await h.wait(300); sendText(two); await h.wait(300);
  const bubbles = () => [...document.querySelectorAll("#cv [data-pending]")];
  check("unconfirmed: the next message doesn't replace the first", bubbles().length === 2 && bubbles()[0].textContent.includes(one) && bubbles()[1].textContent.includes(two), bubbles().map((b) => b.textContent).join(" | "));
  await h.reload();
  check("unconfirmed: after a reload both are still there, not confirmed", bubbles().length === 2 && bubbles().every((b) => /Not confirmed yet/.test(b.textContent)) && bubbles()[1].textContent.includes(two), bubbles().map((b) => b.textContent).join(" | "));
  await h.wait(5200); await tick();
  check("unconfirmed: each has its own Send again", bubbles().filter((b) => b.querySelector("[data-resend]")).length === 2, "");
  const sentAt = H.sent.length; H.sendUnknown = false;
  bubbles()[1]?.querySelector("[data-resend]")?.click(); await h.wait(300);
  check("unconfirmed: Send again sends that one's words", H.sent.length === sentAt + 1 && H.sent.at(-1) === two, JSON.stringify(H.sent.slice(sentAt)));
  check("unconfirmed: the other is still waiting, with its Send again", bubbles().some((b) => b.textContent.includes(one) && b.querySelector("[data-resend]")), bubbles().map((b) => b.textContent).join(" | "));
  H.messages = [...H.messages, ...[one, two].map((t) => ({ from: "me", by: "you", text: t, at: new Date().toISOString() }))]; await tick();
  check("unconfirmed: the record's copies replace both, and nothing is kept", bubbles().length === 0 && !Object.keys(localStorage).some((k) => k.includes("unconfirmed:")), Object.keys(localStorage).join(","));
  // 8c. A short or empty answer isn't the window sliding, so an unconfirmed 'Yes' with an earlier 'Yes' in the record
  // stays when one read comes back without the old copy and the next has it again.
  H.messages = [...H.messages, { from: "me", by: "you", text: "Yes", at: new Date().toISOString() }]; await tick();
  sendText("Yes"); await h.wait(300);
  check("slide: the unconfirmed 'Yes' waits for its own copy", bubbles().length === 1 && bubbles()[0].textContent.includes("Yes"), bubbles().length);
  H.readOnce = (m) => m.filter((x) => x.text !== "Yes"); await tick(); await tick();
  check("slide: a shorter read, then the old copy back: still waiting", bubbles().length === 1, bubbles().length);
  H.readOnce = () => []; await tick(); await tick();
  check("slide: an empty read, then the old copy back: still waiting", bubbles().length === 1, bubbles().length);
  H.messages = [...H.messages, { from: "me", by: "you", text: "Yes", at: new Date().toISOString() }]; await tick();
  check("slide: its own copy clears it", bubbles().length === 0, bubbles().length);
  H.noEcho = false;
  // 9. OpenRig's checks on stuck work: handed to the agent, folded into one line, a count for a run.
  const sweep = (t) => ({ from: "other", sender: "OpenRig", handoff: true, text: t, at: new Date().toISOString() });
  H.messages = [...H.messages, sweep("Stuck sweep: unclaimed-backlog on review@team"), sweep("Wake escalation: 1 baton(s) stuck — no answer"), sweep("Stuck sweep: stale-claim on build@team"), sweep("Waiting on the person: build@team is at a permission prompt; no input was sent")]; await tick();
  const stuck = () => document.querySelector("#cv [data-stuck-checks]");
  check("stuck work: a run of OpenRig's checks folds into one closed line, with its count", !!stuck() && stuck().dataset.stuckChecks === "4" && /^OpenRig checked on the team's work 4 times · Show/.test(stuck().querySelector("summary")?.textContent ?? "") && !stuck().querySelector("details").open, stuck()?.textContent);
  check("stuck work: opened, each check reads as it was", (stuck()?.querySelectorAll(".bub").length ?? 0) === 4, "");
  // Only OpenRig's checks fold. The lead's replies after one, even in the turn it
  // started, are shown: that's where it finishes the person's work ("Done: the zine is live at …") or asks them something.
  H.messages = [...H.messages, { from: "me", by: "you", text: "Thanks.", at: new Date().toISOString() },
    sweep("Stuck sweep: unclaimed-backlog on review@team, for its delegation parent lead@team (1 row)"),
    { from: "agent", text: "Done: the zine is live at https://example.com/zine.", at: new Date().toISOString() }]; await tick();
  const lastFold = [...document.querySelectorAll("#cv [data-stuck-checks]")].at(-1);
  check("a single check folds alone; the lead's reply after it is shown", lastFold?.dataset.stuckChecks === "1" && !lastFold.textContent.includes("the zine is live") && h.rows().at(-1).textContent.includes("Done: the zine is live"), h.rows().at(-1).textContent.slice(0, 80));
  h.leave();
  // 5. A link check that never answers: the thread still paints at once, with the message's words, never "Loading the conversation…".
  H.hangResolve = true; H.messages = [{ from: "agent", text: "Done: the label is at /home/ana/seed-labels/label.md", at: new Date().toISOString() }];
  const opened = await Promise.race([h.reload().then(() => true), h.wait(3000).then(() => false)]);
  check("a hung link check: the first read paints at once", opened && h.rows().length === 1 && h.rows()[0].textContent.includes("/home/ana/seed-labels/label.md")
    && !h.cv().textContent.includes("Loading the conversation"), `${opened} ${h.cv().textContent.slice(0, 80)}`);
  H.hangResolve = false;
  // 6. Another machine's agent (opts.request). Where this Studio can't type into it, the box still takes words and they
  // can only go as a request (ticked, locked); where it can, the request is unticked and a plain Send goes to the conversation.
  // reqHold: the request hasn't answered yet (resolve it with the answer).
  const request = { hint: "lead gets this as a request.", send: async (text) => { H.requests.push(text); const hold = H.reqHold; H.reqHold = null; return hold ? await hold : { ok: true }; } };
  const req = () => document.querySelector("#send [data-as-request]"), sendBtn = () => document.querySelector("#send button[type=submit]");
  H.messages = [msg(1)]; H.canSend = false; h.leave(); _forgetConversations(); await h.open({ request });
  check("typing off: the box and Send are usable", !h.ta().disabled && !sendBtn().disabled, `${h.ta().disabled} ${sendBtn().disabled}`);
  check("typing off: 'Send as a queue request' is ticked and locked, and the hint says why", req()?.checked && req()?.getAttribute("aria-disabled") === "true" && document.querySelector("#send .v2a-chint")?.textContent === "Answers show in Work", document.querySelector("#send .v2a-chint")?.textContent);
  const sentBeforeReq = H.sent.length; h.ta().value = "Please look at the label"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  check("typing off: Send goes as a request, never into the conversation", H.requests.at(-1) === "Please look at the label" && H.sent.length === sentBeforeReq && h.ta().value === "", `${JSON.stringify(H.requests)} ${H.sent.length - sentBeforeReq}`);
  check("typing off: still ticked and locked after a send", req()?.checked && req()?.getAttribute("aria-disabled") === "true");
  // Send fails open. A caller that doesn't know yet (another machine's page passes no canSend): while the first read is out the box is never
  // request-only, and Send works, as a plain message; only a successful read saying the agent can't take one makes it request-only. A read
  // that fails never turns Send off or drops a submit.
  { let release = () => {}; H.canSend = true; h.leave(); _forgetConversations(); await h.wait(30); H.holdAll = new Promise((r) => { release = r; });
    const readsB = H.reads, opening = h.open({ request, canSend: undefined }); await h.wait(60);
    const sentB = H.sent.length, reqB = H.requests.length; h.ta().value = "quick words"; h.ta().dispatchEvent(new Event("input")); sendBtn()?.click(); await h.wait(60);
    check("while it's read: unticked, and Send sends the words as a message, never a request", H.reads > readsB && !!req() && !req().checked && req().getAttribute("aria-disabled") !== "true" && H.sent.at(-1) === "quick words" && H.sent.length === sentB + 1 && H.requests.length === reqB && h.ta().value === "", `reads ${H.reads - readsB} ${req()?.checked} ${H.sent.length - sentB} ${H.requests.length - reqB} ${h.ta().value}`);
    H.holdAll = null; release(); await opening; await h.wait(60);
    check("once read (it takes messages): still unticked, and Send is free", !req().checked && sendBtn()?.disabled === false, `${req()?.checked} ${sendBtn()?.disabled}`); }
  { let release = () => {}; H.canSend = false; h.leave(); _forgetConversations(); await h.wait(30); H.holdAll = new Promise((r) => { release = r; });
    const opening = h.open({ request, canSend: undefined }); await h.wait(60);
    check("a caller that doesn't know: unticked and Send on while it reads", !!req() && !req().checked && sendBtn()?.disabled === false, `${req()?.checked} ${sendBtn()?.disabled}`);
    H.holdAll = null; release(); await opening; await h.wait(60);
    check("only a read saying it can't take a message makes the box request-only", req()?.checked && req()?.getAttribute("aria-disabled") === "true" && sendBtn()?.disabled === false, `${req()?.checked} ${sendBtn()?.disabled}`); }
  // A send before the first read (CodeRabbit J228S on #5767): its bubble shows Sending… under the loading line with the box cleared, and the
  // first read still applies when it lands (here: the agent takes only requests), with no poll needed.
  { let release = () => {}, answer = () => {}; H.canSend = false; h.leave(); _forgetConversations(); await h.wait(30); H.holdAll = new Promise((r) => { release = r; });
    const opening = h.open({ request, canSend: undefined }); await h.wait(60);
    H.sendHold = new Promise((r) => { answer = r; }); h.ta().value = "early words 5767"; h.ta().dispatchEvent(new Event("input")); sendBtn()?.click(); await h.wait(60);
    const bubble = [...h.cv().querySelectorAll("[data-pending]")].find((n) => n.textContent.includes("early words 5767"));
    check("sent before the first read: its bubble shows Sending…, and the box is cleared", !!bubble && bubble.textContent.includes("Sending…") && h.ta().value === "", `${bubble?.textContent} | ${h.ta().value}`);
    const readsB = H.reads; H.holdAll = null; release(); await h.wait(80);
    check("the first read still applies: request-only, with no further read", req()?.checked && req()?.getAttribute("aria-disabled") === "true" && H.reads === readsB, `${req()?.checked} ${req()?.getAttribute("aria-disabled")} reads +${H.reads - readsB}`);
    answer(); await opening; await h.wait(60); H.messages = H.messages.filter((m) => m.text !== "early words 5767"); }
  // A message refused before the read said request-only: its button sends exactly those words as one request, never natively again, and
  // never over what was typed since.
  { let release = () => {}; H.canSend = false; h.leave(); _forgetConversations(); await h.wait(30); H.holdAll = new Promise((r) => { release = r; });
    const opening = h.open({ request, canSend: undefined }); await h.wait(60);
    H.sendFail = true; h.ta().value = "refused early 5767"; h.ta().dispatchEvent(new Event("input")); sendBtn()?.click(); await h.wait(60); H.sendFail = false;
    H.holdAll = null; release(); await opening; await h.wait(80);
    const btn = h.cv().querySelector("[data-pending-failed] [data-resend]");
    check("refused, then request-only: the bubble offers Send as a request, not Retry", btn?.textContent === "Send as a request", btn?.textContent);
    h.ta().value = "newer draft"; h.ta().dispatchEvent(new Event("input"));
    const sentB = H.sent.length, reqB = H.requests.length; btn?.click(); await h.wait(80);
    check("it goes as exactly one request, no message, and the newer draft stays", H.requests.length === reqB + 1 && H.requests.at(-1) === "refused early 5767" && H.sent.length === sentB && h.ta().value === "newer draft"
      && ![...h.cv().querySelectorAll("[data-pending]")].some((n) => n.textContent.includes("refused early 5767")), `${H.requests.slice(reqB)} ${H.sent.length - sentB} ${h.ta().value}`); }
  // The same, but the person leaves while the request is on its way, and it's accepted: back on the page, the failed bubble is gone, and
  // nothing offers those words again. A refused one keeps them.
  for (const [answer, gone] of [[{ ok: true }, true], [{ ok: false, why: "No." }, false]]) {
    let release = () => {}, reply = () => {}; H.canSend = false; h.leave(); _forgetConversations(); await h.wait(30); H.holdAll = new Promise((r) => { release = r; });
    const words = `left early 5767 ${answer.ok}`;
    const opening = h.open({ request, canSend: undefined }); await h.wait(60);
    H.sendFail = true; h.ta().value = words; h.ta().dispatchEvent(new Event("input")); sendBtn()?.click(); await h.wait(60); H.sendFail = false;
    H.holdAll = null; release(); await opening; await h.wait(80);
    const sentB = H.sent.length, reqB = H.requests.length;
    H.reqHold = new Promise((r) => { reply = r; }); h.cv().querySelector("[data-pending-failed] [data-resend]")?.click(); await h.wait(40);
    h.leave(); reply(answer); await h.wait(80);
    await h.open({ request }); await h.wait(120);
    const still = [...h.cv().querySelectorAll("[data-pending]")].some((n) => n.textContent.includes(words));
    check(`left while its request was on its way, ${answer.ok ? "accepted: the bubble is gone" : "refused: the words stay"}; one request, no message`,
      still === !gone && H.requests.length === reqB + 1 && H.sent.length === sentB, `still ${still} requests +${H.requests.length - reqB} sent +${H.sent.length - sentB}`);
  }
  h.leave(); store.clear(); localStorage.clear(); _forgetConversations();   // the refused one's kept words go, so later cases start clean
  { H.canSend = true; H.fail = true; h.leave(); _forgetConversations(); await h.open({ request, canSend: undefined }); await h.wait(60);
    const sentB = H.sent.length, reqB = H.requests.length; h.ta().value = "still goes"; h.ta().dispatchEvent(new Event("input"));
    check("a read that fails: Send stays on", sendBtn()?.disabled === false && !h.ta().disabled, `${sendBtn()?.disabled} ${h.ta().disabled}`);
    sendBtn()?.click(); await h.wait(60);
    check("a read that fails: the words go as a message, never dropped", H.sent.at(-1) === "still goes" && H.sent.length === sentB + 1 && H.requests.length === reqB, `${H.sent.length - sentB} ${H.requests.length - reqB}`);
    H.fail = false; }
  H.canSend = true; h.leave(); _forgetConversations(); await h.open({ request });
  check("typing on: 'Send as a queue request' is there, unticked and free", !!req() && !req().checked && req().getAttribute("aria-disabled") !== "true");
  const reqBefore = H.requests.length; h.ta().value = "plain hello"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  check("typing on: a plain Send goes to the conversation", H.sent.at(-1) === "plain hello" && H.requests.length === reqBefore, `${H.sent.at(-1)} ${H.requests.length - reqBefore}`);
  // An unknown outcome: the words stay and Send stays off until they're edited (no double send).
  request.send = async (text) => { H.requests.push(text); return { ok: false, unknown: true, why: "We couldn't confirm it was sent." }; };
  req().checked = true; h.ta().value = "maybe sent"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  check("unknown request: the words stay and Send is off", h.ta().value === "maybe sent" && sendBtn().disabled, `${h.ta().value} ${sendBtn().disabled}`);
  h.ta().value = "maybe sent!"; h.ta().dispatchEvent(new Event("input"));
  check("unknown request: an edit turns Send back on", !sendBtn().disabled);
  // On its way (#5164 round, O3 and +1): a conversation read's repaint keeps Send off until the answer, and words typed meanwhile stay.
  let reply = null;
  request.send = (text) => new Promise((r) => { reply = (v) => { H.requests.push(text); r(v); }; });
  req().checked = true; h.ta().value = "one request"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  check("pending request: Send is off", sendBtn().disabled);
  await tick();
  check("pending request: a conversation read's repaint keeps Send off", sendBtn().disabled && !!reply);
  h.ta().value = "one request, and more"; h.ta().dispatchEvent(new Event("input"));
  reply({ ok: true }); await h.wait(50);
  check("pending request: words typed while it was on its way stay after it's sent", h.ta().value === "one request, and more" && !sendBtn().disabled, `${h.ta().value} ${sendBtn().disabled}`);
  // O1: the person leaves while it's on its way, its outcome is unknown, and they come back: the same words are still held.
  req().checked = true; h.ta().value = "sent while I left"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  h.leave(); reply({ ok: false, unknown: true, why: "We couldn't confirm it was sent." }); await h.wait(50);
  await h.open({ request });
  check("left and back: the unconfirmed words are still held, Send off", h.ta().value === "sent while I left" && sendBtn().disabled, `${h.ta().value} ${sendBtn().disabled}`);
  // And a request that went through while the person was away: back, its words are gone and Send is free.
  req().checked = true; h.ta().value = "went through while away"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  h.leave(); reply({ ok: true }); await h.wait(50);
  await h.open({ request });
  check("left and back after it went: no words held, Send on", h.ta().value === "" && !sendBtn().disabled, `${h.ta().value} ${sendBtn().disabled}`);
  // A request whose page closed before its answer (no answer ever comes back to it) holds Send only for a while; then it
  // reads as unconfirmed: its words stay held, and an edit lets them go.
  request.send = () => new Promise(() => {});
  req().checked = true; h.ta().value = "closed mid-send"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  h.leave(); await h.wait(120);
  await h.open({ request, requestPendingMs: 100 });
  check("an old pending request reads as unconfirmed: its words held, Send off", h.ta().value === "closed mid-send" && sendBtn().disabled, `${h.ta().value} ${sendBtn().disabled}`);
  h.ta().value = "closed mid-send, again"; h.ta().dispatchEvent(new Event("input"));
  check("an old pending request: an edit turns Send back on", !sendBtn().disabled);
  // CodeRabbit 5031633576: an older request settling late never clears a newer one's hold.
  const replies = [];
  request.send = () => new Promise((r) => { replies.push(r); });
  h.leave(); await h.open({ request, requestPendingMs: 100 });
  req().checked = true; h.ta().value = "request A"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(150);   // A pending, past its 100 ms
  req().checked = true; h.ta().value = "request B"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(50);
  replies[0]({ ok: true }); await h.wait(50);   // A settles after B started
  check("an older request settling never clears a newer one's hold", sendBtn().disabled && h.ta().value === "request B", `${sendBtn().disabled} ${h.ta().value}`);
  // CodeRabbit 5031633585 / 4992060117: B settles while the view is closed; back, the status says its outcome, never "Sending…".
  h.leave(); replies[1]({ ok: true }); await h.wait(50);
  await h.open({ request, requestPendingMs: 100 });
  check("a request settled while the view was closed: back, its outcome shows, never 'Sending…'", document.querySelector("#sent")?.textContent === "Added to lead's queue.", document.querySelector("#sent")?.textContent);
  // 7. Every message starts with its sender's name (#5355). Where the look has no name (your own bubble, a follow-on reply) it's there for
  // screen readers only and takes no room. An unmarked input could be anyone's, so it never reads "You".
  const from = (who, m) => [who, { text: "Hi.", at: new Date(Date.UTC(2026, 10, 21, 20, 0)).toISOString(), ...m }];
  const said = [from("You, ", { from: "me", by: "you" }), from("lead · ", { from: "agent" }), from("lead, ", { from: "agent" }), from("To lead, ", { from: "me" }),
    from("Sam · ", { from: "me", byName: "Sam" }), from("From reviewer · ", { from: "other", sender: "reviewer" }), from("You", { from: "me", by: "you", at: undefined })];
  H.messages = said.map(([, m]) => m); await h.reload();
  const names = h.rows().map((r) => r.firstElementChild.textContent);
  check("every message starts with its sender's name, and its time where it has one", names.length === said.length
    && said.every(([who, m], i) => (m.at ? names[i].startsWith(who) && /\d:\d\d/.test(names[i].slice(who.length)) : names[i] === who)), names.join(" | "));
  const unheard = h.rows().map((r) => r.firstElementChild).filter((n) => n.closest('[aria-hidden="true"]') || !n.checkVisibility({ visibilityProperty: true })).length;
  check("no name is hidden from screen readers", unheard === 0, unheard);
  const roomless = h.rows().filter((r) => r.offsetHeight === r.querySelector(".bub").offsetHeight).length;
  check("a name the look leaves out takes no room", roomless === 4, roomless);
  // A long earlier session scrolls in its own box: the names hidden in it don't stretch the page.
  await h.open({ api: { sessions: async () => ({ ok: true, supported: true, current: {}, earlier: [{ id: "s1" }] }),
    earlier: async () => ({ ok: true, messages: Array.from({ length: 60 }, (_, i) => msg(i)) }) } });
  await h.wait(50); document.querySelector("[data-earlier-toggle]")?.click(); await h.wait(300);
  const hidden = [...document.querySelectorAll("[data-earlier-msgs] .vh")], pageHeight = () => document.scrollingElement.scrollHeight, withNames = pageHeight();
  for (const n of hidden) n.style.display = "none";
  check("an earlier session's hidden names don't stretch the page", hidden.length === 30 && withNames === pageHeight(), `${hidden.length} names: ${withNames} -> ${pageHeight()}`);
  h.leave();
  // An agent asleep, on a computer whose OpenRig can't wake it from a message yet: Not sent, the way forward first, the update line, and one
  // queue request with what it was about; its words stay, in its queue, across a reload, and go only on its own hand-off in the record.
  H.messages = [msg(1)]; H.canSend = true; H.noEcho = true; _forgetConversations();
  agent.about = { sleep: { state: "asleep", reason: null, lastWokeAt: null, wakeStartedAt: null } }; H.sendAsleep = true; H.asleepAbout = "About (qitem-20261227000000-abcd): The plan\n\n";
  await h.open();
  const pend = () => document.querySelector("#cv [data-pending]");
  h.ta().value = "Are you there?"; h.ta().dispatchEvent(new Event("input")); document.querySelector("#send").requestSubmit(); await h.wait(300);
  check("asleep: Not sent, the way forward first, the update line, and one queue request",
    !!pend()?.matches("[data-no-wake]") && /lead is asleep, and a message can't wake it on this machine yet\. A queue request does\./.test(pend()?.textContent ?? "") && /Updating OpenRig on .+ lets messages wake it too\./.test(pend()?.textContent ?? "") && !!pend()?.querySelector("[data-wake-request]"), pend()?.textContent);
  await h.reload();
  pend()?.querySelector("[data-wake-request]")?.click(); await h.wait(300);
  check("asleep: the queue request files the words once, with what they were about and the bubble's own id; the words stay, in its queue",
    H.wakeRequests?.length === 1 && H.wakeRequests[0].text === "About (qitem-20261227000000-abcd): The plan\n\nAre you there?" && /^[a-f0-9]{24}$/.test(H.wakeRequests[0].id) && !!pend()?.matches("[data-queued]") && /In lead's queue/.test(pend()?.textContent ?? ""), `${JSON.stringify(H.wakeRequests)} ${pend()?.textContent}`);
  await h.reload();
  check("asleep: after a reload, still in its queue", !!pend()?.matches("[data-queued]"), pend()?.textContent);
  H.messages = [...H.messages, { from: "agent", text: "Something else.", at: new Date(Date.now() + 1000).toISOString(), id: "m-wake-3" }]; await h.wait(2400);
  check("asleep: an unrelated line never takes the queued words away", !!pend()?.matches("[data-queued]"), pend()?.textContent ?? "");
  // The same words from someone else in the record aren't its hand-off: the queued words stay (CodeRabbit on #5747).
  H.messages = [...H.messages, { from: "me", by: "sam@external", text: "Are you there?", at: new Date(Date.now() + 1500).toISOString(), id: "m-wake-3b" }]; await h.wait(2400);
  check("asleep: the same words sent by someone else never take the queued words away", !!pend()?.matches("[data-queued]"), pend()?.textContent ?? "");
  H.messages = [...H.messages, { from: "other", sender: "you", handoff: true, qitemId: `qitem-wake-${H.wakeRequests[0].id}`, text: "Are you there?", at: new Date(Date.now() + 2000).toISOString(), id: "m-wake-4" }]; await h.wait(2400);
  check("asleep: once its request is in the record, the queued words go", !pend(), pend()?.textContent ?? "");
  // A queue request whose answer is unknown stays a queue request across a reload: Send again files the same request (its id, its words and
  // what they were about), never a chat send that could deliver them twice (CodeRabbit on #5747).
  H.messages = [msg(1)]; H.wakeRequests = []; H.sent = []; _forgetConversations(); store.clear();
  await h.open();
  h.ta().value = "Still there?"; h.ta().dispatchEvent(new Event("input")); document.querySelector("#send").requestSubmit(); await h.wait(300);
  H.wakeAnswer = { ok: false, status: 502, unknown: true, why: "We couldn't confirm it went in the queue." };
  pend()?.querySelector("[data-wake-request]")?.click(); await h.wait(300);
  H.wakeAnswer = null;
  h.leave(); _forgetConversations(); await h.open({ echoLateMs: 0 }); await h.wait(300);   // a reload, with Send again showing at once
  document.querySelector("#cv [data-pending] [data-resend]")?.click(); await h.wait(300);
  check("asleep: an unknown queue request's Send again, after a reload, files the same request and sends no chat message",
    H.wakeRequests.length === 2 && H.wakeRequests[1].id === H.wakeRequests[0].id && H.wakeRequests[1].text === H.wakeRequests[0].text
      && /^About \(qitem-20261227000000-abcd\): The plan\n\nStill there\?$/.test(H.wakeRequests[1].text) && H.sent.length === 0 && !!pend()?.matches("[data-queued]"),
    `${JSON.stringify(H.wakeRequests)} sent=${JSON.stringify(H.sent)} ${pend()?.textContent ?? ""}`);
  // A person who leaves while the queue request is on its way finds it filed when they come back, never failed with the queue action again.
  H.messages = [msg(1)]; H.wakeRequests = []; _forgetConversations(); store.clear();
  await h.open();
  h.ta().value = "Are you awake?"; h.ta().dispatchEvent(new Event("input")); document.querySelector("#send").requestSubmit(); await h.wait(300);
  let letGo = () => {}; H.wakeHold = new Promise((r) => { letGo = r; });
  pend()?.querySelector("[data-wake-request]")?.click(); await h.wait(100);
  h.leave(); letGo(); await h.wait(100);
  await h.open(); await h.wait(300);
  check("asleep: a queue request that lands after the person left is kept as filed", !!pend()?.matches("[data-queued]") && !pend()?.querySelector("[data-wake-request]"), pend()?.textContent ?? "(none)");
  H.sendAsleep = false; H.noEcho = false; agent.about = undefined;
  // Pictures with a message: pasted into the box, shown small above it (removable), saved on the agent's machine as Send is pressed, and
  // sent as their paths after the words; the thread then draws them as pictures. One that can't be saved keeps everything, with why.
  {
    H.messages = [msg(1)]; H.canSend = true; H.pictures = []; H.pictureFail = false; h.leave(); _forgetConversations(); await h.open();
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])], "screen.png", { type: "image/png" });
    const paste = (f) => { const dt = new DataTransfer(); dt.items.add(f); h.ta().dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); };
    paste(png); paste(png); await h.wait(30);
    check("pictures: pasted pictures wait above the box, each removable", document.querySelectorAll("#send [data-pics] .v2a-pic").length === 2 && !!document.querySelector("#send [data-pics] .v2a-pic-x") && !!document.querySelector("#send [data-pic-input]"), document.querySelector("#send")?.innerHTML.slice(0, 200));
    document.querySelector("#send [data-pics] .v2a-pic-x")?.click(); await h.wait(20);
    check("pictures: removing one leaves the other", document.querySelectorAll("#send [data-pics] .v2a-pic").length === 1);
    const sentB = H.sent.length; h.ta().value = "What's wrong here?"; h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(120);
    const text = H.sent.at(-1) ?? "";
    check("pictures: Send saves the picture, then sends the words and its path on its own line", H.sent.length === sentB + 1 && H.pictures.length === 1 && /^What's wrong here\?\n\n\/home\/ana\/\.openrig\/uploads\/lead@team\/pasted-20260101T120001-abc121\.png$/.test(text) && !document.querySelector("#send [data-pics]"), JSON.stringify(text));
    await h.wait(80);
    const shown = [...document.querySelectorAll("#cv [data-msg-pics] img")];
    check("pictures: the thread draws the message's picture, with its words, never the bare path", shown.length === 1 && /\/picture\/pasted-20260101T120001-abc121\.png$/.test(shown[0].getAttribute("src") ?? "") && !h.cv().textContent.includes("/uploads/"), h.cv().innerHTML.slice(-300));
    H.pictureFail = true; paste(png); await h.wait(20); h.ta().value = "again"; h.ta().dispatchEvent(new Event("input")); const sentC = H.sent.length; sendBtn().click(); await h.wait(80);
    check("pictures: one that can't be saved keeps the words and the picture, and says why", H.sent.length === sentC && h.ta().value === "again" && document.querySelectorAll("#send [data-pics] .v2a-pic").length === 1 && /too big/.test(document.querySelector("#sent")?.textContent ?? ""), `${H.sent.length - sentC} ${h.ta().value} ${document.querySelector("#sent")?.textContent}`);
    H.pictureFail = false; h.leave();
  }
  // While the pictures save, Send is off (a second Enter sends nothing), the words typed meanwhile stay in the box, and the
  // pictures leave it only once the send has them; a queue request with pictures is refused, and so is a message their paths would make too long.
  {
    H.messages = [msg(1)]; H.canSend = true; H.pictures = []; H.pictureFail = false; h.leave(); _forgetConversations(); await h.open({ request });
    const png = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13])], "screen.png", { type: "image/png" });
    const paste = (f) => { const dt = new DataTransfer(); dt.items.add(f); h.ta().dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true })); };
    let release = () => {}; H.pictureHold = new Promise((r) => { release = r; });
    paste(png); await h.wait(20); h.ta().value = "First words"; h.ta().dispatchEvent(new Event("input"));
    const sentB = H.sent.length; sendBtn().click(); await h.wait(40);
    check("while the pictures save, Send is off", sendBtn()?.disabled === true, String(sendBtn()?.disabled));
    document.querySelector("#send")?.requestSubmit(); await h.wait(40);
    h.ta().value = "Newer words"; h.ta().dispatchEvent(new Event("input"));
    H.pictureHold = null; release(); await h.wait(150);
    check("one picture saved and one message sent, though Send was pressed twice", H.pictures.length === 1 && H.sent.length === sentB + 1, `${H.pictures.length} ${H.sent.length - sentB}`);
    check("the message is the words Send was pressed with, and its path", /^First words\n\n\/home\/ana\//.test(H.sent.at(-1) ?? ""), JSON.stringify(H.sent.at(-1)));
    check("words typed while the pictures saved stay in the box", h.ta().value === "Newer words", h.ta().value);
    // A queue request carries words only.
    paste(png); await h.wait(20); req().checked = true; h.ta().value = "As a request"; h.ta().dispatchEvent(new Event("input"));
    const reqB = H.requests.length, picB = H.pictures.length; sendBtn().click(); await h.wait(60);
    check("a queue request with pictures is refused and says so; nothing is lost", H.requests.length === reqB && H.pictures.length === picB && document.querySelectorAll("#send [data-pics] .v2a-pic").length === 1 && /can't go with a queue request/.test(document.querySelector("#sent")?.textContent ?? ""), `${H.requests.length - reqB} ${document.querySelector("#sent")?.textContent}`);
    req().checked = false;
    // Too long with its paths: said before anything is saved.
    h.ta().value = "x".repeat(3900); h.ta().dispatchEvent(new Event("input")); sendBtn().click(); await h.wait(60);
    check("a message its pictures' paths would make too long is said before anything is saved", H.pictures.length === picB && /would pass 4,000 characters/.test(document.querySelector("#sent")?.textContent ?? ""), document.querySelector("#sent")?.textContent);
    h.leave();
  }
  // Picture cases leave a draft/picture in their shared view; the held-message cases start independently.
  h.leave(); _forgetConversations();
  H.sendHeld = true; H.noEcho = true; H.requestRefused = false; H.requestUnknown = false;
  await h.open();
  sendText("overnight held"); await h.wait(300);
  const realNow = Date.now;
  try { Date.now = () => realNow() + 7 * 3600000; await h.reload();
    check("held survives an overnight reload", /overnight held/.test(pending()?.textContent ?? ""), pending()?.textContent);
  } finally { Date.now = realNow; }
  H.requestAnswer = { ok: false, status: 0 };
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  check("lost conversion response keeps the held identity and reconciliation controls", !!pending()?.querySelector("[data-cancel-held]") && /couldn't confirm.*queue/.test(statusLine()), statusLine());
  await h.reload();
  check("lost conversion uncertainty survives reload with the same held controls", !!pending()?.querySelector("[data-cancel-held]") && /couldn't confirm it went in the queue/.test(pending()?.textContent ?? ""), pending()?.textContent);
  H.requestDelayMs = 300;
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(30); h.leave(); await h.wait(450); await h.open();
  check("conversion settles shared state after navigation", !pending(), pending()?.outerHTML);
  H.requestDelayMs = 0;
  sendText("cancel after leaving"); await h.wait(300);
  H.cancelDelayMs = 300;
  pending()?.querySelector("[data-cancel-held]")?.click(); await h.wait(30); h.leave(); await h.wait(450); await h.open();
  check("Cancel settles shared state after navigation", !pending(), pending()?.outerHTML);
  H.cancelDelayMs = 0;
  sendText("failed conversion overnight"); await h.wait(300); H.requestRefused = true;
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  try { Date.now = () => realNow() + 7 * 3600000; await h.reload();
    check("failed conversion keeps its words and same-id Retry overnight", /failed conversion overnight/.test(pending()?.textContent ?? "") && !!pending()?.querySelector("[data-resend]"), pending()?.outerHTML);
  } finally { Date.now = realNow; }
  H.requestRefused = false; H.requestAnswer = { ok: false, status: 0 };
  pending()?.querySelector("[data-resend]")?.click(); await h.wait(300);
  check("a lost Retry response replaces the old refusal with uncertainty and keeps reconciliation controls", !!pending()?.matches("[data-held]") && /couldn't confirm it went in the queue/.test(pending()?.textContent ?? "") && !/wasn't put in the queue/.test(pending()?.textContent ?? ""), pending()?.textContent);
  pending()?.querySelector("[data-request-held]")?.click(); await h.wait(300);
  // This is a first message to a fresh agent, independent of retained recovery bubbles above.
  h.leave(); agent.id = "first-message@team";
  const firstCtrl = new AbortController(), host = document.getElementById("host");
  firstSend(host, agent, ctx, firstCtrl.signal);
  const firstForm = host.querySelector("[data-first-send]");
  check("a fresh agent renders its first-message form", !!firstForm, host.textContent);
  if (!firstForm) { firstCtrl.abort(); return out; }
  const firstBox = firstForm.querySelector("textarea");
  let releaseFirst; H.sendHold = new Promise(r => { releaseFirst = r; });
  firstBox.value = "  first message  "; firstBox.dispatchEvent(new Event("input")); firstForm.requestSubmit(); await h.wait(20);
  firstBox.value = "my next draft"; firstBox.dispatchEvent(new Event("input")); releaseFirst(); await h.wait(100);
  check("first-send held response preserves words typed while waiting", firstBox.value === "my next draft", firstBox.value);
  firstCtrl.abort(); host.replaceChildren(); await h.open();
  check("first-send newer draft is persisted for the conversation", h.ta().value === "my next draft", h.ta().value);
  h.leave();
  return out;
};
window.harnessReady = true;
