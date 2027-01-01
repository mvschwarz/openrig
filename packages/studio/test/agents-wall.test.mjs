// The Agents wall: the host's batched latest-per-agent read and the wall's layout and words.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost, deliveredBlocks, unwrapPasted, plumbingOf } from "../server/host.mjs";
import { fit, filterAgents, tileMessages as tileMessagesTpl, noChatHtml as noChatTpl, statusLine, SIZES, exchangeMessages, netStatus, needsSeats, replyHint, tileText as tileTextTpl,
  filterCount, needsMe, rigSections, remoteTile, remoteWords, remotePage, WWORDS } from "../web/places/agents/wall.mjs";
// The wall's tiles draw through lit-html, so these return templates; the checks read them as the HTML lit-html draws.
import { toHtml } from "./browser/tpl-string.mjs";
const tileMessages = (...a) => toHtml(tileMessagesTpl(...a)), noChatHtml = (...a) => toHtml(noChatTpl(...a)), tileText = (t) => toHtml(tileTextTpl(t));

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "b", terminalBearer: "tb", workspace: "Northwind", lead: "lead@team", customer: "maya@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
const AGENTS = [
  { key: "k-lead", seat: "lead@team", runtime: "claude-code", logicalId: "x.lead", available: true, conversation: "c-lead", state: "working" },
  { key: "k-qa", seat: "qa@team", runtime: "codex", logicalId: "x.qa", available: true, conversation: "c-qa", state: "idle" },
  { key: "k-pi", seat: "pi@team", runtime: "pi", logicalId: "x.pi", available: true, conversation: null, state: "running" },
];

