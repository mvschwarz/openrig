// "See the session": a library line's Code session opens beside the page with the cited exchange around its byte offset, text only (no
// tool calls, tool output or thinking), never the whole transcript. The route reads only files under the owner's ~/.claude/projects by
// their real path (no ../, no link out), reads a bounded window with a file handle, and answers signed-in Studio viewers. Invented sessions.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { sessionFile, readExchange, createLibrary, WINDOW, NOT_OPENED, humanText, assistantText, codexHumanText } from "../server/places/library.mjs";
import { sessionModel, sessionTpl } from "../web/places/work/library.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const dirs = [];
test.afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), name)); dirs.push(d); return d; };

const at = (n) => `2026-12-09T10:${String(n).padStart(2, "0")}:00Z`;
const you = (text, n) => ({ type: "user", cwd: "/work/site", timestamp: at(n), message: { role: "user", content: text } });
const said = (text, n) => ({ type: "assistant", timestamp: at(n), message: { role: "assistant", content: [{ type: "text", text }] } });
const RECORDS = [
  you("First ask", 0),
  { type: "assistant", timestamp: at(1), message: { content: [{ type: "thinking", thinking: "THINKING NEVER SHOWS" }] } },
  said("First answer", 2),
  { type: "assistant", timestamp: at(3), message: { content: [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "TOOL CALL NEVER SHOWS" } }] } },
  { type: "user", timestamp: at(4), message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "TOOL OUTPUT NEVER SHOWS" }] } },
  said("First answer, part two", 5),
  you("Second ask, the cited one", 6),
  said("Second answer", 7),
  you("<system-reminder>OpenRig plumbing never shows</system-reminder>", 8),
  you("Third ask", 9),
  said("Third answer", 10),
  you("Fourth ask", 11),
  said("Fourth answer", 12),
  you("Fifth ask", 13),
  said("Fifth answer", 14),
];
/** A Claude projects folder with one session; each record's byte offset. */
function sessions(records = RECORDS, { filler = 0 } = {}) {
  const root = tmp("claude-projects-"), folder = path.join(root, "-work-site"); fs.mkdirSync(folder);
  const file = path.join(folder, "a1.jsonl"), offsets = []; let text = "";
  const big = filler ? JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", content: "x".repeat(filler) }] } }) + "\n" : "";
  for (const [i, r] of records.entries()) {
    if (filler && i === 6) text += big;   // a huge tool result just before the cited record
    offsets.push(Buffer.byteLength(text)); text += JSON.stringify(r) + "\n";
    if (filler && i === 6) text += big;   // and just after it
  }
  fs.writeFileSync(file, text);
  return { root, file, offsets, size: Buffer.byteLength(text) };
}

test("the person's words and Claude's words only: no tool calls, tool output, thinking or OpenRig's own messages", () => {
  assert.equal(humanText(RECORDS[0]), "First ask");
  assert.equal(humanText(RECORDS[4]), null, "a tool result");
  assert.equal(humanText(RECORDS[8]), null, "a system reminder");
  assert.equal(humanText({ type: "user", message: { content: "From: lead@team\nTo: you@team\nhello" } }), null, "OpenRig's delivery");
  assert.equal(assistantText(RECORDS[1]), null, "thinking");
  assert.equal(assistantText(RECORDS[3]), null, "a tool call");
  assert.equal(assistantText(RECORDS[2]), "First answer");
});

test("a startup file OpenRig typed after the launch input is OpenRig's, never the person's words, in Claude and Codex sessions", () => {
  const typed = "OpenRig startup file: /work/team/roles/writer.md\n\n# Writer\nYou draft the club's zine.";
  const earlier = "OpenRig startup file (not a project task): /work/team/roles/writer.md\n\n# Writer";
  const codex = (text) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  assert.equal(humanText({ type: "user", message: { content: typed } }), null, "Claude, typed as text");
  assert.equal(humanText({ type: "user", message: { content: earlier } }), null, "Claude, the first build's form");
  assert.equal(codexHumanText(codex(typed)), null, "Codex");
  const quoted = "Why does my agent see this?\nOpenRig startup file: /work/team/roles/writer.md";
  assert.equal(humanText({ type: "user", message: { content: quoted } }), quoted, "a person quoting the line further down keeps their words");
  assert.equal(codexHumanText(codex(quoted)), quoted);
});

