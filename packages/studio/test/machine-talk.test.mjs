// Live Talk with a seat on a paired machine (server/places/machinetalk.mjs + host.mjs studioTalk): home's
// Core's own call, the reply read after THIS send's own echo (Core's Sent line is to the minute and names no
// sender). Sent once per click and never retried; Core's 'unconfirmed' and any lost answer are "unknown"; an older home Core, or a probe that
// proves nothing, is refused BEFORE any send (it would deliver to a local seat of the same name); a Studio that doesn't make changes doesn't
// send; only a machine home lists and a seat it lists now; the sender is the verified person, as Core's header.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { ANSWER_HERE, sentText, createMachineTalk, talkOutcome, replyAfter, replyOf, claudeReply, echoKey } from "../server/places/machinetalk.mjs";
import { protectedSeats } from "../server/places/lib/protected-seats.mjs";

const fakeMachines = ({ list = [{ id: "box2", name: "Build box" }], agents = { box2: [{ seat: "lead@team" }] }, stale = false, why = "" } = {}) => ({
  machines: async () => ({ machines: list }),
  agents: async (_get, id) => (agents[id] ? { status: 200, body: { machine: { id }, agents: why ? [] : agents[id], ...(stale ? { readAt: "2026-12-04T17:00:00Z" } : {}), ...(why ? { why } : {}) } } : { status: 404, body: {} }),
});
const SHORT = "Sent: 12-04 17:20Z";
const ASK = "Is the build green?";
const echo = (from, text, sent = SHORT) => [`❯ From: ${from}`, "  To: lead@team", `  ${sent}`, "  ---", ...text.split("\n").map((l) => `  ${l}`), "  ---",
  `  ↩ Reply if needed: rig queue create --destination ${from.split("@").slice(0, 2).join("@")} --summary`, "  \"<one line>\" --body \"...\" --verify", ""];
const MAYA = "maya@external@host-0000a1a1";
// What a Claude Code seat's transcript holds after a message (Core's envelope, wrapPaneEnvelope; Claude Code's terminal on Linux, with the
// chrome seen in the reply view: a tool call, a collapsed tool group, its status line, the idle prompt's suggestion, the
// accept-edits footer and the feedback survey).
const CLAUDE = ["older chatter", ...echo(MAYA, ASK),
  "● Bash(rig ps --json)", "  ⎿  3 seats", "",
  "● \x1b[1mYes:\x1b[0m the build is green.", "  All 12 checks passed.", "", "  Ran 2 shell commands", "",
  "● How is Claude doing this session? (optional)", "  1: Bad    2: Fine   3: Good   0: Dismiss", "",
  "✻ Baked for 14s · done 5:21 PM", "────────────", "❯ Add host-0000a1a1 to hosts.yaml and resend", "────────────",
  "  ⏵⏵ accept edits on (shift+tab to cycle)", ""].join("\n");
const M = { sentLine: SHORT, actor: "maya@external", match: echoKey(ASK) };
const SEND = { ok: true, outcome: "delivered", sentLine: SHORT, stamp: "2026-12-04T17:20:00.000Z" };

function world({ get, post, machines, writes = true, protect = null } = {}) {
  const gets = [], posts = [];
  const h = createMachineTalk({ machines: machines ?? fakeMachines(), protect });
  const call = async (path, { method = "POST", body = { text: ASK }, viewer = { actorEntityId: "maya" }, url = path } = {}) => {
    const out = {};
    const done = await h({ method, url }, {}, { path, viewer, readBody: async () => JSON.stringify(body), cfg: { writes },
      daemon: { get: async (p) => { gets.push(p); return (get ?? (async () => ({ status: 200, body: { content: "" } })))(p); },
        post: async (p, b, t) => { posts.push([p, b, t]); return (post ?? (async () => ({ status: 200, body: SEND })))(p, b); } },
      json: (code, obj) => { out.code = code; out.body = obj; } });
    return { done, ...out };
  };
  return { call, gets, posts };
}

