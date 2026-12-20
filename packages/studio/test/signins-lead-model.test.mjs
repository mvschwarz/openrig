// Opus stays the Hosted Claude lead's default, and the person is told before they
// sign Claude in: Sign-ins' Claude card names the lead's actual model (Core's, read the way About reads it) and that it uses their own Claude
// plan. openrig.ai's Add machines says the same before Checkout, by the same naming rule.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const SRC = fs.readFileSync(new URL("../web/places/accounts/index.mjs", import.meta.url), "utf8");
const seat = (id, app, about = {}) => ({ id, name: id.split("@")[0], app, state: "running", about: { thisMachine: true, runtime: app, ...about } });

test("modelName: a Claude model id as a person reads it (the Cloud page's rule), an unknown id as it is", async () => {
  const { modelName } = await import("../web/places/accounts/index.mjs");
  assert.equal(modelName("opus"), "Opus"); assert.equal(modelName("claude-sonnet-5-5"), "Sonnet 5.5"); assert.equal(modelName("claude-opus-5-5"), "Opus 5.5");
  assert.equal(modelName("claude-3-5-haiku-20241022"), "Haiku 3.5"); assert.equal(modelName("my-model"), "my-model"); assert.equal(modelName(null), "");
});

test("leadModelLine: the lead's own model (About's read: about.model, else the observed one), its name, and whose plan; nothing guessed", async () => {
  const { leadModelLine } = await import("../web/places/accounts/index.mjs");
  const lead = seat("workshop-lead@hosted", "claude-code", { model: "opus" }), builder = seat("builder@hosted", "claude-code", { model: "sonnet" });
  assert.equal(leadModelLine({ agents: [builder, lead] }, "workshop-lead@hosted"), "workshop-lead runs on Claude Opus and uses your Claude plan's allowance.");
  assert.equal(leadModelLine({ agents: [seat("workshop-lead@hosted", "claude-code", { modelObservation: { model: "claude-sonnet-5-5" } })] }, "workshop-lead@hosted"),
    "workshop-lead runs on Claude Sonnet 5.5 and uses your Claude plan's allowance.", "the observed model when the node names none");
  // A viewer the page isn't told the lead for: the lead is the agent with its network binding (host.mjs aboutOf gives it only to the lead).
  assert.match(leadModelLine({ agents: [builder, seat("workshop-lead@hosted", "claude-code", { model: "opus", network: { name: "Team" } })] }, null), /^workshop-lead runs on Claude Opus/);
  assert.equal(leadModelLine({ agents: [seat("workshop-lead@hosted", "codex", { model: "" })] }, "workshop-lead@hosted"), "", "a Codex lead: not this card's");
  assert.equal(leadModelLine({ agents: [seat("workshop-lead@hosted", "claude-code")] }, "workshop-lead@hosted"), "", "no model known: nothing guessed");
  assert.equal(leadModelLine({ ok: false }, "workshop-lead@hosted"), ""); assert.equal(leadModelLine({ agents: [builder] }, null), "", "no lead here");
});

test("the line shows on the Claude card only before Claude is signed in, from the roster and the Studio's lead", () => {
  assert.match(SRC, /const modelLine = cur\.signedIn \? "" : leadModelLine\(d\.roster, ctx\.lead\);/);
  assert.match(SRC, /\$\{modelLine \? html`<p class="or-hint" data-lead-model>\$\{modelLine\}<\/p>` : nothing\}\$\{body\}/);
  // About reads the model the same way (agent-page.mjs), so the two agree.
  const about = fs.readFileSync(new URL("../web/places/agents/agent-page.mjs", import.meta.url), "utf8");
  assert.match(about, /model = ab\.model \|\| ab\.modelObservation\?\.model \|\| ""/);
});
