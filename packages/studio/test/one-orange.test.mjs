// One orange at a time, and one way to draw a state or an action (a design pass over a Hosted buyer's first screens). A lead that isn't signed
// in to Claude had its orange on Say hello and Send, both of which fail, and its chip said "Waiting at a prompt"; an asking card had two
// oranges and a seven-line command on a phone; the empty Press showed filters over nothing; Needs you drew its actions two ways.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { askCardTpl, needsSignIn } from "../web/places/agents/agent-page.mjs";
import { toItem } from "../server/places/lib/items.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const AGENTS = fs.readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
const HOME = fs.readFileSync(new URL("../web/places/home/index.mjs", import.meta.url), "utf8");
const NEEDS = fs.readFileSync(new URL("../web/places/needs/index.mjs", import.meta.url), "utf8");
const ctx = { href: (t) => (t.agent ? `/agents/${t.agent}?tab=${t.tab}` : t.needs ? "/needs" : "/") };

test("a lead waiting for its sign-in: Say hello and Send are quiet; the head's Sign in is the one orange", () => {
  assert.equal(needsSignIn({ signinNeeded: "claude" }), true);
  assert.equal(needsSignIn({ about: { signinNeeded: "codex" } }), true);
  assert.equal(needsSignIn({ about: { activity: "needs-input" } }), false, "a prompt isn't a sign-in");
  assert.equal(AGENTS.split('class=${needsSignIn(a) ? "btn sm" : "btn pri sm"} type="button" data-say-hello').length - 1, 2, "both Say hello cards");
  assert.ok(AGENTS.includes('if (v2) form.querySelector("button[type=submit]").classList.toggle("primary", !needsSignIn(a) && !opts.asks?.items?.some((/** @type {any} */ x) => !x.done));'),
    "Send is quiet while a sign-in is needed or a card in the thread still asks (an answered card doesn't)");
});

test("an asking card's command reads in mono at the meta size, clamped to three lines with Show all; a short one isn't clamped", () => {
  const row = (cmd) => ({ qitemId: "qitem-permission-abc12345", sourceSession: "dev-build@starter", destinationSession: "owner@external", state: "pending",
    tags: ["runner-permission"], summary: `Permission: dev-build@starter asks to Bash: ${cmd}`, humanIntent: "decision", decisionRevision: "dr-1",
    humanQuestions: [{ id: "permission", question: `Allow dev-build@starter to Bash: ${cmd}?`, options: [{ id: "allow", label: "Allow once" }, { id: "deny", label: "Deny" }] }], tsCreated: "2026-12-10T01:00:00Z" });
  const a = { id: "dev-build@starter", capabilities: { terminal: true }, about: {} };
  const long = toHtml(askCardTpl(toItem(row("npm run build && " + "node scripts/check.mjs --all ".repeat(8)), { who: {} }), a, ctx));
  assert.match(long, /<b class="v2a-asktitle">dev-build asks to run:<\/b><code class="v2a-askcmd v2a-clamp" data-ask-cmd>npm run build/);
  assert.match(long, /data-ask-all[^>]*>Show all<\/button>/);
  const short = toHtml(askCardTpl(toItem(row("npm test"), { who: {} }), a, ctx));
  assert.match(short, /<code class="v2a-askcmd" data-ask-cmd>npm test<\/code>/); assert.doesNotMatch(short, /data-ask-all/);
});

test("the empty Press has no filters until there's something to filter; Needs you's actions are one small button", () => {
  assert.ok(HOME.includes("const bar = p?.empty && !finding(route) ? nothing : findBarTpl("), "no Kind · Workstream · Author over an empty Press");
  assert.ok(NEEDS.includes('const go = a ? html`<a class="or-btn small primary" data-recovery-go href='));
  assert.ok(NEEDS.includes('<button class="or-btn small" type="button" data-layer="later" data-id=${keyOf(i)}>Later</button>'));
  assert.doesNotMatch(NEEDS, /class="btn sm" data-recovery-go|class="btn ghost sm" type="button" data-layer/);
});

// The asking card's command came from Core's summary, cut at 200 characters, so the clamp never engaged and the person couldn't
// see the whole command they were approving. The body's exact action is the whole command; the list's title keeps the short form.
test("a cut command is made whole from the body's exact action; the header's state is at the meta size", () => {
  const cmd = "find . -name \"*.md\" -exec wc -c {} + | sort -n | tail -5 && du -sh . && " + "echo done ".repeat(20);
  const body = ["dev-build@starter's Claude Code is waiting at its own permission prompt for one tool call.", "", "- **Tool:** Bash", "- **The exact action:**", "", "```", cmd, "```", "", "Shown as Claude Code gave it."].join("\n");
  const row = (summaryCmd, b = body) => ({ qitemId: "qitem-permission-x1234567", tags: ["runner-permission"], summary: `Permission: dev-build@starter asks to Bash: ${summaryCmd}`, body: b, state: "pending", sourceSession: "dev-build@starter", destinationSession: "o@external" });
  const it = toItem(row(cmd.slice(0, 150) + "…"), { who: {} });
  assert.equal(it.permission.command, cmd, "the whole command");
  assert.match(it.title, /…$/, "the list's title keeps the short form");
  assert.equal(toItem(row("npm test", body), { who: {} }).permission.command, "npm test", "not cut: as it is");
  assert.equal(toItem(row("rm -rf …", body), { who: {} }).permission.command, "rm -rf …", "a body that doesn't start with the shown part isn't used");
  assert.equal(toItem(row(cmd.slice(0, 150) + "…", "no block here"), { who: {} }).permission.command, cmd.slice(0, 150) + "…", "no exact action: as it is");
  const css = fs.readFileSync(new URL("../web/shell/studio.css", import.meta.url), "utf8");
  // The header's state is the kit's mono chip again: the title no longer restyles it to sans.
  assert.ok(!css.includes(".v2a-title .v2a-chip{font:"), "no sans override on the header chip");
  // The agent chip is the kit's alone (kit 1.23.1 outranks the shell's mono chip): no stopgap of the shell's.
  assert.ok(!css.includes(".or-agent-chip"), "no agent-chip rule in the shell");
});
