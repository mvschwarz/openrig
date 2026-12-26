// A person's library in Work: a thread's SPEC keeps `## Done`, `## Open` and `## Next` bullets, each ending with where it came from (a chat's
// link, a Code session's file and byte, or the person's own correction), optionally "(inferred)". derive() carries them as written, the
// project's SOURCES.md status gives the first-pass progress, and Work's plan reads mark the project as a library. Invented files only.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseSpec, parseProof, derive, citedLine, citedSources, sourcesStatus } from "../server/places/lib/planproof.mjs";
import { handle, nextCheckOf, checkEveryOf, operatorRunning } from "../server/places/work.mjs";
import { _closeStores, _resetAgents } from "../server/places/lib/context.mjs";

const CHAT = "Deck review · Claude chat · Dec 10 · https://claude.ai/chat/abc";
const SESSION = "Code session in ~/projects/site · Dec 9 · session:/home/me/.claude/projects/-home-me-site/a1.jsonl#2048";
const THREAD = `---\nid: deck.1\n---\n\n# Slice 01 — Slides\n\n## Intent\n\nSlides.\n\n## Done\n- Logo direction picked (blue mark). — ${CHAT}\n\n## Open\n- Client deck, slides 6-9. — ${SESSION} (inferred)\n- A line with no source yet.\n\n## Next\n- Send the deck to the client by Friday. — ${CHAT}\n`;

test("a line's words, its source and (inferred) are read apart; a chat, a Code session and the person's own correction", () => {
  const chat = citedLine(`Logo direction picked (blue mark). — ${CHAT}`);
  assert.equal(chat.text, "Logo direction picked (blue mark).");
  assert.deepEqual(chat.sources, [{ kind: "chat", label: "Deck review", via: "Claude chat", date: "Dec 10", url: "https://claude.ai/chat/abc" }]);
  assert.equal(chat.inferred, false);
  assert.equal(chat.sourceText, CHAT);
  const s = citedLine(`Client deck, slides 6-9. — ${SESSION} (inferred)`);
  assert.equal(s.text, "Client deck, slides 6-9.");
  assert.equal(s.inferred, true);
  assert.deepEqual(s.sources, [{ kind: "session", label: "Code session in ~/projects/site", folder: "~/projects/site", date: "Dec 9", file: "/home/me/.claude/projects/-home-me-site/a1.jsonl", offset: 2048 }]);
  const mine = citedLine("Slides 6-9 sent. — You, in Studio · Dec 13");
  assert.deepEqual(mine.sources, [{ kind: "note", label: "You, in Studio", date: "Dec 13" }]);
  assert.equal(citedLine(`Inferred before the dash (inferred). — ${CHAT}`).inferred, true, "(inferred) just before the source counts too");
  assert.equal(citedLine(`Inferred before the dash (inferred). — ${CHAT}`).text, "Inferred before the dash.");
});

test("a dash inside the words stays in the words; two sources on one line; anything that isn't a source is no source, never a guess", () => {
  const dash = citedLine(`Pricing — went with the $20 plan. — ${CHAT}`);
  assert.equal(dash.text, "Pricing — went with the $20 plan.");
  assert.equal(dash.sources.length, 1);
  const both = citedLine(`Deck sent. — ${CHAT} — ${SESSION}`);
  assert.deepEqual(both.sources.map((x) => x.kind), ["chat", "session"]);
  const none = citedLine("Just words — with a dash, and nothing to open.");
  assert.deepEqual(none.sources, []);
  assert.equal(none.text, "Just words — with a dash, and nothing to open.");
  assert.equal(citedSources("Deck review · Claude chat · Dec 10 · javascript:alert(1)"), null, "only an http(s) link is a chat's link");
  assert.equal(citedSources("Deck review · Claude chat · Dec 10"), null, "three plain words aren't a source");
  assert.equal(citedSources("Code session in ~/a · Dec 9 · session:/x/a.jsonl"), null, "a session source names its byte");
});