test("a send: home's Core's own call with host, to the seat that machine lists, as the verified person; its Sent line and echo key come back", async () => {
  const w = world();
  const r = await w.call("/box2/lead%40team/talk");
  assert.deepEqual(r.body, { ok: true, outcome: "delivered", sentLine: SHORT, match: echoKey(sentText(ASK)), before: 0, stamp: "2026-12-04T17:20:00.000Z" });
  // The person's words, then the line that has the agent answer in its conversation (where this place reads the reply).
  assert.deepEqual(w.posts.map(([p, b]) => [p, b]), [["/api/transport/send", { host: "box2", session: "lead@team", text: `${ASK}\n\n${ANSWER_HERE}`, author: "maya@external", readsBack: true }]]);
  assert.equal(w.posts[0][2], 75_000, "Core's own send deadline, plus slack");
  assert.equal(echoKey("Is the\n  build green?"), echoKey(ASK), "the key survives the terminal wrapping the text");
  // The same message already in the tail this minute: the reply is after the NEXT echo of it.
  // (The echo there carries Talk's added line, so an earlier echo of the same message is one with that line too.)
  const hinted = CLAUDE.replace(ASK, `${ASK}\n  ${ANSWER_HERE}`);
  const again = world({ get: async () => ({ status: 200, body: { content: hinted } }) });
  assert.equal((await again.call("/box2/lead%40team/talk")).body.before, 1);
});

test("an older home Core, or a probe that proves nothing, is refused before anything is sent (it would deliver to a local seat of the same name)", async () => {
  const w = world({ get: async (p) => (p.startsWith("/api/transcripts/") ? { status: 403, body: { error: "read_through_path_not_allowed", boundary: "MH-3" } } : { status: 200, body: {} }) });
  assert.deepEqual((await w.call("/box2/lead%40team/talk")).body, { ok: false, outcome: "older" });
  assert.equal(w.posts.length, 0, "nothing sent");
  // A timeout (daemon.get's 503), a 502, no answer or a 200 without a transcript are "unavailable", and nothing is sent.
  for (const [name, probe] of [["timeout", { status: 503, body: null }], ["remote read failed", { status: 502, body: { error: "remote_read_failed" } }],
    ["no answer", null], ["a 200 that isn't a tail", { status: 200, body: {} }], ["a 404 that isn't Core's", { status: 404, body: null }]]) {
    const x = world({ get: async () => probe });
    assert.deepEqual([(await x.call("/box2/lead%40team/talk")).body.outcome, x.posts.length], ["unavailable", 0], name);
  }
  // Core's own 404 there (no such session, transcripts off) comes only once the read-through let the path through: it proves the forward.
  const nf = world({ get: async () => ({ status: 404, body: { error: "Session 'lead@team' not found." } }) });
  assert.deepEqual([(await nf.call("/box2/lead%40team/talk")).body.outcome, nf.posts.length], ["delivered", 1]);
});

test("a Studio that doesn't make changes doesn't send, and tells the page so Send isn't offered", async () => {
  const w = world({ writes: false });
  assert.deepEqual((await w.call("/box2/lead%40team/talk")).body, { ok: false, outcome: "refused", why: "writes" });
  assert.equal(w.posts.length, 0);
  assert.equal((await w.call("/box2/lead%40team/talk", { method: "GET" })).body.canSend, false);
  assert.equal((await world().call("/box2/lead%40team/talk", { method: "GET" })).body.canSend, true);
});

test("Core's answer, read honestly: unconfirmed or lost is 'unknown' (one send, no retry); auth, unavailable, ssh and refusals are each their own", async () => {
  for (const [name, reply, want] of [
    ["202 unconfirmed", { status: 202, body: { ok: false, outcome: "unconfirmed", sentLine: SHORT } }, "unknown"],
    ["a timeout (daemonPost's 503)", { status: 503, body: null }, "unknown"],
    ["no answer", { status: 0, body: null }, "unknown"],
    ["auth-failed", { status: 502, body: { ok: false, outcome: "auth-failed" } }, "auth"],
    ["unavailable", { status: 502, body: { ok: false, outcome: "unavailable" } }, "unavailable"],
    ["refused there", { status: 502, body: { ok: false, outcome: "refused", remoteStatus: 409 } }, "refused"],
    ["unknown host", { status: 404, body: { ok: false, error: "unknown_host" } }, "machine"],
    ["ssh-registered", { status: 409, body: { ok: false, error: "unsupported_transport" } }, "ssh"],
    ["not delivered", { status: 200, body: { ok: false, outcome: "not_delivered" } }, "refused"],
  ]) {
    const w = world({ post: async () => reply });
    const r = await w.call("/box2/lead%40team/talk");
    assert.deepEqual([r.body.outcome, w.posts.length], [want, 1], name);
    assert.equal(talkOutcome(reply), want, name);
  }
  const unc = await world({ post: async () => ({ status: 202, body: { ok: false, outcome: "unconfirmed", sentLine: SHORT } }) }).call("/box2/lead%40team/talk");
  void unc;
});