async function serve(t, { chat, records }) {
  const cfg = { ...CFG };
  const fetchImpl = async (input, init) => {
    const u = new URL(input);
    const m = u.pathname.match(/^\/api\/sessions\/([^/]+)\/generation-record$/);
    if (m) {
      assert.equal(init?.headers?.authorization, "Bearer tb", "the meta read uses the terminal bearer");
      assert.equal(u.searchParams.has("sinceBytes"), false, "meta only, never a tail");
      const r = records[decodeURIComponent(m[1])]; return r ? new Response(JSON.stringify(r)) : new Response("{}", { status: 404 });
    }
    return new Response("[]");
  };
  const h = await createHost(cfg, { boxChat: chat, fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close());
  cfg.port = s.address().port;
  return async (q) => { const r = await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/latest${q}`); return { status: r.status, timing: r.headers.get("server-timing"), body: await r.json() }; };
}
const chatOf = (log, convo = {}) => ({ handle: async (req, verb) => {
  log.push(verb);
  if (verb === "roster") return [200, { groups: [{ agents: AGENTS }] }];
  const fn = convo[verb]; if (fn) return fn(req);
  return [200, { messages: Array.from({ length: 30 }, (_, i) => ({ from: i % 2 ? "agent" : "user", text: `m${i}`, at: `t${i}` })) }];
} });

test("latest: one roster, a meta cursor per agent, a tail only for changed agents, newest 20, Pi as no-chat-record", async (t) => {
  const log = [], records = { "lead@team": { generationId: "g1", totalBytes: 100 }, "qa@team": { generationId: "g9", totalBytes: 50 } };
  const get = await serve(t, { chat: chatOf(log), records });
  const ids = "?ids=lead%40team,qa%40team,pi%40team";
  const a = await get(ids + "&c=,,");
  assert.equal(a.status, 200); assert.match(a.timing, /^latest;dur=[\d.]+;desc="3 agents"$/);
  const [lead, qa, pi] = a.body.agents;
  assert.match(lead.chat.cursor, /^[a-f0-9]{64}$/); assert.equal(lead.chat.changed, true); assert.equal(lead.chat.messages.length, 20);
  assert.deepEqual(lead.chat.messages.at(-1), { from: "agent", text: "m29", at: "t29" }, "the newest at the end, mapped like the Chat view");
  assert.match(qa.chat.cursor, /^[a-f0-9]{64}$/);
  assert.deepEqual(pi.chat, { cursor: null, changed: false, messages: null, unavailable: "no-chat-record" });
  assert.equal(a.body.canSend, true);
  log.length = 0;
  const b = await get(ids + "&c=" + [lead.chat.cursor, qa.chat.cursor, ""].join(","));
  assert.equal(b.body.agents[0].chat.changed, false); assert.equal(b.body.agents[0].chat.messages, null);
  assert.deepEqual(log.filter((v) => v !== "roster"), [], "unchanged cursors read no tail");
  records["qa@team"] = { generationId: "g9", totalBytes: 80 };
  log.length = 0;
  const c = await get(ids + "&c=" + [lead.chat.cursor, qa.chat.cursor, ""].join(","));
  assert.equal(c.body.agents[1].chat.changed, true); assert.notEqual(c.body.agents[1].chat.cursor, qa.chat.cursor);
  assert.deepEqual(log.filter((v) => v !== "roster"), ["k-qa"], "only the grown Chat is read");
});

test("latest: one unreadable agent never fails the batch; an unknown id is 'gone'; no ids is a plain 400", async (t) => {
  const log = [], records = { "lead@team": { generationId: "g1", totalBytes: 1 }, "qa@team": { generationId: "g2", totalBytes: 1 } };
  const get = await serve(t, { chat: chatOf(log, { "k-qa": () => [503, { reason: "This agent's original conversation couldn't be confirmed." }] }), records });
  const r = await get("?ids=lead%40team,qa%40team,ghost%40team");
  assert.equal(r.body.agents[0].chat.changed, true);
  assert.deepEqual(r.body.agents[1].chat, { cursor: null, changed: false, messages: null, unavailable: "unreadable", why: "This agent's original conversation couldn't be confirmed." });
  assert.deepEqual(r.body.agents[2], { id: "ghost@team", gone: true });
  assert.equal((await get("?ids=")).status, 400);
});

test("a running agent without a Chat record (Pi) keeps its own Terminal", async (t) => {
  const log = [];
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chatOf(log), fetchImpl: async () => new Response("[]") });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const { agents } = await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json();
  assert.deepEqual(agents.map((a) => [a.id, a.capabilities.conversation, a.capabilities.terminal]), [["lead@team", true, true], ["qa@team", true, true], ["pi@team", false, true]]);
});

test("fit: every tile at or above the size floor, the shape nearest 1.35; otherwise the floor and 'more below'", () => {
  const f = fit(4, 1440 - 312, 700, "default");
  assert.ok(f.tileW >= SIZES.default[0] && f.tileH >= SIZES.default[1]); assert.equal(f.more, 0); assert.equal(f.cols, 2);
  const g = fit(16, 1440 - 312, 700, "smaller");
  assert.ok(g.more > 0, "16 don't fit a laptop at Smaller"); assert.equal(g.tileH, SIZES.smaller[1]); assert.equal(g.fits + g.more, 16);
  const big = fit(16, 2560 - 312, 1220, "smaller");
  assert.equal(big.more, 0, "16 fit a big monitor at Smaller"); assert.ok(big.tileW >= 300 && big.tileH >= 220);
  assert.deepEqual(fit(0, 800, 600), { cols: 1, tileW: 380, tileH: 300, fits: 0, more: 0 });
});

test("filters, tile messages and the words: newest at the bottom, You/<agent>, the no-chat text and Terminal link, 'Sent · waiting'", () => {
  const ag = [{ id: "a", state: "working", rig: "r2" }, { id: "b", state: "idle", rig: "r1" }];
  assert.deepEqual(filterAgents(ag, "working", []).map((x) => x.id), ["a"]);
  assert.deepEqual(filterAgents(ag, "pinned", ["b"]).map((x) => x.id), ["b"]);
  assert.deepEqual(filterAgents(ag, "rig", []).map((x) => x.id), ["b", "a"]);
  const msgs = Array.from({ length: 9 }, (_, i) => ({ from: i % 2 ? "agent" : "me", text: `<b>${i}</b>` }));
  const h = tileMessages({ name: "qa" }, msgs);
  assert.equal((h.match(/class="wmsg/g) ?? []).length, 6, "the newest six");
  assert.ok(h.indexOf("&lt;b&gt;3") < h.indexOf("&lt;b&gt;8"), "oldest first, so the newest is at the bottom; text is escaped");
  // An unmarked input reads "To qa" (one rule with the Conversation; only a marked own send reads "You").
  assert.match(h, /<span class="lab lab2">To qa<\/span>/); assert.match(h, /<span class="lab lab2">qa<\/span>/); assert.doesNotMatch(h, />You</);
  const ctx = { href: (r) => `/agents/${r.agent}${r.tab ? "?tab=" + r.tab : ""}` };
  assert.match(noChatHtml({ id: "pi@t", app: "pi", capabilities: { terminal: true } }, ctx), /No chat to show\. Pi agents don't keep a conversation Studio can read yet, so follow this one in its terminal\.<\/p><a class="btn ghost sm" href="\/agents\/pi@t\?tab=term">Terminal →<\/a>/);
  assert.match(noChatHtml({ id: "x@t", app: "codex", capabilities: { terminal: false } }, ctx), /This agent doesn't keep a conversation Studio can read yet, so follow this one in the Terminal app\.<\/p>$/);
  assert.equal(statusLine({ name: "qa", state: "idle" }, true), "Sent · waiting for qa");
  assert.equal(statusLine({ name: "qa", state: "working" }, false), "Working");
  const now = Date.parse("2026-11-18T00:30:00Z");
  assert.equal(statusLine({ name: "qa", state: "running", about: { activity: "working", lastActivity: "2026-11-18T00:16:00Z" } }, false, now), "Working · active 14 min ago");
  assert.equal(statusLine({ name: "qa", about: { activity: "working", lastActivity: "2026-11-18T00:29:30Z" } }, false, now), "Working · active just now");
  assert.equal(statusLine({ name: "qa", about: { activity: "needs-input", lastActivity: "2026-11-18T00:16:00Z" } }, false, now), "Needs input · 14 min");
  assert.equal(statusLine({ name: "qa", state: "running", about: { activity: "needs-input" } }, false, now), "Needs input");
  assert.match(statusLine({ name: "qa", state: "running", about: { activity: "idle", lastActivity: "2026-11-18T00:10:00Z" } }, false, now), /^Idle since /);
  assert.equal(statusLine({ name: "qa", state: "running", about: { activity: null } }, false, now), "Running", "no recorded activity: the process state");
});

test("what OpenRig types into a terminal reads as an incoming line by its sender, never as the person", () => {
  const handoff = "From: workshop-lead@bakery\nTo: workshop-build@bakery\nSent: 11-18 00:01Z · gen 1a2b\n---\nQueue handoff: qitem-20261118000100-abcdef12 - check your queue. Summary: Put the checked Print repair into the existing local preview\n---\n\u21a9 Reply: rig send workshop-lead@bakery \"...\"";
  const note = "Urgent (marked by ops-agent@team-rig):\nFrom: ops-agent@team-rig\nTo: x@y\nSent: 11-18 00:02Z\n---\nInfo only: requirement for any future sign-up surface\nmore detail\n---\n\u21a9 Reply: rig send ops-agent@team-rig \"...\"";
  const two = deliveredBlocks(handoff + "\n\n" + note);
  assert.deepEqual(two.map((b) => [b.sender, b.handoff, b.summary]), [["workshop-lead", true, "Put the checked Print repair into the existing local preview"], ["ops-agent", false, "Info only: requirement for any future sign-up surface"]]);
  assert.match(two[0].original, /^From: workshop-lead@bakery\n/);
  // Batched deliveries (each footer runs into the next 'From:'), a recovered delivery's first line, an old '[seat via tmux]'.
  const env = (from, body, rs = from) => `From: ${from}\nTo: me@r\nSent: 11-20 01:00Z\n---\n${body}\n---\n\u21a9 Reply: rig send ${rs} "..."`;
  assert.deepEqual(deliveredBlocks(env("a@g", "one") + env("b@w", "two") + env("c@g", "three"))?.map((b) => [b.sender, b.summary]), [["a", "one"], ["b", "two"], ["c", "three"]]);
  assert.deepEqual(deliveredBlocks("Recovered queue notification: delivery may repeat after an earlier unconfirmed attempt.\n" + env("agent-a@ops", "lease ready"))?.map((b) => [b.sender, b.summary]), [["agent-a", "lease ready"]]);
  assert.deepEqual(deliveredBlocks("[builder2 via tmux] builder2 -> admin-c-agent, MENU UPDATE HANDOFF\nmore")?.map((b) => [b.sender, b.summary]), [["builder2", "builder2 -> admin-c-agent, MENU UPDATE HANDOFF"]]);
  assert.equal(deliveredBlocks("I wrote From: a@b in my notes, then\u21a9 Reply: later"), null, "a person's words with those fragments stay theirs");
  // A delivery, then the person's own words typed after it: the delivery folds and the words stay the person's, whole.
  const mixed = deliveredBlocks("Urgent (marked by designer@team-rig):\n" + env("designer@team-rig", "Please confirm.") + "\n\nYes, you can log in as me on these studios.\nThat's the point.");
  assert.deepEqual(mixed?.map((b) => b.person ? ["me", b.summary] : [b.sender, b.summary]), [["designer", "Please confirm."], ["me", "Yes, you can log in as me on these studios.\nThat's the point."]]);
  // A delivery, then an [OpenRig ...] notice in the same input (Core's whole parked text, as only that reads as its event line); and a
  // stray footer from two interleaved sends.
  const withNotice = deliveredBlocks(env("a@g", "one") + "\n\n[OpenRig watchdog scheduler \u00b7 policy: x]\nYou are parked (arbitrated: idle at prompt) while holding 2 open obligations: qitem-20261120010101-1111111111111111, qitem-20261120010101-2222222222222222. Resume the work or update each row.");
  assert.deepEqual(withNotice?.map((b) => [b.sender, b.summary]), [["a", "one"], ["OpenRig", "OpenRig reminded it about its open work."]]);
  // A batch that STARTS with an [OpenRig ...] notice keeps the deliveries after it (the handoff is not swallowed by the notice).
  const noticeFirst = deliveredBlocks("[OpenRig watchdog scheduler · policy: x]\nYou are parked (arbitrated: idle at prompt) while holding 2 open obligations: qitem-20261120010101-1111111111111111, qitem-20261120010101-2222222222222222. Resume the work or update each row.\n" + env("builder1@team-rig", "Queue handoff: qitem-20261120010101-0000000000000001 - check your queue. Summary: Merge it") + env("b@w", "two"));
  assert.deepEqual(noticeFirst?.map((b) => [b.sender, b.handoff, b.summary]), [["OpenRig", false, "OpenRig reminded it about its open work."], ["builder1", true, "Merge it"], ["b", false, "two"]]);
  assert.deepEqual(deliveredBlocks(env("a@g", "one") + "\n---\n\u21a9 Reply: rig send lead@growth \"...\"")?.map((b) => [b.sender, b.summary]), [["a", "one"]], "a stray footer drops");
  // The footer join is linear. 200 KB single lines of footers, and of footer+'From: ' runs, each far under the bound: a
  // backtracking regression on 200 KB takes seconds to minutes. 2000 ms leaves room for a loaded machine running the whole suite in parallel
  // (50 ms failed at 50-160 ms, and 250 ms at 319 ms under load ~55, each passing alone), and still catches it.
  for (const [what, line] of [["footers", "\u21a9 Reply ".repeat(25600)], ["footer+From runs", ("\u21a9 Reply x From: a@b ").repeat(10500)], ["Fs and brackets", ("\u21a9 Reply F[U ").repeat(16000)]]) {
    const t0 = performance.now(); deliveredBlocks(line); const ms = performance.now() - t0;
    assert.ok(ms < 2000, `${what}: ${Math.round(ms)} ms on ${line.length} chars`);
  }
  // A footer glued straight onto a watchdog notice; and an older envelope with no Sent line.
  assert.deepEqual(deliveredBlocks(env("pm-orch@p", "two") + "[OpenRig watchdog scheduler \u00b7 policy: x]\nYou are parked (arbitrated: idle at prompt) while holding 1 open obligation: qitem-20261120010101-1111111111111111. Resume the work or update each row.")?.map((b) => [b.sender, b.summary]), [["pm-orch", "two"], ["OpenRig", "OpenRig reminded it about its open work."]]);
  assert.deepEqual(deliveredBlocks("From: builder-6@app-build\nTo: lead@app-build\n---\nREFOCUS ANSWER\n---\n\u21a9 Reply: rig send builder-6@app-build \"...\"")?.map((b) => [b.sender, b.summary]), [["builder-6", "REFOCUS ANSWER"]]);
  // An operator notice from a non-seat shell, footer '\u21a9 Reply if needed: ...', folds from its sender.
  const notice = deliveredBlocks("From: ops-agent@external\nTo: workshop-review@ws\nSent: 11-19 19:27Z\n---\nOpenRig: your hosted-team-notes skill has just changed. What you read of it before is out of date.\n---\n\u21a9 Reply if needed: rig queue create --destination ops-agent@external --summary \"<one line>\" --body \"...\" --verify");
  assert.deepEqual(notice?.map((b) => [b.sender, b.handoff, b.summary]), [["ops-agent", false, "OpenRig: your hosted-team-notes skill has just changed. What you read of it before is out of date."]]);
  assert.equal(deliveredBlocks("From: a@b\nTo: c@d\nSent: now\n---\nhi\n---\n\u21a9 Replyish words"), null, "only a 'Reply' word, not any word starting with it");
  const kernel = deliveredBlocks("From: daemon@kernel\nTo: a@b\nSent: now\n---\nA quick check that your team can answer\n---\n\u21a9 Reply: rig send daemon@kernel \"...\"");
  assert.equal(kernel[0].sender, "OpenRig");
  assert.deepEqual(deliveredBlocks("[OpenRig watchdog scheduler · policy: x]\nDelivery may repeat after an unconfirmed attempt.\nYou are parked (arbitrated: idle at prompt) while holding 1 open obligation: qitem-20261120010101-1111111111111111. Resume the work or update each row.").map((b) => [b.sender, b.summary]), [["OpenRig", "OpenRig reminded it about its open work."]]);
  assert.equal(deliveredBlocks("Please fix the From: line in the header\n---\nthanks"), null, "the person's own words stay theirs");
  // A mix no longer stays one message as the person's: the delivery folds, and the
  // person's own words after it stay theirs, whole (the {person: true} part).
  assert.deepEqual(deliveredBlocks(handoff + "\nand also my own note")?.map((b) => b.person ? ["me", b.summary] : [b.sender, b.handoff, b.summary]),
    [["workshop-lead", true, "Put the checked Print repair into the existing local preview"], ["me", "and also my own note"]], "a mix: the delivery folds, the person's words stay theirs");
});

test("a network agent's exchanges read as its tile (your request, then its answer); its status is the recorded caveat or exchange state", () => {
  const reqs = [
    { id: "q2", direction: "sent", text: "Can you check the print run?", at: "2026-11-18T00:20:00Z", state: "done", answer: "Done, all 12 pages pass.", answeredAt: "2026-11-18T00:25:00Z" },
    { id: "q1", direction: "received", text: "Is the template ready?", at: "2026-11-18T00:10:00Z" },
  ];
  assert.deepEqual(exchangeMessages(reqs).map((m) => [m.from, m.text]), [["agent", "Is the template ready?"], ["me", "Can you check the print run?"], ["agent", "Done, all 12 pages pass."]]);
  const now = Date.parse("2026-11-18T00:30:00Z"), n = { name: "Northwind research", checkedInAt: "2026-11-18T00:28:00Z" };
  assert.equal(netStatus({ ...n, connection: "disconnected" }, reqs, now), "Disconnected", "the hub's caveat first");
  assert.equal(netStatus(n, [{ direction: "sent", state: "pending", at: "2026-11-18T00:29:00Z" }], now), "Waiting");
  assert.equal(netStatus(n, reqs, now), "Done · 5 min");
  assert.equal(netStatus(n, [], now), "Checked in · 2 min");
  assert.equal(netStatus({ name: "x" }, [], now), "Not known");
});

test("Needs me: an agent qualifies only as the recorded sender or asker of an item waiting on this person", () => {
  const items = [
    { layer: "current", from: { kind: "agent", address: "qa@team" }, asker: null },
    { layer: "current", from: { kind: "you", address: "p@external" }, asker: { kind: "agent", address: "lead@team" } },
    { layer: "fyi", from: { kind: "agent", address: "other@team" } },
    { layer: "current", from: { kind: "unknown", address: "ghost@x" } },
  ];
  assert.deepEqual([...needsSeats(items)].sort(), ["lead@team", "qa@team"]);
  // 'Needs me' became 'Needs me first', a sort: the ones that need me lead and nobody is hidden; the
  // chip counts only the ones that need me (it was a filter that hid the rest).
  assert.deepEqual(filterAgents([{ id: "x@team" }, { id: "qa@team" }], "needs", [], needsSeats(items)).map((a) => a.id), ["qa@team", "x@team"]);
  assert.equal(filterCount([{ id: "x@team" }, { id: "qa@team" }], "needs", [], needsSeats(items)), 1);
  assert.deepEqual(filterAgents([{ id: "x@team" }, { id: "y@team" }], "needs", [], new Set()).map((a) => a.id), ["x@team", "y@team"], "'Needs me first 0': the order is unchanged");
});

test("the Wall across machines: another machine's item names its tile; a prompt needs me; By rig puts 'Needs you or stuck' first", () => {
  const items = [{ layer: "current", machine: "laptop", from: { kind: "agent", address: "qa@team" } }, { layer: "current", from: { kind: "agent", address: "qa@team" } }];
  assert.deepEqual([...needsSeats(items)].sort(), ["m:laptop:qa@team", "qa@team"], "the same seat on two machines is two tiles");
  const tiles = [{ id: "a@team", rig: "team", state: "working" }, { id: "m:laptop:b@lab", rig: "lab", remote: { id: "laptop" }, about: { activity: "needs-input" } },
    { id: "m:laptop:c@team", rig: "team", remote: { id: "laptop" }, about: { activity: "working" } }, { id: "d@lab", rig: "lab" }];
  assert.ok(needsMe(tiles[1], new Set()), "waiting at a prompt needs me");
  const s = rigSections(tiles, new Set(), "a@team");
  assert.deepEqual(s.map((g) => g.title), ["Needs you or stuck · 1", "team · 2", "lab · 1"]);
  assert.deepEqual(s.map((g) => g.meta), ["always first", "2 machines · 2 working", "2 machines · 0 working"]);
  assert.deepEqual(filterAgents(tiles, "rig", [], new Set(), null, "a@team").map((a) => a.id), ["m:laptop:b@lab", "a@team", "m:laptop:c@team", "d@lab"]);
  const o = { machine: { id: "laptop", name: "laptop", page: "https://laptop.example.test/" }, agents: [], lastSeen: null };
  const t = remoteTile(o, { id: "m:laptop:c@team", seat: "c@team", name: "c", activity: "working", lastActivity: new Date().toISOString() });
  assert.equal(remoteWords(t), "Working · now · on laptop");
  assert.equal(remotePage(t), "https://laptop.example.test/agents/c%40team?tab=about");
  assert.equal(remotePage(remoteTile({ machine: { id: "x", name: "x" } }, { id: "m:x:c@team", seat: "c@team" })), "", "no page, no link");
  assert.equal(WWORDS.subtitle(4, 1, false), "4 agents", "a one-machine Studio keeps today's subtitle");
  assert.equal(WWORDS.subtitle(40, 5, true), "40 agents on all 5 machines and your network");
});

test("OpenRig's own footer and an unknown sender read 'From OpenRig'; the network-hub prefix is dropped", () => {
  const own = deliveredBlocks("From: daemon@kernel\nTo: a@b\nSent: now\n---\nFrom research-lead@northwind@host-1a2b3c4d via network hub: A quick check that your team can answer\n---\n\u21a9 Sent by OpenRig itself, not by a seat. Act on the row it names.");
  assert.deepEqual(own.map((b) => [b.sender, b.summary]), [["OpenRig", "A quick check that your team can answer"]]);
  const unknown = deliveredBlocks("From: <unknown sender>\nTo: a@b\nSent: now\n---\nNothing to do.\n---\n\u21a9 Reply: rig send <unknown sender> \"...\"");
  assert.deepEqual(unknown.map((b) => [b.sender, b.summary]), [["OpenRig", "Nothing to do."]]);
});

test("native startup context (box-chat's native.kind 'context') is never shown, on the wall or in Chat", async (t) => {
  const log = [], records = { "lead@team": { generationId: "g1", totalBytes: 5 } };
  const msgs = [{ from: "user", text: "<environment_context>…</environment_context>", native: { kind: "context" } }, { from: "user", text: "hi", native: { kind: "input" } }, { from: "agent", text: "hello" }];
  const get = await serve(t, { chat: chatOf(log, { "k-lead": () => [200, { messages: msgs }] }), records });
  const r = await get("?ids=lead%40team");
  assert.deepEqual(r.body.agents[0].chat.messages.map((m) => [m.from, m.text]), [["me", "hi"], ["agent", "hello"]]);
});

// Plumbing showed as the owner's own words. The shapes are real Claude Code records (a
// managed seat's JSONL): an OpenRig delivery is the person's input inside <pasted_content id="<hex>">; a background-task notice, a
// slash command and a compaction summary are 'user' records too; OpenRig pastes its identity context. Never silently
// hide the person's words: a whole harness block drops, a slash command is the person's, an opening alone folds with its original kept.
test("deliveries fold; whole harness blocks drop; the person's slash commands and words stay; openings fold with the original", async (t) => {
  const log = [], records = { "lead@team": { generationId: "g1", totalBytes: 5 } };
  const env = "From: owner@external\nTo: lead@team\nSent: 11-20 01:01Z · gen 208ca451\n---\nQueue handoff: qitem-20261120010125-0000000000000001 - check your queue. Summary: Merge.\n---\n↩ Reply: rig send owner@external \"...\"";
  const summary = "This session is being continued from a previous conversation that ran out of context. The summary below...";
  const msgs = [
    { from: "user", text: `\n\n<pasted_content id="c4b0">\n${env}\n</pasted_content id="c4b0">`, native: { kind: "input" } },
    { from: "user", text: "<task-notification>\n<task-id>bx1</task-id>\n<output-file>/home/tenant907/tmp/x.output</output-file>\n<status>completed</status>\n</task-notification>", native: { kind: "input" } },
    { from: "user", text: "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args>OpenRig managed compaction; wait for the restore request.</command-args>", native: { kind: "input" } },
    { from: "user", text: "<command-name>/deep-pr-review</command-name>\n<command-message>deep-pr-review</command-message>\n<command-args>42, focus on billing</command-args>", native: { kind: "input" } },
    { from: "user", text: "<task-notification>\n<task-id>bx2</task-id>\n</task-notification>\nAlso, stop the deploy now", native: { kind: "input" } },
    { from: "user", text: summary, native: { kind: "input" } },
    { from: "user", text: '<pasted_content id="9f">\nOpenRig-generated identity context (not a project task):\nlead@team\n</pasted_content id="9f">', native: { kind: "input" } },
    { from: "user", text: '<pasted_content id="a1">\nPlease read REPO.md\nand tell me what it says\n</pasted_content id="a1">', native: { kind: "input" } },
    { from: "user", text: "Why did the <task-notification> tag show up earlier?", native: { kind: "input" } },
    { from: "agent", text: "Done." }];
  const get = await serve(t, { chat: chatOf(log, { "k-lead": () => [200, { messages: msgs }] }), records });
  const shown = (await get("?ids=lead%40team")).body.agents[0].chat.messages;
  assert.deepEqual(shown.map((m) => [m.from, m.from === "other" ? m.sender : "", m.text]), [
    // A person (an @external address) with no name the host can read reads "Someone", never the bare id.
    ["other", "Someone", "Merge."], ["me", "", "/deep-pr-review 42, focus on billing"], ["me", "", "Also, stop the deploy now"],
    ["other", "Claude Code", "This session is being continued from a previous conversation that ran out of context. The summary below..."],
    ["other", "OpenRig", "OpenRig-generated identity context (not a project task):"],
    ["me", "", "Please read REPO.md\nand tell me what it says"], ["me", "", "Why did the <task-notification> tag show up earlier?"], ["agent", "", "Done."]]);
  assert.equal(shown[0].handoff, true); assert.equal(shown[3].original, summary, "a folded opening keeps its original (Show details)");
  assert.ok(!JSON.stringify(shown).includes("/home/tenant907"), "no harness paths reach the page");
  assert.ok(!JSON.stringify(shown).includes("pasted_content"), "no paste wrapper reaches the page");
});

test("unwrapPasted and plumbingOf, case by case", () => {
  assert.equal(unwrapPasted('<pasted_content id="1">\nhi\n</pasted_content>'), "hi", "a digit id, no closing id");
  assert.equal(unwrapPasted('\n<pasted_content id="c4b0">\nhi\nthere\n</pasted_content id="c4b0">\n'), "hi\nthere", "a hex id, closing id");
  assert.equal(unwrapPasted('<pasted_content id="c4b0">\r\nhi\r\n</pasted_content id="c4b0">'), "hi", "CRLF");
  // Every whole-line paste tag is Claude Code's own markup: split pastes, orphan tags, two pastes in one input.
  assert.equal(unwrapPasted('<pasted_content id="a">\nhi\n</pasted_content id="b">'), "hi", "mismatched ids: both tags are markup");
  assert.equal(unwrapPasted('<pasted_content id="a">\n<pasted_content id="b">\nhi\n</pasted_content id="b">\n</pasted_content id="a">'), "hi", "nested");
  assert.equal(unwrapPasted('<pasted_content id="a">\nhi\n</pasted_content id="a">\nand my question'), "hi\nand my question", "a paste, then the person's words");
  assert.equal(unwrapPasted('\n\n<pasted_content id="7bae">\n[x via tmux] money effe\n</pasted_content id="7bae">\n\nct (SRE to confirm)'), "[x via tmux] money effe\n\nct (SRE to confirm)", "a split paste");
  assert.equal(unwrapPasted('From: a@b\nTo: c@d\nSent: now\n---\nhi\n---\n\u21a9 Reply: rig send a@b "..."\n</pasted_content id="0683">\n'), 'From: a@b\nTo: c@d\nSent: now\n---\nhi\n---\n\u21a9 Reply: rig send a@b "..."', "an orphan closing tag");
  assert.equal(unwrapPasted("my own words <pasted_content id=\"x\"> mid-text"), "my own words <pasted_content id=\"x\"> mid-text");
  // Whole harness blocks drop; the words around one stay.
  for (const t of ["<task-notification>\n<task-id>1</task-id>\n</task-notification>", "<local-command-stdout>ok</local-command-stdout>",
    "<local-command-caveat>x</local-command-caveat>\n<local-command-stdout>y</local-command-stdout>", "\r\n<task-notification>\r\nx\r\n</task-notification>\r\n"]) assert.deepEqual(plumbingOf(t), { drop: true }, t);
  assert.deepEqual(plumbingOf("<task-notification>x</task-notification>\nAlso, stop the deploy now"), { person: "Also, stop the deploy now" });
  assert.deepEqual(plumbingOf("Before: <local-command-stdout>ok</local-command-stdout> after"), { person: "Before:  after" });
  // Slash commands are the person's ('/name args'); only OpenRig's own (args 'OpenRig ...') drop.
  assert.deepEqual(plumbingOf("<command-name>/deep-pr-review</command-name>\n<command-message>deep-pr-review</command-message>\n<command-args>42, focus on billing</command-args>"), { person: "/deep-pr-review 42, focus on billing" });
  assert.deepEqual(plumbingOf("<command-message>clear</command-message>\n<command-name>/clear</command-name>"), { person: "/clear" }, "message first");
  assert.deepEqual(plumbingOf("<command-message>review</command-message>"), { person: "/review" }, "only a message");
  assert.deepEqual(plumbingOf("<command-name>/compact</command-name><command-args>OpenRig managed compaction; wait</command-args>"), { drop: true });
  // Openings fold (never dropped), whatever follows them: a person's paste that starts with one still shows, one click away.
  for (const [t, sender] of [["This session is being continued from a previous conversation that ran out of context. x\n\nAnd my question?", "Claude Code"],
    ["Base directory for this skill: /home/x/.claude/skills/refocusing\n\n# Refocusing", "Claude Code"],
    ["Your claude.ai usage limit has reset. Continue the task you were working on when the limit was hit.", "Claude Code"],
    ["OpenRig-generated identity context (not a project task):\nx", "OpenRig"], ["OpenRig post-compaction turn boundary. Please acknowledge", "OpenRig"],
    ["Please respond to this normal user message now by restoring this Claude session after compaction. x", "OpenRig"],
    ["Now audit your compaction restore before doing any other work.", "OpenRig"], ["Now audit your compaction restore: read", "OpenRig"],
    ["OpenRig automatic compaction preparation is now required. Current context", "OpenRig"],
    ["OpenRig manual compaction was requested for this seat. This request", "OpenRig"],
    // OpenRig's skill list and its bare skill-change notice.
    ["OpenRig: this seat's skills. This list replaces any earlier OpenRig skill list in this conversation.\n- refocusing. Read before you use it: /home/workspace/.openrig/state/seats/x/SKILL.md", "OpenRig"],
    ["OpenRig: your hosted-team-notes skill has just changed. What you read of it before is out of date: read /home/workspace/x", "OpenRig"]]) assert.equal(plumbingOf(t)?.notice?.sender, sender, t);
  // OpenRig's held-messages notice; Claude Code's interrupt markers; drops for OpenRig's plain /compact and a bare artifact tag.
  for (const t of ["12 held messages were kept for this seat and not delivered: read them with rig seat held-messages hermes-expert@lab.",
    "1 held message was kept for this seat and not delivered: read it with rig seat held-messages pi-expert@lab."]) assert.equal(plumbingOf(t)?.notice?.sender, "OpenRig", t);
  for (const t of ["[Request interrupted by user]", "[Request interrupted by user for tool use]"]) assert.deepEqual(plumbingOf(t), { notice: { sender: "Claude Code", summary: t } });
  assert.equal(plumbingOf("[Request interrupted by user] and then I said stop"), null, "an interrupt marker only as the whole message");
  for (const t of ["/compact OpenRig managed compaction; wait for the restore request. Restore from this attempt's map: /x/RESTORE-MAP.md", "<artifact-content-authored-by-others/>"]) assert.deepEqual(plumbingOf(t), { drop: true }, t);
  assert.equal(plumbingOf("/compact keep my notes"), null, "a person's own plain /compact stays theirs");
  // A '!' command is the person's, its output drops; a scheduled task's prompt folds by its name.
  assert.deepEqual(plumbingOf("<bash-input>ls -la ~/x</bash-input>"), { person: "! ls -la ~/x" });
  // A Studio request's header goes and the person's words stay; OpenRig's watchdog line folds.
  assert.deepEqual(plumbingOf("Request qitem-20261119120000-0123456789abcdef (new)\nMessage abcdef0123456789\n\nPlease write a slugify function.\nWith tests."), { person: "Please write a slugify function.\nWith tests." });
  assert.deepEqual(plumbingOf("Request qitem-20261119120000-0123456789abcdef (follow-up)\nMessage abcdef0123456789\nWorkspace: harbor\n\nAnd handle accents."), { person: "And handle accents." });
  assert.equal(plumbingOf("Request qitem-20261119120000-0123456789abcdef (new)"), null, "a header with no words is not a request");
  for (const t of ["You are parked (arbitrated: idle at prompt) while holding 4 open obligations: qitem-20260811043732-0000abcd"]) assert.equal(plumbingOf(t)?.notice?.sender, "OpenRig", t);
  assert.deepEqual(plumbingOf("<bash-stdout>total 0</bash-stdout><bash-stderr></bash-stderr>"), { drop: true });
  assert.deepEqual(plumbingOf('<scheduled-task name="check-openrig-requests" file="/home/x/.claude/scheduled/check.md">\nCheck the queue.\n</scheduled-task>'), { notice: { sender: "Claude Code", summary: "Scheduled task: check-openrig-requests" } });
  assert.deepEqual(plumbingOf("<artifact-content-authored-by-others/>\nThe summarized conversation included Artifact content written by people other than you.\nThis session is being continued from a previous conversation that ran out of context."),
    { notice: { sender: "Claude Code", summary: "The summarized conversation included Artifact content written by people other than you." } }, "a compaction summary behind the marker folds, and the marker isn't its summary");
  assert.equal(plumbingOf("OpenRig: this seat's skills. This list replaces any earlier OpenRig skill list in this conversation.\n- x: /home/w/SKILL.md").notice.summary,
    "OpenRig: this seat's skills. This list replaces any earlier OpenRig skill list in this conversation.", "the path stays in Show details");
  // A skill's fold names the skill, never its local path.
  assert.deepEqual(plumbingOf("Base directory for this skill: /home/tenant907/.claude/skills/refocusing\n\n# Refocusing"), { notice: { sender: "Claude Code", summary: "Loaded the refocusing skill" } });
  assert.deepEqual(plumbingOf("Base directory for this skill: /home/x/skills/web-design/\n"), { notice: { sender: "Claude Code", summary: "Loaded the web-design skill" } });
  // A folder path with a space still names the skill by its last segment.
  assert.deepEqual(plumbingOf("Base directory for this skill: /Users/x/Library/Application Support/skills/brand studio\n\n# Brand"), { notice: { sender: "Claude Code", summary: "Loaded the brand studio skill" } });
  assert.equal(plumbingOf(unwrapPasted('\n\n<pasted_content id="9d7b">\nOpenRig manual compaction was requested for this seat. x\n</pasted_content id="9d7b">'))?.notice?.sender, "OpenRig", "as recorded: pasted");
  for (const t of ["hi", "Please fix the From: line", "about <task-notification> tags", "This session is great", "", "Now audit your compaction restorer",
    "OpenRig automatic compaction is confusing me", "What's the base directory for this skill?", "My usage limit has reset, keep going",
    "Run /compact later", "<command-name> is a tag I saw", "OpenRig: why does this seat have so many skills?", "OpenRig: your skill list is long"]) assert.equal(plumbingOf(t), null, t);
  // Many blocks plus a word stays fast (the anchored repeated group took ~26 s at 30 blocks).
  for (const [block, want] of [["<task-notification>x</task-notification>\n", { person: "x" }], ["<command-name>/a</command-name>\n", null]]) {
    const t0 = performance.now(), got = plumbingOf(block.repeat(40) + "x");
    assert.ok(performance.now() - t0 < 100, `40 blocks + text: ${Math.round(performance.now() - t0)} ms`); assert.deepEqual(got, want);
  }
  assert.deepEqual(plumbingOf("<task-notification>x</task-notification>\n".repeat(40)), { drop: true }, "40 whole blocks still drop");
  assert.deepEqual(plumbingOf("<command-name>/a</command-name>\n".repeat(40)), { person: "/a" }, "40 command blocks: the first name");
});

test("the page names its stylesheet and entry script by content hash, and assets revalidate with an ETag", async (t) => {
  const cfg = { ...CFG };
  const h = await createHost(cfg, { boxChat: chatOf([]), fetchImpl: async () => new Response("[]") });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const base = `http://127.0.0.1:${cfg.port}`;
  for (const p of ["/", "/agents/wall"]) {
    const html = await (await fetch(base + p)).text();
    assert.match(html, /href="\/shell\/studio\.css\?v=[0-9a-f]{12}"/, p); assert.match(html, /src="\/shell\/app\.mjs\?v=[0-9a-f]{12}"/, p);
  }
  const a = await fetch(base + "/shell/studio.css?v=abc"); await a.text();
  assert.equal(a.status, 200); assert.equal(a.headers.get("cache-control"), "no-cache");
  const tag = a.headers.get("etag"); assert.match(tag, /^W\/"[0-9a-z]+-[0-9a-z]+"$/);
  const b = await fetch(base + "/shell/studio.css", { headers: { "if-none-match": tag } });
  assert.equal(b.status, 304, "an unchanged asset revalidates to 304");
});

test("a self-updating view (the wall) is never redrawn under it by a background change", async () => {
  const fs = await import("node:fs");
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /if \(S\.touched \|\| S\.live \|\| busyTyping\(/, "the soft-redraw guard honours a live view");
  assert.match(app, /S\.touched = false; S\.live = false;/, "every navigation starts not-live");
  assert.match(app, /live: \(\) => \{ if \(!beside\) S\.live = true; \}/, "the page's own view still sets it (only a view beside the page doesn't)");
  // The wall's live tiles are the Agents page's Cards, which declare themselves live the same way.
  assert.match(fs.readFileSync(new URL("../web/places/agents/views.mjs", import.meta.url), "utf8"), /ctx\.live\?\.\(\);/, "the Agents page declares itself live");
});

test("the sidebar and the wall share one network-list read: a flight is joined, a fresh answer reused, a failure never kept", async () => {
  const { networkList } = await import("../web/places/agents/index.mjs");
  let calls = 0, answer = { ok: false, why: "down" }, t = 1_000_000;
  const ctx = { api: async (p, o) => { assert.equal(p, "/api/studio/network"); assert.equal(o.fresh, true); calls++; await new Promise((r) => setTimeout(r, 5)); return answer; } };
  const now = () => t;
  assert.equal((await networkList(ctx, { now })).ok, false); assert.equal(calls, 1);
  answer = { agents: [{ id: "n1" }] };
  const [a, b] = await Promise.all([networkList(ctx, { now }), networkList(ctx, { now })]);
  assert.equal(calls, 2, "a failure isn't kept, and two readers join one flight"); assert.equal(a, b);
  t += 10_000; await networkList(ctx, { now }); assert.equal(calls, 2, "under 15 s: reused");
  t += 10_000; await networkList(ctx, { now }); assert.equal(calls, 3, "older: read again");
});

test("the reply hint is only recorded facts: a kept draft, a network agent's last check-in, otherwise the keys", () => {
  const now = Date.parse("2026-11-18T01:00:00Z");
  assert.equal(replyHint({ name: "qa" }, "half a thought", now), "Your text is kept here.");
  assert.equal(replyHint({ name: "r", net: { checkedInAt: "2026-11-18T00:46:00Z" } }, "", now), "It last checked in 14 min ago.");
  assert.equal(replyHint({ name: "qa", app: "codex" }, "", now), "Enter for a new line · ⌘↵ sends", "never a pickup claim from the kind");
});

test("Follow the work: the team is Core's recorded membership for the view; an unreadable one says so; the filter shows only that team", async (t) => {
  const cfg = { ...CFG };
  let asked = null;
  const fetchImpl = async (input, init) => {
    const u = new URL(input);
    if (u.pathname === "/api/terminal/preview") {
      asked = [u.searchParams.get("view"), init?.headers?.authorization];
      if (u.searchParams.get("view") === "slice:broken") return new Response(JSON.stringify({ error: "scope_unsupported: no resolver" }), { status: 409 });
      return new Response(JSON.stringify({ task: { kind: "slice", id: "s1", name: "First zine templates", complete: true, issues: [], members: [{ seat: "lead@team", availability: "available", obligations: [{ qitemId: "qitem-1", state: "in-progress" }] }, { seat: "qa@team", availability: "stopped", obligations: [] }] } }));
    }
    return new Response("[]");
  };
  const h = await createHost(cfg, { boxChat: chatOf([]), fetchImpl });
  const s = http.createServer(h); await new Promise((r) => s.listen(0, "127.0.0.1", r)); t.after(() => s.close()); cfg.port = s.address().port;
  const get = async (q) => (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/follow${q}`)).json();
  const ok = await get("?view=slice%3As1");
  assert.deepEqual(asked, ["slice:s1", "Bearer tb"]);
  assert.equal(ok.name, "First zine templates"); assert.deepEqual(ok.members.map((m) => [m.seat, m.availability]), [["lead@team", "available"], ["qa@team", "stopped"]]);
  assert.deepEqual(ok.members[0].obligations, [{ id: "qitem-1", state: "in-progress" }]);
  const bad = await get("?view=slice%3Abroken"); assert.equal(bad.ok, false); assert.match(bad.why, /scope_unsupported/);
  assert.equal((await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents/follow?view=everything`)).status, 400);
  const ag = [{ id: "lead@team" }, { id: "x@team" }];
  assert.deepEqual(filterAgents(ag, "follow", [], new Set(), new Set(["lead@team"])).map((a) => a.id), ["lead@team"]);
  assert.deepEqual(filterAgents(ag, "follow", [], new Set(), null), [], "no team read yet: nothing is guessed");
});

