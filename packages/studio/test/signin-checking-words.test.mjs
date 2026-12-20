// While the host checks a sign-in it just acted on (about.signinChecking), every place that would say
// "stopped working" or "isn't signed in" says "Checking Claude's sign-in on <machine>…", with no Sign in; Needs you and Work's held notice,
// which ask the person to act, leave it out.
import test from "node:test";
import assert from "node:assert/strict";
import { checkingLine, recoveryOf } from "../web/places/agents/recovery.mjs";
import { stateChip, needsSignIn, signinChecking } from "../web/places/agents/agent-page.mjs";
import { agentsOf } from "../web/places/work/list.mjs";
import { conditionsOf } from "../server/places/recovery.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";

const toHtml = (t) => { const walk = (v) => v == null || v === false ? "" : Array.isArray(v) ? v.map(walk).join("") : typeof v === "object" && Array.isArray(v.strings) ? v.strings.map((s, i) => s + (i < v.values.length ? walk(v.values[i]) : "")).join("") : String(v); return walk(t); };
const lead = (about) => ({ id: "workshop-lead@hosted", name: "workshop-lead", app: "claude-code", state: "running", rig: "hosted", about: { thisMachine: true, ...about } });
const checking = lead({ signinNeeded: "claude", signinLost: false, signinChecking: true });
const lost = lead({ signinNeeded: "claude", signinLost: true });

test("the words, and who asks the person to sign in", () => {
  assert.equal(checkingLine("claude", "General team"), "Checking Claude's sign-in on General team…");
  assert.equal(checkingLine("codex"), "Checking Codex's sign-in…");
  assert.deepEqual(recoveryOf(checking), { reason: "signin", provider: "claude", lost: false, checking: true });
  assert.equal(needsSignIn(checking), false, "no Sign in while checking"); assert.equal(signinChecking(checking), "claude");
  assert.equal(needsSignIn(lost), true); assert.equal(signinChecking(lost), null);
});

test("the header chip says it, plain (no amber); a lost sign-in keeps Needs a sign-in", () => {
  const h = toHtml(stateChip(checking));
  assert.match(h, /data-true-state=.?signin-checking/); assert.match(h, /Checking Claude's sign-in…/); assert.doesNotMatch(h, /\bwarn\b|Needs a sign-in/);
  assert.match(toHtml(stateChip(lost)), /Needs a sign-in/);
});

test("the card says it with its machine; Work holds nothing; Needs you has no card for it", async () => {
  const m = buildModel({ hereName: "General team", agents: [checking] });
  const row = m.rows.find((r) => r.id === checking.id);
  assert.equal(row.says, "Checking Claude's sign-in on General team…");
  assert.equal(agentsOf({ agents: [checking] }).get(checking.id).held, null, "Work's held notice: nothing to do");
  assert.ok(agentsOf({ agents: [lost] }).get(lost.id).held, "a lost sign-in is still held");
  const cards = await conditionsOf({ here: { name: "General team", agents: [checking] } });
  assert.equal(cards.filter((c) => c.kind === "signin").length, 0, "no Needs you card while checking");
  const lostCards = await conditionsOf({ here: { name: "General team", agents: [lost] } });
  assert.equal(lostCards.filter((c) => c.kind === "signin").length, 1);
});

test("the agent page's hint, a paired seat's hint and Sign-ins' held line say it, with no Sign in link", async () => {
  const fs = await import("node:fs"), read = (p) => fs.readFileSync(new URL(`../web/places/${p}`, import.meta.url), "utf8");
  assert.ok(read("agents/index.mjs").includes("need && a.about?.signinChecking === true ? html`<p class=\"v2a-note\" role=\"status\" data-signin-hint data-signin-checking>${checkingLine(need, hereName(ctx))}</p>`"));
  assert.ok(read("agents/machines.mjs").includes("data-signin-checking style=\"padding:0 24px\">${checkingLine(a.signinNeeded, name)}</p>"));
  assert.ok(read("accounts/index.mjs").includes("h.checking?.length ? say({ text: W.checking(p, hereName(ctx)), asIs: true }) : nothing}"));
});