test("a send the agent's typing guard holds on its machine is held, never delivered: whether Core types it by itself there is said", async () => {
  // Core's relay passes the other machine's answer on: 200 and ok, but outcome retained (sent: false), with the guard's reason.
  const held = (reason, outer = true) => ({ status: 200, body: { ok: true, host: "box2", ...(outer ? { outcome: "retained", reason } : { outcome: "retained" }),
    remote: { ok: true, sent: false, outcome: "retained", reason, outboxIds: ["guard-send-0b1c2d3e-aaaa"] } } });
  assert.equal(talkOutcome(held("draft_input_busy")), "held");
  assert.equal(talkOutcome(held("draft_input_busy", false)), "held", "the remote's own outcome alone");
  for (const [reason, waits] of [["draft_input_busy", true], ["draft_input_changed", true], ["draft_input_unknown", true], ["draft_held_behind_earlier", true], ["typing_guard_enabled", false], ["target_needs_input", false]]) {
    const r = await world({ post: async () => held(reason) }).call("/box2/lead%40team/talk");
    assert.deepEqual([r.body.ok, r.body.outcome, r.body.waits], [false, "held", waits], reason);
  }
});

test("Core's answer (unconfirmed): the maybe still carries what finds its reply", async () => {
  const unc = await world({ post: async () => ({ status: 202, body: { ok: false, outcome: "unconfirmed", sentLine: SHORT } }) }).call("/box2/lead%40team/talk");
  assert.deepEqual([unc.body.sentLine, unc.body.match], [SHORT, echoKey(sentText(ASK))], "a maybe still carries what finds its reply");
});

test("never a machine or seat the page names alone, never a machine not read now", async () => {
  for (const [name, path, o, want] of [
    ["unlisted machine", "/box9/lead%40team/talk", {}, "machine"], ["bad id", "/..%2f/lead%40team/talk", {}, "machine"],
    ["a seat it doesn't list", "/box2/qa%40team/talk", {}, "refused"], ["last seen only", "/box2/lead%40team/talk", { machines: fakeMachines({ stale: true }) }, "unavailable"],
    // Unreachable with nothing kept (machines.agents' why, no readAt) is unavailable, never "that agent isn't there".
    ["unreachable, nothing kept", "/box2/lead%40team/talk", { machines: fakeMachines({ why: "Build box couldn't be reached." }) }, "unavailable"],
  ]) {
    const w = world(o); const r = await w.call(path);
    assert.equal(r.body.outcome, want, name); assert.equal(w.posts.length, 0, name);
  }
  const w = world();
  for (const [name, o] of [["empty", { body: { text: "  " } }], ["too long", { body: { text: "x".repeat(4001) } }]]) {
    const r = await w.call("/box2/lead%40team/talk", o); assert.equal(r.body.ok, false, name);
  }
  assert.equal(w.posts.length, 0, "nothing sent for any refusal");
  assert.equal((await w.call("/box2/lead%40team/talk")).done, true);
  assert.equal((await w.call("/box2/lead%40team/talkx")).done, false, "not its route");
});

test("the reply: only Claude Code's own words after this send's echo; never the echo, a tool call, status, the suggestion or the survey", () => {
  assert.deepEqual(replyOf(CLAUDE, M, "claude-code"), { state: "reply", text: "Yes: the build is green.\nAll 12 checks passed.", done: true });
  assert.equal(replyOf(CLAUDE.replaceAll("● ", "⏺ "), M, "claude-code").text, "Yes: the build is green.\nAll 12 checks passed.", "macOS draws ⏺");
  // Core may stamp the Sent line as delivered there.
  assert.equal(replyOf(CLAUDE.replace(`  ${SHORT}`, `  ${SHORT} · delivered +2s`), M, "claude-code").state, "reply");
  // Still working: no done yet. Nothing but the echo and a tool call: no reply yet. A repaint drawing a block twice, or part-way first, shows it once.
  assert.equal(replyOf(CLAUDE.replace("✻ Baked for 14s · done 5:21 PM", "✻ Puttering… (esc to interrupt)"), M, "claude-code").done, undefined);
  assert.deepEqual(replyOf(CLAUDE.slice(0, CLAUDE.indexOf("● \x1b[1mYes")), M, "claude-code"), { state: "waiting" });
  assert.equal(claudeReply("● Yes: the build\n● Yes: the build is green.\n● Yes: the build is green.\n"), "Yes: the build is green.");
  assert.equal(replyAfter("no sent line here", M), null);
});