test("latest: long structured generation IDs have bounded opaque cursors that retain byte and identity changes", async (t) => {
  const log = [], generationId = JSON.stringify(["invented", "/invented/".repeat(40) + "record,part.jsonl", 1793, "one"]);
  const records = { "lead@team": { generationId, totalBytes: 100 } };
  const get = await serve(t, { chat: chatOf(log), records });
  const first = (await get("?ids=lead%40team")).body.agents[0].chat;
  assert.match(first.cursor, /^[a-f0-9]{64}$/);
  log.length = 0;
  const same = (await get("?ids=lead%40team&c=" + encodeURIComponent(first.cursor))).body.agents[0].chat;
  assert.equal(same.changed, false); assert.equal(same.messages, null);
  assert.deepEqual(log.filter((v) => v !== "roster"), []);
  records["lead@team"].totalBytes++;
  const grown = (await get("?ids=lead%40team&c=" + first.cursor)).body.agents[0].chat;
  assert.equal(grown.changed, true); assert.notEqual(grown.cursor, first.cursor);
  records["lead@team"].generationId = generationId.slice(0, -2) + "two\"]";
  const replaced = (await get("?ids=lead%40team&c=" + grown.cursor)).body.agents[0].chat;
  assert.equal(replaced.changed, true); assert.notEqual(replaced.cursor, grown.cursor);
});