test("parseSpec reads the three sections; derive() carries them as written and they never change the stage", () => {
  const spec = parseSpec(THREAD, { folder: "01-slides" });
  assert.deepEqual(Object.keys(spec.cited), ["done", "open", "next"]);
  assert.deepEqual(spec.cited.open.map((l) => l.text), ["Client deck, slides 6-9.", "A line with no source yet."]);
  const d = derive(spec, parseProof(""), []);
  assert.equal(d.cited, spec.cited);
  assert.equal(d.stage.key, derive({ ...spec, cited: undefined }, parseProof(""), []).stage.key);
  assert.equal("cited" in derive(parseSpec("# A slice\n\n## Intent\n\nx\n"), parseProof(""), []), false, "a SPEC without them adds nothing");
});

test("SOURCES.md's status: '12 of 48' is reading; all read is done; 'Not started.' is starting; other words are kept as written", () => {
  assert.deepEqual(sourcesStatus("# Sources read\n\n## Status\n\n12 of 48 sessions read; 3 skipped (OpenRig's own).\n"),
    { read: 12, total: 48, reading: true, line: "12 of 48 sessions read; 3 skipped (OpenRig's own)." });
  assert.equal(sourcesStatus("## Status\n\n48 of 48 sessions read; 0 skipped.\n").reading, false);
  assert.equal(sourcesStatus("## Status\n\n1,204 of 4,603 sessions read.\n").total, 4603);
  assert.equal(sourcesStatus("## Status\n\nNot started.\n").notStarted, true);
  assert.deepEqual(sourcesStatus("## Status\n\nPaused for the night.\n"), { line: "Paused for the night." });
  assert.equal(sourcesStatus("# Sources read\n"), null);
});

// ---- Work's plan reads ----
const dirs = [];
test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
function library(extra = {}, status = "12 of 48 sessions read; 3 skipped.") {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), "library-")); dirs.push(r);
  const files = {
    "projects/mine/project.yaml": "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: mine\n  name: Your work\n",
    ...(status === null ? {} : { "projects/mine/SOURCES.md": `# Sources read\n\n## Status\n\n${status}\n` }),
    "projects/mine/missions/deck/SPEC.md": "---\nid: deck\nintent: \"The deck for a client.\"\n---\n\n# Mission — Client deck\n",
    "projects/mine/missions/deck/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: deck\ncomposition:\n  slices:\n    - ref: slices/01-slides/slice.yaml\n",
    "projects/mine/missions/deck/slices/01-slides/slice.yaml": "execution:\n  depends_on: []\n",
    "projects/mine/missions/deck/slices/01-slides/SPEC.md": THREAD,
    "projects/mine/missions/site/SPEC.md": "---\nid: site\n---\n\n# Mission — Portfolio site\n",
    "projects/mine/missions/site/mission.yaml": "schema: openrig.mission/v0alpha1\nmetadata:\n  id: site\ncomposition:\n  slices: []\n",
    ...extra };
  for (const [p, s] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(r, p)), { recursive: true }); fs.writeFileSync(path.join(r, p), s); }
  const data = fs.mkdtempSync(path.join(os.tmpdir(), "library-data-")); dirs.push(data);
  return { daemon: "http://invented", dataDir: data, daemonId: `invented-${path.basename(r)}`, roots: { workspace: r }, root: r };
}
async function get(cfg, q) {
  let body;
  await handle({ method: "GET", url: `http://x/api/places/work/plan?${q}` }, {}, { path: "/plan", viewer: { owner: true, entityId: "owner1" }, cfg,
    json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; }, daemon: async () => ({ status: 200, body: [] }) });
  return body;
}

test("the library's project list: its progress, its projects for 'Wrong project', and each thread's line counts", async () => {
  const cfg = library();
  const ms = await get(cfg, "project=mine&missions=1");
  assert.equal(ms.ok, true, ms.why);
  assert.deepEqual(ms.library.status, { read: 12, total: 48, reading: true, line: "12 of 48 sessions read; 3 skipped." });
  assert.deepEqual(ms.library.projects, [{ id: "deck", title: "Mission — Client deck" }, { id: "site", title: "Mission — Portfolio site" }]);
  assert.deepEqual(ms.missions.find((m) => m.id === "deck").slices[0].cited, { done: 1, open: 2, next: 1 });
});