test("the cited exchange: two messages before, the cited one, three after; Claude's turn in one piece; its folder and date", async () => {
  const s = sessions(), f = await sessionFile(`${s.file}#${s.offsets[6]}`, s.root);
  assert.ok("file" in f, f.why);
  const x = await readExchange(f);
  assert.equal(x.ok, true);
  assert.deepEqual(x.messages.map((m) => [m.who, m.text, !!m.cited]), [
    ["you", "First ask", false], ["claude", "First answer\n\nFirst answer, part two", false],
    ["you", "Second ask, the cited one", true],
    ["claude", "Second answer", false], ["you", "Third ask", false], ["claude", "Third answer", false]]);
  assert.equal(x.folder, "/work/site");
  assert.equal(x.at, at(6));
  assert.equal(x.path, fs.realpathSync(s.file));
  assert.equal(x.more, true, "there's more after");
  const all = JSON.stringify(x);
  for (const never of ["THINKING", "TOOL CALL", "TOOL OUTPUT", "plumbing"]) assert.ok(!all.includes(never), never);
});

test("the bounded source-to-drawer pipeline redacts before clipping; ordinary words and the source file/path stay unchanged", async () => {
  const key = ["sk", "ant", "FAKE_ONLY_EXAMPLE_20261213_SECRET_0123456789"].join("-");   // assembled at runtime: the release scan reads source
  const ordinary = "Choose the blue leaf logo for Orchard.";
  const s = sessions([you(ordinary, 0), said(`I saw ${key}, then kept the ordinary note.`, 1),
    you(`${"x".repeat(WINDOW.citedMax - 8)} ${key}`, 2), said(ordinary, 3)]);
  const original = fs.readFileSync(s.file);
  const a = await readExchange(await sessionFile(`${s.file}#${s.offsets[2]}`, s.root));
  const html = toHtml(sessionTpl(sessionModel(a), () => {}));
  assert.doesNotMatch(JSON.stringify(a) + html, /sk-ant-|FAKE_ONLY_EXAMPLE/);
  assert.match(a.messages[1].text, /I saw \[redacted\], then kept the ordinary note\./);
  assert.equal(a.messages[0].text, ordinary); assert.equal(a.messages.at(-1).text, ordinary);
  assert.match(a.messages.find((m) => m.cited).text, /\[redact/, "redaction starts before the displayed message is clipped");
  assert.equal(a.path, fs.realpathSync(s.file)); assert.match(html, /Copy the session.s path/);
  assert.deepEqual(fs.readFileSync(s.file), original, "the native source and its byte offsets are untouched");
});

test("Show more widens both sides; a byte inside Claude's turn cites that whole turn; a byte mid-line starts at the next line", async () => {
  const s = sessions();
  const more = await readExchange(await sessionFile(`${s.file}#${s.offsets[6]}`, s.root), { more: 1 });
  assert.equal(more.messages.at(-1).text, "Fifth answer");
  assert.equal(more.messages.length, 2 + 1 + 7, "everything this short session has: 2 before, the cited, 7 after");
  const mid = await readExchange(await sessionFile(`${s.file}#${s.offsets[5]}`, s.root));
  assert.deepEqual(mid.messages.find((m) => m.cited)?.text, "First answer\n\nFirst answer, part two");
  const off = await readExchange(await sessionFile(`${s.file}#${s.offsets[6] + 3}`, s.root));
  assert.equal(off.messages.find((m) => m.cited)?.text, "Second answer");
  assert.equal((await readExchange(await sessionFile(`${s.file}#${s.size + 10}`, s.root))).ok, false, "past the end");
});

test("bounded: a session with megabytes around the cited byte reads at most the window, through a file handle", async () => {
  const s = sessions(RECORDS, { filler: 3 * 1024 * 1024 });
  const f = await sessionFile(`${s.file}#${s.offsets[6]}`, s.root);
  assert.ok(s.size > 6 * 1024 * 1024);
  const x = await readExchange(f);
  assert.ok(x.bytesRead <= WINDOW.beforeBytes + WINDOW.afterBytes + 1, `read ${x.bytesRead} bytes`);
  assert.equal(x.messages.find((m) => m.cited)?.text, "Second ask, the cited one", "the cited record is still found");
  const most = await readExchange(f, { more: 99 });
  assert.ok(most.bytesRead <= WINDOW.maxBeforeBytes + WINDOW.maxAfterBytes + 1, "Show more is capped too");
  assert.equal(most.more, false, "and says there's no more to show past the cap");
  assert.match(fs.readFileSync(new URL("../server/places/library.mjs", import.meta.url), "utf8"), /fs\.open\(s\.file, "r"\)/);
  assert.doesNotMatch(fs.readFileSync(new URL("../server/places/library.mjs", import.meta.url), "utf8"), /readFileSync|readFile\(/, "never a whole-file read");
});

test("the path guard: only a .jsonl file whose real path is under the Claude projects folder; ../ and links out are refused", async () => {
  const s = sessions(), outside = tmp("elsewhere-"), secret = path.join(outside, "secret.jsonl");
  fs.writeFileSync(secret, JSON.stringify(you("not yours to read", 0)) + "\n");
  const refused = async (ref) => { const r = await sessionFile(ref, s.root); assert.ok(!("file" in r), `${ref} was opened`); return r; };
  await refused(`${secret}#0`);
  await refused(`-work-site/../../${path.basename(outside)}/secret.jsonl#0`);
  await refused(`${path.join(s.root, "-work-site", "..", "..", path.basename(outside), "secret.jsonl")}#0`);
  fs.symlinkSync(secret, path.join(s.root, "-work-site", "link-out.jsonl"));
  await refused(`${path.join(s.root, "-work-site", "link-out.jsonl")}#0`);
  fs.symlinkSync(outside, path.join(s.root, "dir-out"));
  await refused(`${path.join(s.root, "dir-out", "secret.jsonl")}#0`);
  fs.writeFileSync(path.join(s.root, "-work-site", "notes.txt"), "x\n");
  await refused(`${path.join(s.root, "-work-site", "notes.txt")}#0`);
  fs.mkdirSync(path.join(s.root, "-work-site", "folder.jsonl"));
  await refused(`${path.join(s.root, "-work-site", "folder.jsonl")}#0`);
  // Missing and outside read the same: one message for every refusal, so a refusal never says whether a path exists.
  const gone = await refused(`${path.join(s.root, "-work-site", "gone.jsonl")}#0`), out = await refused(`${secret}#0`), outGone = await refused(`${path.join(outside, "nope.jsonl")}#0`);
  assert.deepEqual([gone, out, outGone], [{ why: NOT_OPENED.why }, { why: NOT_OPENED.why }, { why: NOT_OPENED.why }]);
  // Any ".." is refused before the disk is looked at, even one that would land back inside the folder.
  await refused(`-work-site/../-work-site/a1.jsonl#0`);
  await refused(`${path.join(s.root, "-work-site")}/../-work-site/a1.jsonl#0`);
  await refused(`${s.file}`);
  await refused(`${s.file}#-1`);
  // A link that stays inside, and a path relative to the folder, open.
  fs.symlinkSync(s.file, path.join(s.root, "-work-site", "link-in.jsonl"));
  // A link inside the folder to a file there that isn't a session: refused (the real path must be a .jsonl too).
  fs.writeFileSync(path.join(s.root, "-work-site", "notes.txt"), "not a session\n");
  fs.symlinkSync(path.join(s.root, "-work-site", "notes.txt"), path.join(s.root, "-work-site", "link-txt.jsonl"));
  assert.equal("file" in (await sessionFile(path.join(s.root, "-work-site", "link-txt.jsonl#0"), s.root)), false, "a .jsonl name over another file");
  assert.ok("file" in (await sessionFile(`${path.join(s.root, "-work-site", "link-in.jsonl")}#0`, s.root)));
  assert.ok("file" in (await sessionFile(`-work-site/a1.jsonl#0`, s.root)));
  assert.ok("file" in (await sessionFile(`session:${s.file}#0`, s.root)), "the citation's own session: prefix");
});

async function call(handler, { p, q = "", owner = true, actor = "owner1", method = "GET", viewer = null }) {
  let code = 0, body = null;
  const done = await handler({ method, url: `http://x/api/places/library${p}${q ? `?${q}` : ""}` }, {},
    { path: p, viewer: viewer ?? { owner, machineOwner: owner, actorEntityId: actor }, cfg: { roots: {} }, daemon: { get: async () => ({ status: 503 }), post: async () => ({ status: 503 }) },
      json: (c, b) => { code = c; body = b; }, readBody: async () => "{}" });
  return { done, code, body };
}

test("the session route answers a signed-in non-owner too; no actor or an outside path is still refused", async () => {
  const s = sessions(), handler = createLibrary({ claudeRoot: () => s.root });
  const ref = encodeURIComponent(`${s.file}#${s.offsets[6]}`);
  const no = await call(handler, { p: "/session", q: `ref=${ref}`, owner: false, actor: null });
  assert.equal(no.code, 403); assert.equal(no.body.ok, false);
  assert.equal(no.body.why, "Sign in to this machine first.");
  const yes = await call(handler, { p: "/session", q: `ref=${ref}`, owner: false, actor: "sam" });
  assert.equal(yes.code, 200); assert.equal(yes.body.messages.find((m) => m.cited)?.text, "Second ask, the cited one");
  const bad = await call(handler, { p: "/session", q: `ref=${encodeURIComponent("/etc/passwd#0")}` });
  const gone = await call(handler, { p: "/session", q: `ref=${encodeURIComponent(path.join(s.root, "-work-site", "gone.jsonl") + "#0")}` });
  const junk = await call(handler, { p: "/session", q: "ref=nothing" });
  assert.deepEqual([bad, gone, junk].map((x) => [x.code, x.body.why]), Array(3).fill([NOT_OPENED.status, NOT_OPENED.why]), "one status and one message for every refusal");
  // A signed-in person this machine has no person for (the door admitted their email): the session read needs no actor.
  const guest = await call(handler, { p: "/session", q: `ref=${ref}`, viewer: { owner: true, actorEntityId: null, actorSession: null, admittedEmail: "guest@example.com", actorLocal: false, entityId: null } });
  assert.equal(guest.code, 200, JSON.stringify(guest.body));
  assert.equal((await call(handler, { p: "/elsewhere" })).done, false, "not its route");
});

test("the file read is the file checked: a different file swapped in at that path after the check is refused", async () => {
  const s = sessions(), f = await sessionFile(`${s.file}#${s.offsets[6]}`, s.root);
  assert.ok("file" in f);
  const other = path.join(path.dirname(s.file), "other.jsonl");
  fs.writeFileSync(other, fs.readFileSync(s.file)); fs.renameSync(other, s.file);   // same path and bytes, another file
  const x = await readExchange(f);
  assert.equal(x.ok, false); assert.equal(x.why, NOT_OPENED.why);
  assert.equal((await readExchange(await sessionFile(`${s.file}#${s.offsets[6]}`, s.root))).ok, true, "checked afresh, it opens");
});

// ---- Codex sessions: rollout files under $CODEX_HOME/sessions/YYYY/MM/DD/ open in the same drawer, with the same bounds ----
const cx = (n, type, payload) => ({ timestamp: at(n), type, payload });
const cxYou = (text, n) => cx(n, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }] });
/** Codex's own context as a rollout writes it: a user message whose block is labelled as that context (content_item_kinds). */
const cxContext = (text, kind, n) => cx(n, "response_item", { type: "message", role: "user", content: [{ type: "input_text", text }],
  internal_chat_message_metadata_passthrough: { content_item_kinds: [kind] } });