test("tiles draw light Markdown (no raw ** or #) and drop pasted-content wrappers; nothing from the message is live HTML", () => {
  assert.equal(tileText("## Plan\nThe **print** check uses `npm test`."), "<b>Plan</b>\nThe <b>print</b> check uses <code>npm test</code>.");
  assert.equal(tileText("<pasted_content id=\"1\">\nFrom: a@b\n</pasted_content>"), "From: a@b", "the wrapper goes; its text stays");
  // A line STARTING with a closed inline triple-backtick span is text, not a fence; a real fence with a language still is.
  assert.ok(!tileText("```x``` and words\nnext line").includes("<pre"));
  assert.ok(tileText("```js\nlet a = 1;\n```").includes("<pre class=\"wcode\">let a = 1;</pre>"));
  assert.match(tileText("Run:\n```sh\nnpm test\n```\ndone"), /<pre class="wcode">npm test<\/pre>/);
  assert.equal(tileText("<img src=x onerror=alert(1)> **ok**"), "&lt;img src=x onerror=alert(1)&gt; <b>ok</b>", "escaped before any formatting");
  assert.equal(tileText("- one\n- two"), '<span class="wli">• one</span>\n<span class="wli">• two</span>', "lists are drawn");
});


test("tile snippets remove a long pasted wrapper before clipping and keep inline-code punctuation literal", () => {
  const long = '<pasted_content id="1">\n' + 'x'.repeat(1300) + '\n</pasted_content>';
  assert.equal(tileText(long), 'x'.repeat(1200));
  assert.equal(tileText('`**literal**`'), '<code>**literal**</code>');
});