test("a project page and a thread page carry the library and the thread's lines; a project without SOURCES.md is no library", async () => {
  const cfg = library();
  const m = await get(cfg, "project=mine&mission=deck");
  assert.equal(m.ok, true, m.why);
  assert.equal(m.mission.library.status.read, 12);
  assert.equal(m.mission.folderKey, "deck");
  assert.equal(m.slices[0].cited.done[0].sources[0].url, "https://claude.ai/chat/abc");
  const s = await get(cfg, "project=mine&mission=deck&slice=01-slides&folder=1");
  assert.equal(s.ok, true, s.why);
  assert.equal(s.slice.cited.open[0].sources[0].offset, 2048);
  assert.ok(s.mission.library);
  const plain = library({}, null);
  const p = await get(plain, "project=mine&mission=deck");
  assert.equal(p.ok, true, p.why);
  assert.equal("library" in p.mission, false);
  assert.equal("library" in (await get(plain, "project=mine&missions=1")), false);
});

test("the chats line follows this machine's network: the ask with an active binding, how to join with none active, nothing when unread", async () => {
  const cfg = library();
  const read = async (q, bindings) => {
    let body;
    await handle({ method: "GET", url: `http://x/api/places/work/plan?${q}` }, {}, { path: "/plan", viewer: { owner: true, entityId: "owner1" }, cfg,
      json: (/** @type {any} */ _r, /** @type {any} */ _s, /** @type {any} */ b) => { body = b; return true; },
      daemon: async (/** @type {string} */ u) => (u === "/api/network/bindings" ? bindings : { status: 200, body: [] }) });
    return body;
  };
  for (const q of ["project=mine&missions=1", "project=mine&mission=deck"]) {
    const lib = (b) => read(q, b).then((x) => x.library ?? x.mission.library);
    const b = (state) => ({ id: "b1", state, hubSeat: "x-lead@team@host-1a2b3c4d", networkId: "net7f3a9c" });
    assert.equal((await lib({ status: 200, body: { bindings: [], installations: [] } })).chats, "join", `${q}: no binding`);
    assert.equal((await lib({ status: 200, body: [] })).chats, "join", `${q}: an empty list`);
    assert.equal((await lib({ status: 200, body: { bindings: [b("revoked")] } })).chats, "join", `${q}: only a revoked binding`);
    assert.equal((await lib({ status: 200, body: { bindings: [b("revoked"), b("active")] } })).chats, "ask", `${q}: an active binding`);
    assert.equal("chats" in (await lib({ status: 503, body: null })), false, `${q}: a failed read`);
    assert.equal("chats" in (await lib({ status: 200, body: { error: "odd" } })), false, `${q}: an answer that isn't a list`);
  }
});

test("a session cited at several places is one source, opened at the first place, never raw paths and offsets on the page", () => {
  const line = "Lunch plan confirmed: 14 people, pickup 12:20 to 12:40 — Code session in projects/cedar-menu-review · 2026-12-15 · session:/home/me/.claude/projects/-home-me-work-projects-cedar-menu-review/917e5ca4.jsonl#162810, #165596 and #173025";
  const c = citedLine(line);
  assert.equal(c.text, "Lunch plan confirmed: 14 people, pickup 12:20 to 12:40");
  assert.equal(c.sources.length, 1);
  assert.deepEqual([c.sources[0].kind, c.sources[0].folder, c.sources[0].date, c.sources[0].offset, c.sources[0].offsets],
    ["session", "projects/cedar-menu-review", "2026-12-15", 162810, [162810, 165596, 173025]]);
  assert.deepEqual(citedSources("Code session in ~/a · Dec 9 · session:/x/a.jsonl#1 and #2")?.[0]?.offsets, [1, 2]);
  assert.deepEqual(citedSources("Code session in ~/a · Dec 9 · session:/x/a.jsonl#1, #2, #3")?.[0]?.offsets, [1, 2, 3]);
  assert.equal(citedSources("Code session in ~/a · Dec 9 · session:/x/a.jsonl#1")?.[0]?.offsets, undefined, "one place: as before");
  assert.equal(citedSources("Code session in ~/a · Dec 9 · session:/x/a.jsonl#1, and more"), null, "words after the places aren't a source");
});