test("the reply is THIS send's: same minute, another sender, another message, an echo not there yet, an older copy", () => {
  // (1) maya asked A at 17:20 and got an answer; she sends B in the same minute and B's echo isn't in the tail yet: no reply yet.
  const b = { ...M, match: echoKey("And the deploy?") };
  assert.deepEqual(replyOf(CLAUDE, b, "claude-code"), { state: "waiting" });
  // ... then B's echo lands and the agent answers it: B's reply, not A's.
  const withB = `${CLAUDE.slice(0, CLAUDE.indexOf("✻ Baked"))}${echo(MAYA, "And the deploy?").join("\n")}\n● The deploy went out at 17:10.\n`;
  assert.equal(replyOf(withB, b, "claude-code").text, "The deploy went out at 17:10.");
  // (2) orch sent in the same minute, and the agent answered orch: never maya's reply.
  const orch = [...echo("orch@team", ASK), "● X is blocked on review.", ""].join("\n");
  assert.deepEqual(replyOf(orch, M, "claude-code"), { state: "waiting" }, "another sender, even with the same words");
  // ... and maya's own reply ends where orch's message begins.
  const both = [...echo(MAYA, ASK), "● Yes, green.", "", ...echo("orch@team", "What's blocked?"), "● X is blocked on review.", ""].join("\n");
  assert.equal(replyOf(both, M, "claude-code").text, "Yes, green.");
  // The same message twice this minute: the tail held one before this send, so the reply is after the second.
  const twice = [...echo(MAYA, ASK), "● First answer.", "", ...echo(MAYA, ASK), "● Second answer.", ""].join("\n");
  assert.equal(replyOf(twice, { ...M, before: 1 }, "claude-code").text, "Second answer.");
  assert.deepEqual(replyOf([...echo(MAYA, ASK), "● First answer.", ""].join("\n"), { ...M, before: 1 }, "claude-code"), { state: "waiting" }, "its own echo isn't there yet");
  // The tail holds only the OLDER identical echo, with the agent's earlier words above it: still waiting, never those words.
  const onlyOlder = ["● Earlier words, before either message.", "", ...echo(MAYA, ASK), "● First answer.", ""].join("\n");
  assert.deepEqual(replyOf(onlyOlder, { ...M, before: 1 }, "claude-code"), { state: "waiting" }, "the before guard");
  // A long message the terminal wrapped differently still matches.
  const long = "Please check whether the nightly build on the release branch went green and tell me which commit it built";
  const wrapped = [...echo(MAYA, "Please check whether the nightly build on the release\nbranch went green and tell me which commit it built"), "● It built 3f81df09; green.", ""].join("\n");
  assert.equal(replyOf(wrapped, { ...M, match: echoKey(long) }, "claude-code").text, "It built 3f81df09; green.");
});

test("an app whose reply Studio can't pick out is 'unseparated' once it printed something; the raw terminal text never leaves the server", () => {
  const codex = ["› From: maya@external@home", `  ${SHORT}`, "  ---", "  hi", "  ---", "  ↩ Reply: rig send maya \"...\"", "", "• The build is green.", ""].join("\n");
  const hi = { ...M, match: echoKey("hi") };
  assert.deepEqual(replyOf(codex, hi, "codex"), { state: "unseparated" });
  assert.deepEqual(replyOf(codex.slice(0, codex.indexOf("• ")), hi, "codex"), { state: "waiting" }, "only its own echo: no reply yet");
  assert.deepEqual(replyOf(CLAUDE, M, ""), { state: "unseparated" }, "an app Studio wasn't told is never parsed as Claude Code");
});

