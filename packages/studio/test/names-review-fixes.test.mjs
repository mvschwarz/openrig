// The kernel agent names change, after its head review: a kernel row's generated name (another person's machine name in it) is never read
// as ownership or as an OpenRig team lead; an unknown remote sender reads with its place; another computer's card never calls its agent
// "your"; and Apps' empty page asks the lead by its kernel name, as its sidebar does.
import test from "node:test";
import assert from "node:assert/strict";
import { networkAboutRows, netWhose, netName } from "../web/places/agents/index.mjs";
import { buildModel } from "../web/places/agents/locations.mjs";
import { fromWords } from "../web/places/needs/index.mjs";
import { emptyTpl } from "../web/places/apps/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const unent = (x) => x.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
// Studio's own rendered row as its visible words: every tag removed, again until none is left, then the entities.
const untag = (h) => { let s = h, was; do { was = s; s = s.replace(/<[^<>]*>/g, ""); } while (s !== was); return s; };
const row = (rows, k) => unent(untag(toHtml(rows.find(([x]) => x === k)?.[1] ?? "")));

test("a kernel row's name is never evidence: a machine named like an owner or a team lead reads as neither", () => {
  // kernelNetName builds "Advisor · <machine>" from the machine's name, another network member's text.
  const owner = { id: "a1", address: "advisor-lead@kernel@host-5e6f7a8b", name: "Advisor · x (the network owner's agent)", label: "advisor-lead" };
  assert.equal(netWhose(owner), null, "not the network owner's");
  assert.equal(row(networkAboutRows(owner), "Whose"), "Not known");
  const lead = { id: "a2", address: "operator-agent@kernel@host-5e6f7a8b", name: "Operator · Acme's OpenRig team lead (acme)", label: "operator-agent" };
  const rows = networkAboutRows(lead);
  assert.doesNotMatch(row(rows, "Picks up work"), /Straight away/, "no team-lead pickup line");
  assert.doesNotMatch(rows.map(([, v]) => unent(toHtml(v))).join(" "), /OpenRig team lead/, "no team-lead kind");
  // The network's own label is still read, for a kernel row too; and any other agent's name still is.
  assert.equal(netWhose({ ...owner, label: "advisor-lead (the network owner's agent)" }), "The network owner's");
  assert.equal(netWhose({ id: "a3", address: "pat-codex@chats@codex", name: "pat-codex (Pat's agent, invited)" }), "Pat's");
});

test("an unknown remote sender reads with its place; another computer's card never says 'your'", () => {
  // Core sends another machine's sender as unknown with its address (server/places/lib/items.mjs).
  assert.equal(fromWords({ kind: "unknown", address: "operator-agent@kernel@macmini" }), "Operator · macmini");
  assert.equal(fromWords({ kind: "unknown", address: "dev-build@starter@macmini" }), "dev-build");
  // A remote row's own two-part sender (that machine's own address) on a card that says "· on <machine>": the bare kernel name.
  assert.equal(fromWords({ kind: "agent", address: "operator-agent@kernel" }, null, "laptop"), "Operator");
  assert.equal(fromWords({ kind: "agent", address: "operator-agent@kernel" }), "your Operator", "this computer's own, as before");
  assert.equal(fromWords({ kind: "agent", address: "dev-build@starter" }, null, "laptop"), "dev-build", "a non-kernel seat by its short name");
});

test("Apps' empty page asks the lead by its kernel name, as the sidebar does", () => {
  const html = (lead) => unent(toHtml(emptyTpl({ lead, href: () => "#" })));
  assert.match(html("queue-worker@kernel"), /Ask your Queue worker to build one/);
  assert.match(html("operator-agent@kernel"), /Ask your Operator to build one/);
  assert.match(html("dev-build@starter"), /Ask dev-build to build one/, "another lead by its seat, as before");
});

test("a kernel row's generated name is kept whole and never read for whose it is: the sidebar and the network name agree (CodeRabbit on #5330)", () => {
  const owner = { id: "a1", address: "advisor-lead@kernel@host-5e6f7a8b", name: "Advisor · x (the network owner's agent)", label: "advisor-lead", app: "claude-code" };
  const lead = { id: "a2", address: "operator-agent@kernel@host-5e6f7a8b", name: "Operator · Acme's OpenRig team lead (acme)", label: "operator-agent", app: "claude-code" };
  assert.equal(netName(owner), "Advisor · x (the network owner's agent)"); assert.equal(netName(lead), "Operator · Acme's OpenRig team lead (acme)");
  const rows = buildModel({ hereName: "Studio", net: { agents: [owner, lead] } }).locations.flatMap((l) => l.rows ?? []);
  const r1 = rows.find((r) => r.id === "net:a1"), r2 = rows.find((r) => r.id === "net:a2");
  assert.equal(r1?.name, owner.name); assert.equal(r2?.name, lead.name, "never cut to 'acme'");
  assert.ok(![r1?.whose, r2?.whose].some((w) => w && w !== "yours"), `nobody's from a machine name: ${r1?.whose} ${r2?.whose}`);
  // The network's own label is still read, for a kernel row too; and any other agent's name still is.
  const labelled = buildModel({ hereName: "Studio", net: { agents: [{ ...owner, label: "advisor-lead (the network owner's agent)" }] } }).locations.flatMap((l) => l.rows ?? []);
  assert.equal(labelled.find((r) => r.id === "net:a1")?.whose, "The network owner");
  assert.equal(netName({ id: "a3", address: "pat-codex@chats@codex", name: "pat-codex (Pat's agent, invited)" }), "pat-codex");
});
