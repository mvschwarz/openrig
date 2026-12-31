// One name per team in Agents: a rig whose spec names its team (Core's node rigLabel, which the host gives each agent as rigLabel) reads
// by that name in the tree, the cards, the location's line and the first action, never by its rig name. The agents go through the real
// model (locations.mjs buildModel), which rebuilds each row from its own field list: a hand-made row carrying the agent passed while the
// page still said "starter".
import test from "node:test";
import assert from "node:assert/strict";
import { buildModel, LWORDS, teamsOf } from "../web/places/agents/locations.mjs";
import { rigName, cardMeta, firstAction } from "../web/places/agents/views.mjs";
import { rigSections } from "../web/places/agents/wall.mjs";

// As GET /api/studio/agents answers them (host.mjs: name from the node's label, rigLabel from its rigLabel).
const agent = (id, name, app, extra = {}) => ({ id, seat: id, name, seatName: id.split("@")[0], rig: "starter", pod: "dev", app, state: "running", available: true,
  capabilities: { conversation: true, terminal: true }, rigLabel: "Build and check", about: { activity: "idle", lastActivity: new Date().toISOString() }, ...extra });
const agents = [agent("dev-build@starter", "Builder", "claude-code"), agent("dev-review@starter", "Checker", "codex")];

test("the model's rows carry the team's name, and every place Agents names the team reads it", () => {
  const model = buildModel({ hereName: "Office server", agents });
  const here = model.locations[0];
  assert.deepEqual(model.rows.map((r) => [r.name, r.rigLabel ?? null]), [["Builder", "Build and check"], ["Checker", "Build and check"]]);
  assert.equal(rigName("starter", here), "Build and check", "the tree's team row and the pinned agent's line");
  assert.equal(cardMeta(model.rows[0], "Office server").includes("Build and check"), true, cardMeta(model.rows[0], "Office server"));
  assert.equal(cardMeta(model.rows[0], "Office server").includes("starter"), false);
  assert.deepEqual(teamsOf(here.rows), ["Build and check"], "the location's line: '2 agents · Build and check'");
  const fa = firstAction(model, "dev-build@starter");
  assert.equal(LWORDS.talkTo(fa.name, fa.team, fa.rig), "Talk to Builder, your Build and check team's lead →", "a team's own name, not 'the starter rig'");
});

test("a rig with no spec name reads by its team's name (a launch team's, else its rig); the kernel always by its one name", () => {
  const plain = agents.map((a) => { const { rigLabel, ...rest } = a; return rest; });
  const model = buildModel({ hereName: "Office server", agents: plain });
  assert.equal(rigName("starter", model.locations[0]), "Starter team");
  assert.deepEqual(teamsOf(model.locations[0].rows), ["Starter team"]);
  const fa = firstAction(model, "dev-build@starter");
  assert.equal(LWORDS.talkTo(fa.name, fa.team, fa.rig), "Talk to Builder, the Starter team's lead →");
  const kernel = buildModel({ hereName: "Office server", agents: [{ ...agents[0], id: "advisor-lead@kernel", rig: "kernel", pod: "advisor", rigLabel: "Kernel" }] });
  assert.equal(rigName("kernel", kernel.locations[0]), "Kernel (Manager)");
  assert.deepEqual(teamsOf(kernel.locations[0].rows), [], "the kernel has its own heading, never in the line");
});

test("the wall's team heading reads the team's own name too", () => {
  const titles = rigSections(agents).map((x) => x.title);
  assert.ok(titles.some((t) => t.includes("Build and check")) && !titles.some((t) => t.includes("starter")), JSON.stringify(titles));
});

// The tree says the team's own name, so searching for it finds the team; the rig's id
// still finds it too, and the result keeps the rig id for its key and link.
test("search finds a team by the name the tree shows, and by its rig", async () => {
  const { search } = await import("../web/places/agents/locations.mjs");
  const model = buildModel({ hereName: "Office server", agents });
  for (const q of ["Build and check", "build and", "starter"]) {
    const rigs = (search(model, q) ?? []).filter((f) => f.type === "rig");
    assert.deepEqual(rigs.map((f) => f.rig), ["starter"], q);
  }
});