test("tile lists, clipped bold, links and inline triple backticks", () => {
  assert.equal(tileText("- one\n- **two**"), '<span class="wli">• one</span>\n<span class="wli">• <b>two</b></span>', "lists are drawn");
  assert.equal(tileText("1. first"), "1. first", "numbered items keep their numbers");
  assert.equal(tileText("cut **mid bold"), "cut mid bold", "an unclosed ** from the clip is dropped");
  assert.equal(tileText("See [the plan](https://x.example/p) now"), "See the plan now", "a link reads as its text");
  assert.equal(tileText("type ``` to start a block, then more"), "type ``` to start a block, then more", "an inline triple backtick is text");
  assert.equal(tileText("```js\nconst s = \"```\";\n```"), '<pre class="wcode">const s = "```";</pre>', "a fence closes only on its own line");
  assert.equal(tileText("`**literal**`"), "<code>**literal**</code>", "** inside code stays literal");
});

test("tile links keep a code-formatted label while Markdown inside inline code stays literal", () => {
  assert.equal(tileText("See [`the plan`](https://x.example/p) now"), "See <code>the plan</code> now");
  assert.equal(tileText("`[the plan](https://x.example/p)`"), "<code>[the plan](https://x.example/p)</code>");
});

test("a valid read slower than the 1.5 s batch (1.8 s) isn't thrown away; the next batch answers from it", async (t) => {
  const log = [], records = { "lead@team": { generationId: "g1", totalBytes: 10 } };
  const slowChat = chatOf(log, { "k-lead": () => new Promise((r) => setTimeout(() => r([200, { messages: [{ from: "agent", text: "late but valid" }] }]), 1800)) });
  const get = await serve(t, { chat: slowChat, records });
  const first = await get("?ids=lead%40team");
  assert.equal(first.body.agents[0].chat.unavailable, "unreadable", "the batch keeps its budget");
  await new Promise((r) => setTimeout(r, 600));
  const reads = log.filter((v) => v === "k-lead").length;
  const second = await get("?ids=lead%40team");
  assert.equal(second.body.agents[0].chat.changed, true);
  assert.deepEqual(second.body.agents[0].chat.messages.map((m) => m.text), ["late but valid"], "answered from the kept read");
  assert.equal(log.filter((v) => v === "k-lead").length, reads, "without starting another read");
});