const cxSaid = (text, n) => cx(n, "response_item", { type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const CODEX_RECORDS = [
  cx(0, "session_meta", { id: "s1", cwd: "/work/app" }),
  cxContext("# AGENTS.md instructions for /work/app\n\n<INSTRUCTIONS>CONTEXT NEVER SHOWS</INSTRUCTIONS>", "agents_md.instructions", 0),
  cxContext("<environment_context>\n  <cwd>/work/app</cwd>\n</environment_context>", "environments.environment_context", 0),
  cx(1, "turn_context", { cwd: "/work/app" }),
  cxYou("Add a dark mode", 1),
  cx(1, "event_msg", { type: "user_message", message: "Add a dark mode" }),
  cx(2, "response_item", { type: "reasoning", summary: [{ type: "summary_text", text: "REASONING NEVER SHOWS" }] }),
  cx(3, "response_item", { type: "function_call", name: "shell", arguments: "{\"command\":\"TOOL CALL NEVER SHOWS\"}", call_id: "c1" }),
  cx(4, "response_item", { type: "function_call_output", call_id: "c1", output: "TOOL OUTPUT NEVER SHOWS" }),
  cxSaid("Dark mode is on the settings page.", 5),
  cx(5, "event_msg", { type: "agent_message", message: "Dark mode is on the settings page." }),
  cxSaid("I also kept the light theme as the default.", 6),
  cxYou("Make it follow the system", 7),
  cxSaid("It follows the system setting now.", 8),
];
/** A Codex sessions folder with one rollout file in its dated layout; each record's byte offset. */
function codexSessionsDir(records = CODEX_RECORDS) {
  const root = tmp("codex-sessions-"), day = path.join(root, "2026", "12", "09"); fs.mkdirSync(day, { recursive: true });
  const file = path.join(day, "rollout-2026-12-09T10-00-00-0001.jsonl"), offsets = []; let text = "";
  for (const r of records) { offsets.push(Buffer.byteLength(text)); text += JSON.stringify(r) + "\n"; }
  fs.writeFileSync(file, text);
  return { root, file, offsets, size: Buffer.byteLength(text) };
}

test("a Codex session opens: the person's words and Codex's, never its context, reasoning, tool calls or repeated events", async () => {
  const c = codexSessionsDir(), claude = sessions();
  const f = await sessionFile(`${c.file}#${c.offsets[4]}`, claude.root, c.root);
  assert.ok("file" in f, f.why); assert.equal(f.kind, "codex");
  const x = await readExchange(f);
  assert.equal(x.ok, true); assert.equal(x.runtime, "codex");
  assert.deepEqual(x.messages.map((m) => [m.who, m.text, !!m.cited]), [
    ["you", "Add a dark mode", true],
    ["codex", "Dark mode is on the settings page.\n\nI also kept the light theme as the default.", false],
    ["you", "Make it follow the system", false], ["codex", "It follows the system setting now.", false]]);
  assert.equal(x.folder, "/work/app");
  assert.equal(x.at, at(1));
  const all = JSON.stringify(x);
  for (const never of ["CONTEXT NEVER", "environment_context", "REASONING", "TOOL CALL", "TOOL OUTPUT"]) assert.ok(!all.includes(never), never);
  // Its dated place relative to the Codex folder opens too; the drawer names Codex, not Claude.
  assert.ok("file" in (await sessionFile(`2026/12/09/${path.basename(c.file)}#0`, claude.root, c.root)));
  const v = sessionModel(x);
  assert.deepEqual(v.messages.map((m) => m.who), ["You", "Codex", "You", "Codex"]);
  assert.match(toHtml(sessionTpl(sessionModel({ ...x, messages: [] }), () => {})), /from you or Codex/);
});

test("the Codex path guard: only a rollout file in its dated layout, by real path under the Codex folder; ../ and links out refused", async () => {
  const c = codexSessionsDir(), claude = sessions(), outside = tmp("elsewhere-");
  const refused = async (ref) => { const r = await sessionFile(ref, claude.root, c.root); assert.ok(!("file" in r), `${ref} was opened`); assert.deepEqual(r, { why: NOT_OPENED.why }); };
  await refused(`2026/12/09/../../../${path.basename(outside)}/rollout-x.jsonl#0`);
  await refused(`${path.join(c.root, "2026", "12", "09", "..", "..", "..", "..", path.basename(outside), "rollout-x.jsonl")}#0`);
  const secret = path.join(outside, "rollout-secret.jsonl"); fs.writeFileSync(secret, JSON.stringify(cxYou("not yours to read", 0)) + "\n");
  await refused(`${secret}#0`);
  fs.symlinkSync(secret, path.join(c.root, "2026", "12", "09", "rollout-link-out.jsonl"));
  await refused(`${path.join(c.root, "2026", "12", "09", "rollout-link-out.jsonl")}#0`);
  fs.writeFileSync(path.join(c.root, "notes.jsonl"), "{}\n");   // not a rollout file, not in the dated layout
  await refused(`${path.join(c.root, "notes.jsonl")}#0`);
  fs.writeFileSync(path.join(c.root, "2026", "12", "09", "other.jsonl"), "{}\n");
  await refused(`${path.join(c.root, "2026", "12", "09", "other.jsonl")}#0`);
  // And the HTTP route answers it the same way, with the one refusal for everything outside.
  const handler = createLibrary({ claudeRoot: () => claude.root, codexRoot: () => c.root });
  const ok = await call(handler, { p: "/session", q: `ref=${encodeURIComponent(`${c.file}#${c.offsets[4]}`)}` });
  assert.equal(ok.code, 200); assert.equal(ok.body.messages.find((m) => m.cited)?.text, "Add a dark mode");
  const no = await call(handler, { p: "/session", q: `ref=${encodeURIComponent(`${secret}#0`)}` });
  assert.deepEqual([no.code, no.body.why], [NOT_OPENED.status, NOT_OPENED.why]);
});

test("a Claude session reads exactly as before with a Codex folder beside it", async () => {
  const c = codexSessionsDir(), s = sessions();
  const withCodex = await readExchange(await sessionFile(`${s.file}#${s.offsets[6]}`, s.root, c.root));
  const alone = await readExchange(await sessionFile(`${s.file}#${s.offsets[6]}`, s.root, ""));
  assert.deepEqual(withCodex, alone);
  assert.equal(withCodex.runtime, undefined);
  assert.equal(withCodex.messages.find((m) => m.cited)?.text, "Second ask, the cited one");
  assert.deepEqual(sessionModel(withCodex).messages.map((m) => m.who).slice(0, 2), ["You", "Claude"]);
});

// Codex can send its context and the person's own words as blocks of one user message: only the context's blocks are left out (labelled
// by the record, or starting as the context does), so the person's words still show.
test("a Codex user message with Codex's context and the person's words keeps their words, block by block", () => {
  const msg = (content, kinds) => ({ timestamp: at(0), type: "response_item", payload: { type: "message", role: "user", content,
    ...(kinds ? { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } } : {}) } });
  const block = (text) => ({ type: "input_text", text });
  const env = block("<environment_context>\n  <cwd>/work/app</cwd>\n</environment_context>"), agents = block("# AGENTS.md instructions for /work/app\n\nCONTEXT");
  assert.equal(codexHumanText(msg([agents, env, block("Add a dark mode")], ["agents_md.instructions", "environments.environment_context", "user_input"])), "Add a dark mode", "by its labels");
  assert.equal(codexHumanText(msg([agents, env, block("Add a dark mode")])), `${agents.text}\n${env.text}\nAdd a dark mode`, "no labels: its origin isn't shown, so all of it is kept (Core's rule)");
  assert.equal(codexHumanText(msg([block("PROJECT NOTES"), block("Add a dark mode")], ["agents_md.instructions", "user_input"])), "Add a dark mode", "by its label");
  assert.equal(codexHumanText(msg([agents, env], ["agents_md.instructions", "environments.environment_context"])), null, "only labelled context: nothing");
  assert.equal(codexHumanText(msg([block("Add a dark mode"), block("and keep light as default")])), "Add a dark mode\nand keep light as default");
  assert.equal(codexHumanText(msg([env, block("From: a@b\nTo: c@d\nwork")], ["environments.environment_context", "user_input"])), null, "OpenRig's delivery, after labelled context, still never shows");
  // A person's own block that quotes Codex's tags is theirs: kept where the label says so, and where an unlabelled record has it after their words.
  const quote = "Why does my <environment_context> block show twice?";
  assert.equal(codexHumanText(msg([block(quote)], ["user_input"])), quote, "labelled theirs: kept, even starting with the tag");
  assert.equal(codexHumanText(msg([block("Look at this:"), block("<environment_context>\n  <cwd>/x</cwd>\n</environment_context>")])),
    "Look at this:\n<environment_context>\n  <cwd>/x</cwd>\n</environment_context>", "unlabelled, after their words: kept");
  assert.equal(codexHumanText(msg([block(quote)])), quote, "unlabelled, starting with the tag: kept");
  assert.equal(codexHumanText(msg([block(quote)], ["environments.environment_context", "user_input"])), quote, "labels that don't match the blocks show no origin: kept");
});

// A Codex session's folder is where its session_meta or a turn_context says, never another record's cwd (a tool call's, say).
test("a Codex session's folder comes from its session_meta or turn_context only", async () => {
  const records = [
    cx(0, "response_item", { type: "function_call_output", call_id: "c0", output: "x", cwd: "/elsewhere/tool" }),
    cxYou("Add a dark mode", 1),
    cx(1, "turn_context", { cwd: "/work/app" }),
    cxSaid("Done.", 2),
  ];
  const c = codexSessionsDir(records), claude = sessions();
  const x = await readExchange(await sessionFile(`${c.file}#${c.offsets[1]}`, claude.root, c.root));
  assert.equal(x.ok, true); assert.equal(x.folder, "/work/app");
  const none = codexSessionsDir([records[0], records[1], records[3]]);
  assert.equal((await readExchange(await sessionFile(`${none.file}#${none.offsets[1]}`, claude.root, none.root))).folder, null, "no session_meta or turn_context: no folder");
});

// A cited reply whose session moved to another folder at the next turn: its drawer named the later turn's folder (that turn's
// turn_context came first in the read forward from the cited byte). The cited turn's own folder is the nearest record at or before it,
// or one later within the cited turn itself (Codex writes a turn's turn_context after the person's message).
test("a Codex drawer names the cited turn's folder, not a later turn's", async () => {
  const records = [
    cx(0, "session_meta", { cwd: "/work/a" }),
    cxYou("Add a dark mode", 1),
    cx(1, "turn_context", { cwd: "/work/a" }),
    cxSaid("Done in A.", 2),
    cxYou("Now the other project", 3),
    cx(3, "turn_context", { cwd: "/work/b" }),
    cxSaid("Done in B.", 4),
  ];
  const c = codexSessionsDir(records), claude = sessions();
  const read = async (i) => readExchange(await sessionFile(`${c.file}#${c.offsets[i]}`, claude.root, c.root));
  assert.equal((await read(3)).folder, "/work/a", "the reply in A: A, though B's turn_context follows in the read");
  assert.equal((await read(1)).folder, "/work/a", "the person's message in A");
  assert.equal((await read(4)).folder, "/work/b", "the message that starts B's turn: its own turn_context, just after it");
  assert.equal((await read(6)).folder, "/work/b", "the reply in B");
});

// An image the person sent alone shows no words, and it's still their turn: the next turn's folder never names the cited one's, and the
// replies either side of it stay two messages (review: the forward folder search and the fold looked only for words).
test("a Codex image-only prompt still ends the cited turn: its folder stays the cited turn's, and the replies around it don't join", async () => {
  const imageOnly = (n) => ({ timestamp: at(n), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] } });
  const records = [
    cx(0, "session_meta", { cwd: "/work/a" }),
    cxYou("Add a dark mode", 1),
    cx(1, "turn_context", { cwd: "/work/a" }),
    cxSaid("Done in A.", 2),
    imageOnly(3),
    cx(3, "turn_context", { cwd: "/work/b" }),
    cxSaid("Done in B.", 4),
  ];
  const c = codexSessionsDir(records), claude = sessions();
  const x = await readExchange(await sessionFile(`${c.file}#${c.offsets[3]}`, claude.root, c.root));
  assert.equal(x.folder, "/work/a", "the reply in A: A, though B's turn_context follows the image");
  assert.deepEqual(x.messages.map((m) => [m.who, m.text, !!m.cited]), [["you", "Add a dark mode", false], ["codex", "Done in A.", true], ["codex", "Done in B.", false]],
    "two replies, never one: the image's turn sits between them, showing nothing");
  // Citing the later reply: the image's turn is in the read before the cited byte, and the two reads' replies still stay apart.
  const y = await readExchange(await sessionFile(`${c.file}#${c.offsets[6]}`, claude.root, c.root));
  assert.equal(y.folder, "/work/b", "the reply in B: B");
  assert.deepEqual(y.messages.map((m) => [m.who, m.text, !!m.cited]), [["you", "Add a dark mode", false], ["codex", "Done in A.", false], ["codex", "Done in B.", true]],
    "only B is cited, and A stays its own message");
  // Citing the image's own record: the read after it starts with that turn, and nothing before it joins what follows.
  const z = await readExchange(await sessionFile(`${c.file}#${c.offsets[4]}`, claude.root, c.root));
  assert.deepEqual(z.messages.map((m) => [m.who, m.text]), [["you", "Add a dark mode"], ["codex", "Done in A."], ["codex", "Done in B."]]);
});

// An image beside a text block that's only whitespace showed no words and wasn't a turn either (its text " " read as words), so the
// replies on either side of it merged into one. Whitespace is no words: it's an image-only turn.
test("control: a Codex image beside whitespace-only text is still the person's turn: the replies around it stay apart", async () => {
  const imageBlank = (n) => ({ timestamp: at(n), type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "  \n " }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] } });
  const records = [
    cx(0, "session_meta", { cwd: "/work/a" }),
    cxYou("Add a dark mode", 1),
    cx(1, "turn_context", { cwd: "/work/a" }),
    cxSaid("Done in A.", 2),
    imageBlank(3),
    cx(3, "turn_context", { cwd: "/work/b" }),
    cxSaid("Done in B.", 4),
  ];
  const c = codexSessionsDir(records), claude = sessions();
  const x = await readExchange(await sessionFile(`${c.file}#${c.offsets[3]}`, claude.root, c.root));
  assert.deepEqual(x.messages.map((m) => [m.who, m.text, !!m.cited]), [["you", "Add a dark mode", false], ["codex", "Done in A.", true], ["codex", "Done in B.", false]],
    "two replies, never one");
  assert.equal(x.folder, "/work/a");
});