test("the reply read: the seat's tail through home's Core, only for a seat that machine lists; waiting, unreadable and older said", async () => {
  const url = `/box2/lead%40team/talk?sent=${encodeURIComponent(SHORT)}&match=${echoKey(ASK)}&before=0&app=claude-code`;
  const w = world({ get: async () => ({ status: 200, body: { content: CLAUDE } }) });
  const r = await w.call("/box2/lead%40team/talk", { method: "GET", url });
  assert.deepEqual(r.body, { ok: true, canSend: true, state: "reply", text: "Yes: the build is green.\nAll 12 checks passed.", done: true }, "control codes stripped");
  assert.equal(w.gets.at(-1), "/api/transcripts/lead%40team/tail?lines=200&host=box2");
  const st = async (get, o = {}) => (await world({ get, ...o }).call("/box2/lead%40team/talk", { method: "GET", url, ...o.call })).body.state;
  assert.equal(await st(async () => ({ status: 200, body: { content: `${SHORT}\n` } })), "waiting");
  assert.equal(await st(async () => ({ status: 502, body: { error: "remote_read_failed" } })), "unreadable");
  assert.equal(await st(async () => ({ status: 403, body: { error: "read_through_path_not_allowed" } })), "older");
  assert.equal(await st(async () => ({ status: 200, body: { content: CLAUDE } }), { call: { url: url.replace("claude-code", "Claude%20Code!") } }), "unseparated", "an app name outside Core's shape is no app");
  assert.equal(await st(async () => ({ status: 200, body: { content: CLAUDE } }), { call: { url: url.replace(echoKey(ASK), "zz") } }), "waiting", "no echo key, no reply");
  // The reply GET confirms the seat is that machine's own, as the send does.
  const qa = world({ get: async () => ({ status: 200, body: { content: CLAUDE } }) });
  assert.equal((await qa.call("/box2/qa%40team/talk", { method: "GET", url: url.replace("lead%40team", "qa%40team") })).body.state, "unreadable");
  assert.equal(qa.gets.length, 0, "an unlisted seat's transcript isn't read");
  // The page's first read, with no Sent line: how it learns an older home Core before offering Send.
  assert.equal((await world({ get: async () => ({ status: 403, body: { error: "read_through_path_not_allowed" } }) }).call("/box2/lead%40team/talk", { method: "GET" })).body.state, "older");
});

test("host.mjs lets a transport send through only in exactly Talk's shape; the author goes as Core's header, never the body", () => {
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  const studioTalk = new Function(`${src.slice(src.indexOf("const TALK_FIELDS"), src.indexOf("const daemonPost"))}; return studioTalk;`)();
  const ok = { host: "box2", session: "lead@team", text: "hi", author: "maya@external", readsBack: true };
  assert.equal(studioTalk("/api/transport/send", ok), true);
  for (const [name, p, b] of [["another path", "/api/transport/capture", ok], ["local", "/api/transport/send", { ...ok, host: "local" }],
    ["no host", "/api/transport/send", (({ host, ...x }) => x)(ok)], ["an extra field", "/api/transport/send", { ...ok, force: true }],
    ["a bad seat", "/api/transport/send", { ...ok, session: "lead" }], ["a bad author", "/api/transport/send", { ...ok, author: "maya" }],
    ["empty", "/api/transport/send", { ...ok, text: "" }], ["too long", "/api/transport/send", { ...ok, text: "x".repeat(4001) }],
    // readsBack is always true from Studio's Talk (it shows the person this seat's conversation).
    ["no readsBack", "/api/transport/send", (({ readsBack, ...x }) => x)(ok)], ["readsBack not true", "/api/transport/send", { ...ok, readsBack: "yes" }]]) assert.equal(studioTalk(p, b), false, name);
  const post = src.slice(src.indexOf("const daemonPost"), src.indexOf("const NODE_WRITES"));
  assert.match(post, /const session = talk \? body\.author : decide \? body\.author : undefined;/);
  assert.match(post, /"x-openrig-session": session/);
  assert.match(post, /const sent = talk \? \{ host: body\.host, session: body\.session, text: body\.text, readsBack: true \} : decide \? \{ request: body\.request, decision: body\.decision \} : body;/, "the author never in the body");
});

test("a seat at a prompt: Core refused so the message couldn't answer it; that's 'busy', not a generic refusal", () => {
  const r = { status: 200, body: { ok: false, outcome: "refused", remoteStatus: 409, remote: { ok: false, reason: "target_needs_input", sent: false } } };
  assert.equal(talkOutcome(r), "busy");
  assert.equal(talkOutcome({ status: 409, body: { ok: false, reason: "target_needs_input" } }), "busy");
  assert.equal(talkOutcome({ status: 200, body: { ok: false, outcome: "refused", remote: { reason: "something_else" } } }), "refused");
});

test("a send that seat's machine kept as a queue row at a prompt is 'queued', never 'delivered' (#5108)", () => {
  const r = { status: 200, body: { ok: true, outcome: "queued", remote: { ok: true, outcome: "queued", sent: false, qitemId: "qitem-1" } } };
  assert.equal(talkOutcome(r), "queued");
});