test("desk all-rigs: equal short names in different rigs read 'name · rig'; rows group by rig, the lead's rig first; one rig, no headings", async () => {
  const { distinctNames, rigGroups } = await import("../web/places/agents/index.mjs");
  const ag = [{ id: "lead@ops", name: "lead", rig: "ops" }, { id: "lead@lab", name: "lead", rig: "lab" }, { id: "qa@lab", name: "qa", rig: "lab" }];
  assert.deepEqual(distinctNames(ag).map((a) => a.name), ["lead · ops", "lead · lab", "qa"]);
  assert.deepEqual(distinctNames(ag).map((a) => a.id), ["lead@ops", "lead@lab", "qa@lab"], "identity is the seat, unchanged");
  assert.deepEqual(rigGroups(ag, "lead@ops").map((g) => [g.rig, g.list.length]), [["ops", 1], ["lab", 2]]);
  assert.deepEqual(rigGroups([{ id: "a@x", rig: "x" }], "a@x").length, 1);
});

 test("an unreadable rig does not present its retained activity as current",()=>{
  assert.equal(statusLine({state:"unknown",why:"This rig could not be read",about:{activity:"working"}},true),"Unknown");
 });


test("stale rig status is dated, including the same status used in the drawer",()=>{
 const now=Date.parse('2026-11-19T00:10:00Z');
 assert.equal(statusLine({state:'running',readAt:'2026-11-19T00:06:00Z'},false,now),'Running · as of 4 min ago');
 assert.equal(statusLine({state:'running'},false,now),'Running');
});