// The kernel's team reads "Kernel (Manager)" in the tree (rigName), so searching that finds it; "kernel" still does.
test("search finds the kernel's team by the name the tree shows", async () => {
  const { search } = await import("../web/places/agents/locations.mjs");
  const kernel = [agent("advisor-lead@kernel", "Advisor", "claude-code", { rig: "kernel", pod: "advisor", rigLabel: undefined })];
  const model = buildModel({ hereName: "Office server", agents: kernel });
  for (const q of [LWORDS.kernelGroup, "kernel"]) {
    assert.deepEqual((search(model, q) ?? []).filter((f) => f.type === "rig").map((f) => f.rig), ["kernel"], q);
  }
});

// The Table view's Where column names the team as the tree and cards do; a Hosted box's generic rig stays as it is there.
test("the Table view's Where column reads the team's name, and keeps a Hosted box's rig raw", async () => {
  const { tableTpl } = await import("../web/places/agents/views.mjs");
  const { parseScope } = await import("../web/places/agents/locations.mjs");
  const { toHtml } = await import("./browser/tpl-string.mjs");
  const model = buildModel({ hereName: "Office server", agents });
  const ctx = { lead: null, href: () => "/", store: { get: (_k, d) => d, set() {} }, has: () => false };
  const where = toHtml(tableTpl(model, model.rows, parseScope(""), ctx));
  assert.match(where, /<td class="v2-where">Build and check · Office server<\/td>/); assert.doesNotMatch(where, /v2-where">starter/);
  const hosted = buildModel({ hereName: "General team", hereLocation: "Hosted machine 1", agents: [agent("lead@hosted", "Lead", "claude-code", { rig: "hosted", rigLabel: undefined })] });
  assert.match(toHtml(tableTpl(hosted, hosted.rows, parseScope(""), ctx)), /<td class="v2-where">hosted · /, "never 'General team · General team'");
});

// The kernel's lead keeps its own first action even when Core labels its rig: "Talk to Advisor", never "your Kernel team's lead".
test("a labeled kernel's lead still reads as the kernel's: Talk to its lead by name", () => {
  const kernel = buildModel({ hereName: "Office server", agents: [{ ...agents[0], id: "advisor-lead@kernel", seat: "advisor-lead@kernel", name: "Advisor", rig: "kernel", pod: "advisor", rigLabel: "Kernel" }] });
  const fa = firstAction(kernel, "advisor-lead@kernel");
  assert.equal(fa.team, "kernel");
  assert.equal(LWORDS.talkTo(fa.name, fa.team, fa.rig), "Talk to Advisor →");
});

// A paired machine's agents carry their team's name the same way: the paired adapter keeps Core's rigLabel (trimmed, at most 80
// characters, as this machine's own host keeps it), so the tree, the location's line and search name a paired team by it too.
test("a paired machine's agent keeps its team's name from Core; a blank one falls back; the kernel keeps its own name", async () => {
  const { agentOf } = await import("../server/places/machines.mjs");
  const node = (seat, rigLabel) => ({ canonicalSessionName: seat, rigName: seat.split("@")[1], runtime: "claude-code", logicalId: "dev.build", ...(rigLabel !== undefined ? { rigLabel } : {}) });
  assert.equal(agentOf(node("dev-build@starter", "  Build and check  "), "shop")?.rigLabel, "Build and check");
  assert.equal(agentOf(node("dev-build@starter", "x".repeat(120)), "shop")?.rigLabel, "x".repeat(80));
  assert.equal("rigLabel" in (agentOf(node("dev-build@starter", "   "), "shop") ?? {}), false, "a blank label isn't kept");
  const paired = (agents) => buildModel({ hereName: "Office server", agents: [], others: [{ machine: { id: "shop", name: "Shop" }, agents }] });
  const labelled = paired([agentOf(node("dev-build@starter", "Build and check"), "shop")]);
  const shop = labelled.locations.find((l) => l.key === "m:shop");
  assert.deepEqual(teamsOf(shop.rows), ["Build and check"]);
  assert.equal(rigName("starter", shop), "Build and check");
  const plain = paired([agentOf(node("dev-build@starter", ""), "shop")]).locations.find((l) => l.key === "m:shop");
  assert.deepEqual(teamsOf(plain.rows), ["Starter team"]);
  const kernel = paired([agentOf(node("advisor-lead@kernel", "Kernel"), "shop")]).locations.find((l) => l.key === "m:shop");
  assert.equal(rigName("kernel", kernel), "Kernel (Manager)");
});
