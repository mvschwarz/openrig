// Studio makes sure the daily needs-notes reminder is registered (Core's skill does the registering, once), and the config can turn it off.
import test from "node:test";
import assert from "node:assert/strict";
import { findNotesSkill, needsNotesReminder } from "../server/needs-notes-reminder.mjs";

test("the skill: Core's plugin dir first, else OPENRIG_HOME's plugin copy; none when neither has it", () => {
  const have = new Set(["/core/skills/needs-notes/scripts/needs-notes.mjs", "/home/pat/.openrig/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs"]);
  const exists = (f) => have.has(f);
  assert.equal(findNotesSkill({ OPENRIG_CORE_PLUGIN_DIR: "/core" }, exists, "/home/pat"), "/core/skills/needs-notes/scripts/needs-notes.mjs");
  assert.equal(findNotesSkill({}, exists, "/home/pat"), "/home/pat/.openrig/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs");
  assert.equal(findNotesSkill({ OPENRIG_CORE_PLUGIN_DIR: "relative" }, exists, "/home/pat"), "/home/pat/.openrig/plugins/openrig-core/skills/needs-notes/scripts/needs-notes.mjs");
  assert.equal(findNotesSkill({ OPENRIG_HOME: "/elsewhere" }, exists, "/home/pat"), null);
});

test("registers through the skill's own setup, as Studio; says when it was already there, or why not", async () => {
  const calls = [];
  const skill = async (file, args) => { calls.push([file, ...args]); return { code: 0, out: JSON.stringify({ ok: true, jobId: "job-1", target: "operator-agent@kernel" }), err: "" }; };
  const r = needsNotesReminder({ skill, findSkill: () => "/s/needs-notes.mjs" });
  assert.deepEqual(await r.check(), { state: "registered", jobId: "job-1" });
  assert.deepEqual(calls, [["/s/needs-notes.mjs", "setup", "--register", "--registered-by", "openrig-studio", "--json", "--unless-stopped"]]);
  const off = needsNotesReminder({ skill: async () => ({ code: 0, out: JSON.stringify({ ok: true, optedOut: true, jobId: "job-7" }), err: "" }), findSkill: () => "/s/x.mjs" });
  assert.deepEqual(await off.check(), { state: "opted-out", jobId: "job-7" }, "a reminder a person stopped stays off, and Studio stops asking");
  const again = needsNotesReminder({ skill: async () => ({ code: 0, out: JSON.stringify({ ok: true, existing: true, jobId: "job-1" }), err: "" }), findSkill: () => "/s/x.mjs" });
  assert.equal((await again.check()).state, "present");
  const lines = [];
  const bad = needsNotesReminder({ skill: async () => ({ code: 1, out: JSON.stringify({ ok: false, why: "watchdog refused" }), err: "" }), findSkill: () => "/s/x.mjs", log: (l) => lines.push(l) });
  assert.deepEqual(await bad.check(), { state: "failed", why: "watchdog refused" }); assert.deepEqual(lines, ["needs-notes reminder: watchdog refused"]);
  assert.equal((await needsNotesReminder({ findSkill: () => null }).check()).state, "no-skill");
});

test("needsNotes: false turns it off: nothing runs, at start or on a check", async () => {
  let ran = 0;
  const r = needsNotesReminder({ cfg: { needsNotes: false }, skill: async () => { ran++; return { code: 0, out: "{}", err: "" }; }, findSkill: () => "/s/x.mjs" });
  r.start(); assert.equal((await r.check()).state, "off"); r.stop();
  assert.equal(ran, 0);
});

test("the host starts it with the listening server, stops it on close, and passes needsNotes: false through from the config", async () => {
  const fs = await import("node:fs");
  const src = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(src, /handler\.needsNotify\.start\(\); handler\.notesReminder\.start\(\);/);
  assert.match(src, /notesReminder\.stop\(\); \};/);
  assert.match(src, /\.\.\.\(c\.needsNotes === false \? \{ needsNotes: false \} : \{\}\),/);
});