test("a stale rig's 'as of' shows only from about a minute old (no 'as of just now' flicker)", () => {
  const now = Date.parse("2026-11-19T02:00:00Z"), a = { name: "x", state: "running", about: { activity: "idle" } };
  assert.doesNotMatch(statusLine({ ...a, readAt: "2026-11-19T01:59:40Z" }, false, now), /as of/);
  assert.match(statusLine({ ...a, readAt: "2026-11-19T01:56:00Z" }, false, now), /as of 4 min ago/);
});

// With a large roster, the page must keep reading the VISIBLE tiles, never fill batches with off-screen agents.
test("readBatch: with 224 agents and 10 visible, every batch is visible tiles (plus the open one); all 10 rotate in; none off-screen", async () => {
  const { readBatch } = await import("../web/places/agents/wall.mjs");
  const list = Array.from({ length: 224 }, (_, i) => ({ id: "a" + i + "@r" + (i % 24) })), visible = new Set(list.slice(0, 10).map((a) => a.id));
  const last = new Map(), seen = new Set();
  for (let i = 0; i < 6; i++) {
    const batch = readBatch(list, 4, new Set(["a3@r3"]), visible, last);
    assert.ok(batch.every((a) => visible.has(a.id)), "only visible tiles"); assert.equal(batch[0].id, "a3@r3", "the open tile first");
    for (const a of batch) seen.add(a.id);
  }
  assert.equal(seen.size, 10, "every visible tile is read within a few batches");
  assert.equal(readBatch(list, 24, new Set(), new Set(), new Map()).length, 24, "before the first layout: the first tiles in wall order");
});

