// After the Operator's first pass has read every session, Work said nothing about what it read. The library home now says it in one
// line: "From this computer: 48 Claude Code and 12 Codex sessions", from SOURCES.md's per-app
// Status line, which the intake writes. A zero part is left out; nothing is said while reading, before it starts, or when the per-app
// line isn't there. Invented values.
import test from "node:test";
import assert from "node:assert/strict";
import { sourcesStatus } from "../server/places/lib/planproof.mjs";
import { fromWords, fromTpl, LWORDS } from "../web/places/work/library.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const md = (...lines) => `# Sources read\n\n## Status\n\n${lines.join("\n")}\nUpdated Dec 22, 2026, 18:00 UTC.\n`;

test("the per-app line: both apps' read counts, a missing Codex as 0, and nothing when it doesn't name both", () => {
  assert.deepEqual(sourcesStatus(md("60 of 60 sessions read; 4 skipped (OpenRig's own).", "Claude Code: 48 of 48 read. Codex: 12 of 12 read.")).apps, { claude: 48, codex: 12 });
  assert.deepEqual(sourcesStatus(md("48 of 48 sessions read; 0 skipped.", "Claude Code: 48 of 48 read. No Codex sessions found on this computer.")).apps, { claude: 48, codex: 0 });
  assert.equal(sourcesStatus(md("48 of 48 sessions read.")).apps, undefined, "an older Status with one line");
  assert.equal(sourcesStatus(md("1,204 of 1,204 sessions read.", "Claude Code: 1,200 of 1,200 read. Codex: 4 of 4 read.")).apps.claude, 1200);
});

test("the line once everything is read, and only then", () => {
  const done = sourcesStatus(md("60 of 60 sessions read; 4 skipped.", "Claude Code: 48 of 48 read. Codex: 12 of 12 read."));
  assert.equal(fromWords(done), "From this computer: 48 Claude Code and 12 Codex sessions");
  assert.equal(fromWords({ ...done, apps: { claude: 48, codex: 0 } }), "From this computer: 48 Claude Code sessions");
  assert.equal(fromWords({ ...done, apps: { claude: 0, codex: 1 } }), "From this computer: 1 Codex session");
  assert.equal(fromWords({ ...done, apps: { claude: 0, codex: 0 } }), "", "nothing read: no line");
  assert.equal(fromWords(sourcesStatus(md("12 of 60 sessions read.", "Claude Code: 10 of 48 read. Codex: 2 of 12 read."))), "", "still reading: the progress line says it");
  assert.equal(fromWords(sourcesStatus(md("Not started."))), "");
  assert.equal(fromWords(null), "");
  assert.match(toHtml(fromTpl(done)), /data-first-pass[^>]*>From this computer: 48 Claude Code and 12 Codex sessions</);
  assert.doesNotMatch(LWORDS.fromComputer(3, 4), /chats|reads your/i, "never 'reads your chats'");
});