test("the Status's own Updated stamp is read as its time: the day a first pass finished", () => {
  const md = (lines) => `# Sources read\n\n## Status\n\n${lines.join("\n")}\n`;
  assert.deepEqual(sourcesStatus(md(["10 of 10 sessions read.", "Updated Dec 25, 2026, 07:12 UTC."])),
    { read: 10, total: 10, reading: false, line: "10 of 10 sessions read.", updatedAt: "2026-12-25T07:12:00.000Z" });
  assert.equal(sourcesStatus(md(["10 of 10 sessions read."])).updatedAt, undefined, "no stamp, no time");
  assert.equal(sourcesStatus(md(["10 of 10 sessions read.", "Updated Dex 25, 2026, 07:12 UTC."])).updatedAt, undefined, "a stamp that isn't one");
});

test("the next check is the kit's last tick plus its interval; a missing, odd or long-stale record promises nothing", () => {
  const now = Date.parse("2026-12-25T07:05:00Z"), at = "2026-12-25T07:00:00Z";
  assert.equal(nextCheckOf(JSON.stringify({ at, everyMs: 600_000 }), now), "2026-12-25T07:10:00.000Z");
  assert.equal(nextCheckOf(null, now), null); assert.equal(nextCheckOf("not json", now), null);
  assert.equal(nextCheckOf(JSON.stringify({ at: "soon", everyMs: 600_000 }), now), null);
  assert.equal(nextCheckOf(JSON.stringify({ at, everyMs: 5 }), now), null, "an interval that isn't the timer's");
  assert.equal(nextCheckOf(JSON.stringify({ at, everyMs: 600_000 }), Date.parse("2026-12-25T08:00:00Z")), null, "a timer this far behind isn't running");
  assert.equal(checkEveryOf(JSON.stringify({ at, everyMs: 600_000 })), 600_000); assert.equal(checkEveryOf(JSON.stringify({ at, everyMs: 5 })), null);
});

test("the Operator's running state is Core's own reading of its kernel seat: stopped, a shell in front, running, or unknown", async () => {
  const daemon = (node, { ps = [{ rigId: "r-kernel", name: "kernel" }] } = {}) => async (u) =>
    u === "/api/ps" ? { status: 200, body: ps } : u === "/api/rigs/r-kernel/nodes" ? { status: 200, body: node ? [node] : [] } : { status: 404, body: null };
  const op = (x) => ({ canonicalSessionName: "operator-agent@kernel", logicalId: "operator.agent", ...x });
  assert.equal(await operatorRunning(daemon(op({ sessionStatus: "running" }))), true);
  for (const st of ["exited", "detached", "superseded"]) assert.equal(await operatorRunning(daemon(op({ sessionStatus: st }))), false, `its session ended (${st})`);
  // A status Core hasn't confirmed (its default, kept when a probe couldn't read the pane) is unknown, never stopped: no Restart of a
  // working Operator.
  for (const st of ["unknown", "starting", "something-new"]) assert.equal(await operatorRunning(daemon(op({ sessionStatus: st }))), null, st);
  assert.equal(await operatorRunning(daemon(op({ sessionStatus: "running", agentLiveness: { state: "not_verified", reason: "shell_foreground", command: "bash", observedAt: "x" } }))), false, "the agent quit: a shell in front");
  assert.equal(await operatorRunning(daemon(op({ sessionStatus: null }))), null, "Core doesn't say");
  assert.equal(await operatorRunning(daemon(null)), null, "no Operator listed");
  assert.equal(await operatorRunning(daemon(op({ sessionStatus: "running" }), { ps: [] })), null, "no kernel rig");
  assert.equal(await operatorRunning(async () => { throw new Error("down"); }), null, "Core unreachable");
});