test("a plain-shell rig send folds as a delivery from OpenRig, with either of its footers, batched or stray", () => {
  const env = (footer) => `From: <unknown sender>\nTo: me@r\nSent: 12-26 18:00Z\n---\nplease look at the build\n---\n${footer}`;
  const routed = "\u21a9 Sent from a plain shell, so there's no sender to reply to. Its default return route is ada@external, this machine's default person. To ask them, which grants no approval: rig queue create --destination ada@external --human-intent decision --summary \"<one line>\" --body \"...\" --verify (it shows in their Needs you, and their answer comes back to you).";
  const none = "\u21a9 Sent from a plain shell, so there's no sender to reply to. No return route is attached: no person is registered. rig gateway human list --json lists who's registered; rig gateway human add registers a person, and rig gateway default <id> chooses the default.";
  for (const footer of [routed, none]) {
    assert.deepEqual(deliveredBlocks(env(footer))?.map((b) => [b.sender, b.summary]), [["OpenRig", "please look at the build"]], footer.slice(0, 80));
    assert.deepEqual(deliveredBlocks(env(footer) + env(footer))?.map((b) => [b.sender, b.summary]), [["OpenRig", "please look at the build"], ["OpenRig", "please look at the build"]], "batched");
    assert.deepEqual(deliveredBlocks(env(footer) + "\n---\n" + footer)?.map((b) => [b.sender, b.summary]), [["OpenRig", "please look at the build"]], "a stray footer drops");
  }
  // Only Core's whole fixed opening is a footer: a person's own line that merely starts with the same words stays theirs.
  const mixed = "From: helper@demo\nTo: me@demo\n---\nplease look at the build\n---\n\u21a9 Reply: rig send helper@demo \"...\"\n\u21a9 Sent from a plain shell command; please keep its output.";
  assert.deepEqual(deliveredBlocks(mixed)?.map((b) => b.person ? ["me", b.summary] : [b.sender, b.summary]),
    [["helper", "please look at the build"], ["me", "\u21a9 Sent from a plain shell command; please keep its output."]]);
});

test("Core's wake notices read 'From OpenRig' though sent with the resolving seat as From: (Northwind); a seat's own words keep its name", () => {
  const env = (body) => `From: workshop-build@ws\nTo: workshop-lead@ws\nSent: 11-20 12:49Z\n---\n${body}\n---\n↩ Reply: rig send workshop-build@ws "..."`;
  for (const body of ["Blocker qitem-20261120124500-abcdef12 resolved; parked qitem qitem-20261120124000-12345678 is pending. Resume the recorded continuation and update the row.",
    "Wake timer fired for parked qitem qitem-20261120124000-12345678. Resume the recorded continuation and update the row."]) {
    const [b] = deliveredBlocks(env(body));
    assert.equal(b.sender, "OpenRig", body.slice(0, 40)); assert.equal(b.handoff, false);
  }
  assert.equal(deliveredBlocks(env("The blocker is resolved; I'll pick the parked work up after lunch."))[0].sender, "workshop-build", "the seat's own words stay its own");
  assert.equal(deliveredBlocks(env("Blocker qitem-20261120124500-abcdef12 resolved; parked qitem qitem-20261120124000-12345678 is pending. Resume the recorded continuation and update the row.\nAlso: I changed the print size."))[0].sender,
    "workshop-build", "the seat's own words after a notice keep its name");
});

test("a paired seat's record: this Studio's own Talk send reads as the person's words, and every Core footer closes an envelope", async () => {
  const { ANSWER_HERE } = await import("../server/places/machinetalk.mjs");
  // The exact record a seat holds after a Talk send from another Studio: From human@host@<host>, Studio's
  // ANSWER_HERE line in the body, and Core's '<address> names no person' footer.
  const sent = "From: human@host@host-0000aaaa\nTo: dev-build@shop\nSent: 12-09 07:03Z\n---\nQuick check from another Studio: please reply with one short sentence naming a fruit. No tools needed.\n\n" + ANSWER_HERE +
    "\n---\n↩ human@host@host-0000aaaa names no person: a reply there asks no one. It waits on Steering and in the Feed, and OpenRig reports it as undeliverable. To ask the person back, use their registered address (rig gateway human list lists who's registered).";
  assert.deepEqual(deliveredBlocks(sent), [{ person: true, summary: "Quick check from another Studio: please reply with one short sentence naming a fruit. No tools needed." }]);
  // A multi-line send keeps its lines; only Studio's own line goes.
  assert.deepEqual(deliveredBlocks(sent.replace("No tools needed.", "No tools needed.\nSecond line."))?.[0]?.summary, "Quick check from another Studio: please reply with one short sentence naming a fruit. No tools needed.\nSecond line.");
  // A person sending as <id>@external reads the same; an agent quoting Studio's line stays a delivery from that agent.
  assert.equal(deliveredBlocks(sent.replaceAll("human@host@host-0000aaaa", "cus-abc@external@host-0000aaaa"))?.[0]?.person, true);
  // This Studio's own configured customer (its Talk's sender on the local route) is a person though seat-shaped.
  const local = sent.replaceAll("human@host@host-0000aaaa", "maya@team@host-0000aaaa");
  assert.equal(deliveredBlocks(local, { person: "maya@team" })?.[0]?.person, true);
  assert.equal(deliveredBlocks(local)?.[0]?.person, undefined, "without it configured, a seat-shaped From stays a delivery");
  const quoted = deliveredBlocks(sent.replaceAll("human@host@host-0000aaaa", "lead@r"));
  assert.equal(quoted?.[0]?.person, undefined, "never the person's words"); assert.equal(quoted?.[0]?.sender, "lead");
  // Core's other one-line footers fold a seat's delivery by its sender, as 'Reply:' always did.
  for (const footer of ["↩ No reply route: x@external isn't a registered person (rig gateway human list lists who's registered).",
    "↩ Answer here, in this conversation: the machine this came from (host-1) shows it to lead@r.", "↩ No reply by rig send: lead@r has no session."]) {
    assert.deepEqual(deliveredBlocks(`From: lead@r\nTo: me@r\nSent: 12-09 07:00Z\n---\nplease look at the build\n---\n${footer}`)?.map((b) => [b.sender, b.summary]), [["lead", "please look at the build"]], footer);
  }
});