test("a seat whose session is gone there: Core's session_missing is 'gone', never 'try again'", () => {
  assert.equal(talkOutcome({ status: 200, body: { ok: false, outcome: "refused", remoteStatus: 404, remote: { reason: "session_missing", sent: false } } }), "gone");
});

test("a message that joins another sender's open turn: the one reply answers both, so it's 'unseparated', never shown as this person's", () => {
  const env = (from, sent, text, hint) => ["❯ From: " + from, "  To: main-lead@lab-a", "  " + sent, "  ---", "  " + text, "  ---", "  ↩ " + hint, ""];
  const mine = "TALK-C: answer only with the word CHERRY.";
  const joined = [...env("advisor-lead@kernel", "Sent: 12-04 19:17Z", "OTHER: sleep 8, then answer DURIAN.", "Reply: rig send advisor-lead@kernel \"...\""),
    "● Bash(sleep 8)", "  ⎿  (No output)", "", ...env("owner@external@host-0000a1a1", "Sent: 12-04 19:17Z", mine, "Reply if needed: rig queue create ..."),
    "● DURIAN", "", "  CHERRY", "", "✻ Worked for 10s · done 7:17 PM", "", "❯ "].join("\n");
  const m = { sentLine: "Sent: 12-04 19:17Z", actor: "owner@external", match: echoKey(mine), before: 0 };
  assert.equal(replyOf(joined, m, "claude-code").state, "unseparated", "never the other sender's answer as mine");
  // The other sender's turn ended before this message: its own reply is shown.
  const apart = [...env("advisor-lead@kernel", "Sent: 12-04 19:17Z", "OTHER: answer DURIAN.", "Reply: rig send advisor-lead@kernel \"...\""),
    "● DURIAN", "", "✻ Worked for 2s · done 7:17 PM", "", ...env("owner@external@host-0000a1a1", "Sent: 12-04 19:17Z", mine, "Reply if needed: rig queue create ..."),
    "● CHERRY", "", "✻ Worked for 1s · done 7:17 PM", "", "❯ "].join("\n");
  assert.deepEqual(replyOf(apart, m, "claude-code"), { state: "reply", text: "CHERRY", done: true });
});

test("a message with markdown marks finds its reply: Claude Code draws `code` and **bold** as formatting, so its echo drops the marks", () => {
  const typed = "Run `rig ps --json` and tell me **how many** seats";
  const drawn = "Run rig ps --json and tell me how many seats";   // what Claude Code's transcript shows
  assert.equal(echoKey(drawn), echoKey(typed), "the key ignores markdown's marks, as it ignores the terminal's wrapping");
  const content = ["older chatter", ...echo(MAYA, drawn), "● 3 seats.", "", "❯ next", ""].join("\n");
  assert.match(replyAfter(content, { sentLine: SHORT, actor: "maya@external", match: echoKey(typed) }) ?? "", /3 seats/);
  assert.notEqual(echoKey("Is the build green?"), echoKey("Is the build red?"), "different words still differ");
});

// On a one-way link Core 0.7.29's footer sent the agent to a queue reply it couldn't make; the line that
// Talk adds has it answer in its conversation. The echo there carries the line, so the reply is found after it; the length limit counts it.
test("Talk adds 'answer here' to what's sent; its echo, line and all, finds the reply; the limit counts the line", async () => {
  assert.equal(sentText("hi"), `hi\n\n${ANSWER_HERE}`);
  assert.match(ANSWER_HERE, /Answer here in this conversation; I read it from my Studio\. No reply command is needed\./);
  const echo = ["❯ From: maya@external@host-home", "  To: lead@team", `  ${SHORT}`, "  ---", `  ${ASK}`, "  (Answer here in this conversation; I read it from my", "  Studio. No reply command is needed.)", "  ---",
    "  ↩ Reply if needed: rig queue create --destination maya@external@host-home --human-intent update", "● Yes: the build is green.", "✻ Brewed for 1s"].join("\n");
  assert.deepEqual(replyOf(echo, { ...M, match: echoKey(sentText(ASK)) }, "claude-code"), { state: "reply", text: "Yes: the build is green.", done: true });
  const room = 4000 - sentText("").length;
  const w = world(); const at = await w.call("/box2/lead%40team/talk", { body: { text: "x".repeat(room + 1) } });
  assert.equal(at.body.why, "long", "the person's words plus the line must fit Core's 4000");
});

test("Talk's box takes exactly what the server will send (4000 less the added line)", async () => {
  const { TALK_MAX } = await import("../web/places/agents/machine-seat.mjs");
  assert.equal(TALK_MAX, 4000 - sentText("").length);
});