// A Codex prompt with an image and words was left out of the drawer entirely (only an all-text message was read): the replies either
// side merged into one, and a cited prompt marked the next reply. Its words are kept; the image isn't shown.
test("a Codex prompt with an image keeps the person's words; one with only an image shows nothing", async () => {
  const mixed = (kinds) => ({ timestamp: at(1), type: "response_item", payload: { type: "message", role: "user",
    content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }, { type: "input_text", text: "Make it look like this" }],
    ...(kinds ? { internal_chat_message_metadata_passthrough: { content_item_kinds: kinds } } : {}) } });
  assert.equal(codexHumanText(mixed()), "Make it look like this");
  assert.equal(codexHumanText(mixed(["user_input", "user_input"])), "Make it look like this", "labelled, one label per block");
  assert.equal(codexHumanText({ ...mixed(), payload: { ...mixed().payload, content: [{ type: "input_image", image_url: "x" }] } }), null, "only an image: no words to show");
  const records = [cx(0, "session_meta", { cwd: "/work/a" }), cxSaid("Send me a picture.", 0), mixed(), cxSaid("Got it.", 2)];
  const c = codexSessionsDir(records), claude = sessions();
  const x = await readExchange(await sessionFile(`${c.file}#${c.offsets[2]}`, claude.root, c.root));
  assert.deepEqual(x.messages.map((m) => [m.who, m.text, !!m.cited]), [["codex", "Send me a picture.", false], ["you", "Make it look like this", true], ["codex", "Got it.", false]]);
});