// Core 0.7.30 replaces the reply line with a six-line no-route note, and Claude Code (2.1.330)
// then never draws the long envelope's first lines: no From, no To, in the pane or its raw transcript. The reply was on screen; Talk read
// "No reply yet" forever. An undrawn From no longer blocks the match (the Sent line, the text's key and "newer than before" still bind it).
test("an envelope whose From line Claude Code didn't draw still finds its reply; a From that IS there must be this person's", () => {
  const ask = "One line please: what's this machine's hostname?", m = { ...M, match: echoKey(sentText(ask)) };
  const pane = ["  - qitem-x: I closed it. The queue reply never reached the Studio, because hosts.yaml", `  ${SHORT}`, "  ---", `  ${ask}`, "",
    "  (Answer here in this conversation; I read it from my Studio. No reply command", "  is needed.)", "  ---",
    "  ↩ No reply route from this machine yet: no http entry or pull receiver here", "  resolves host-0000b2b2, so a queue create to",
    "  0a0b0c0d0e0f101112131415@external@host-0000b2b2 can't be sent from here. To", "  add one: rig host add --id <alias> --transport http --url <that machine's",
    "  daemon URL>, then rig host doctor <alias> to learn its id (or set hostId:", "  host-0000b2b2 on the entry in hosts.yaml).", "", "  Ran 1 shell command", "",
    "● This machine's hostname is box-07.", "", "✻ Brewed for 3s · done 7:59 PM", ""].join("\n");
  assert.deepEqual(replyOf(pane, m, "claude-code"), { state: "reply", text: "This machine's hostname is box-07.", done: true });
  // Someone else's envelope, From drawn, same minute and text: still not this person's echo.
  const other = [`❯ From: ben@external@host-0000b2b2`, "  To: lead@team", ...pane.split("\n").slice(1)].join("\n");
  assert.equal(replyAfter(other, m), null);
});

// Protected seats: watched and sent work, never typed into. Talk types into the terminal (transport/send), so it's refused for them.
test("a protected seat gets no Talk: refused before any probe or send; an unreadable list sends nothing; the same name elsewhere and an ordinary seat still send", async () => {
  const machines = fakeMachines({ list: [{ id: "box2", name: "Build box" }, { id: "box3", name: "Other" }],
    agents: { box2: [{ seat: "lead@team" }, { seat: "guard@ops" }], box3: [{ seat: "guard@ops" }] } });
  const protect = protectedSeats({ read: async (h) => (h === "box2" ? ["guard@ops"] : []) });
  const w = world({ machines, protect });
  const r = await w.call("/box2/guard%40ops/talk");
  assert.deepEqual([r.code, r.body], [403, { ok: false, outcome: "typing-off", why: "protected_target" }]);
  assert.deepEqual(w.posts, [], "nothing sent"); assert.ok(!w.gets.some((g) => g.startsWith("/api/transcripts/")), "not even the probe");
  assert.equal((await w.call("/box2/lead%40team/talk")).body.outcome, "delivered", "an ordinary seat on the same machine");
  assert.equal((await w.call("/box3/guard%40ops/talk")).body.outcome, "delivered", "the same name on another machine");
  const down = world({ machines, protect: protectedSeats({ read: async () => { throw new Error("timeout"); } }) });
  assert.deepEqual((await down.call("/box2/lead%40team/talk")).body, { ok: false, outcome: "unchecked" });
  assert.deepEqual(down.posts, [], "a list Studio can't read: nothing is sent");
  const older = world({ machines, protect: protectedSeats({ read: async () => null }) });
  assert.equal((await older.call("/box2/guard%40ops/talk")).body.outcome, "delivered", "a Core with no list protects nothing (Rigs keeps such seats unexposed)");
});

test("a protected seat's read says typing is off, so the page offers Ask instead of Talk; unknown while its list can't be read; Core's own refusal reads the same", async () => {
  const machines = fakeMachines({ agents: { box2: [{ seat: "guard@ops" }, { seat: "lead@team" }] } });
  const w = world({ machines, protect: protectedSeats({ read: async () => ["guard@ops"] }) });
  assert.deepEqual((await w.call("/box2/guard%40ops/talk", { method: "GET" })).body, { ok: true, canSend: false, typing: "off", state: "waiting" });
  assert.deepEqual((await w.call("/box2/guard%40ops/talk", { method: "GET", url: "/box2/guard%40ops/talk?only=typing" })).body, { ok: true, typing: "off", typedAs: null });
  assert.deepEqual((await w.call("/box2/lead%40team/talk", { method: "GET", url: "/box2/lead%40team/talk?only=typing" })).body, { ok: true, typing: "on", typedAs: null });
  assert.equal((await w.call("/box2/lead%40team/talk", { method: "GET" })).body.canSend, true, "an ordinary seat's read is unchanged");
  const down = world({ machines, protect: protectedSeats({ read: async () => { throw new Error("timeout"); } }) });
  assert.deepEqual((await down.call("/box2/lead%40team/talk", { method: "GET" })).body, { ok: true, canSend: false, typing: "unknown", state: "waiting" });
  assert.deepEqual((await down.call("/box2/lead%40team/talk", { method: "GET", url: "/box2/lead%40team/talk?only=typing" })).body, { ok: true, typing: "unknown", typedAs: null });
  for (const body of [{ code: "protected_target" }, { error: "protected_target" }, { ok: false, remote: { reason: "protected_target" } }])
    assert.equal(talkOutcome({ status: 403, body }), "typing-off", JSON.stringify(body));
});

test("a seat whose session ended on a machine that answers: Talk's read says the seat isn't running, never that the machine couldn't be reached", async () => {
  const fail = async () => ({ status: 502, body: { error: "remote_read_failed" } });
  const st = async (state, extra = {}) => (await world({ get: fail, machines: fakeMachines({ agents: { box2: [{ seat: "lead@team", state }] }, ...extra }) }).call("/box2/lead%40team/talk", { method: "GET" })).body.state;
  for (const s of ["detached", "exited", "stopped"]) assert.equal(await st(s), "gone", s);
  for (const s of ["running", "starting", "unknown", undefined]) assert.equal(await st(s), "unreadable", String(s));
  assert.equal(await st("detached", { stale: true }), "unreadable", "a kept (stale) list proves nothing about the seat now");
});

test("someone admitted with no person of their own talks too: as the viewed person, never 'Sign in first', and the message names who wrote it", async () => {
  const w = world();
  const r = await w.call("/box2/lead%40team/talk", { viewer: { entityId: "maya", actorEntityId: null, admittedEmail: "visitor@example.com" } });
  assert.equal(r.body.ok, true, JSON.stringify(r.body)); assert.equal(w.posts.at(-1)[1].author, "maya@external");
  assert.equal(w.posts.at(-1)[1].text, sentText(ASK, "visitor@example.com"), "the other machine's agent reads who wrote it");
  assert.ok(w.posts.at(-1)[1].text.startsWith("From visitor@example.com, through Studio:\n"));
  assert.equal(r.body.match, echoKey(sentText(ASK, "visitor@example.com")), "its echo is found as sent");
  await w.call("/box2/lead%40team/talk", { viewer: { entityId: "maya", actorEntityId: null, actorSession: null, actorLocal: true } });
  assert.ok(w.posts.at(-1)[1].text.startsWith("From human@host, through Studio:\n"), "the local route with no actor set names this computer's person");
  await w.call("/box2/lead%40team/talk", { viewer: { actorEntityId: "sam" } });
  assert.equal(w.posts.at(-1)[1].text, sentText(ASK), "a verified person: no extra line");
  const none = await w.call("/box2/lead%40team/talk", { viewer: {} });
  assert.equal(none.body.ok, true); assert.equal(w.posts.at(-1)[1].author, "human@host");
  // Behind a door (actorLocal false) the Viewing as pick is a view only: no person of their own goes as this computer's person, named.
  await w.call("/box2/lead%40team/talk", { viewer: { entityId: "maya", actorEntityId: null, actorSession: null, actorLocal: false, admittedEmail: "visitor@example.com" } });
  assert.equal(w.posts.at(-1)[1].author, "human@host");
  assert.ok(w.posts.at(-1)[1].text.startsWith("From visitor@example.com, through Studio:\n"));
  // Behind a door with no person and no email: named on the message, never sent as this computer's person with nothing to say who.
  await w.call("/box2/lead%40team/talk", { viewer: { entityId: "maya", actorEntityId: null, actorSession: null, actorLocal: false } });
  assert.equal(w.posts.at(-1)[1].author, "human@host");
  assert.ok(w.posts.at(-1)[1].text.startsWith("From Someone signed in to this Studio, through Studio:\n"), w.posts.at(-1)[1].text);
});
