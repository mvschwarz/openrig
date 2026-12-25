// A network agent and a seat of this machine that share a short name read apart, by Live's one rule, on every view that names both:
// Work rows, the item page (Assigned to, Ask, History, the answer), and the agent page's thread and composer. The network agent keeps
// address "" (nothing local acts on it); its network address rides as networkAddress and only naming reads it. Fixtures: Core's outbound
// row (network-core.test.mjs's shape) through the server's own toItem; invented names.
import test from "node:test";
import assert from "node:assert/strict";
import { toItem } from "../server/places/lib/items.mjs";
import { whoCell, listNames, partyAddress, historyRuns, itemAnswerHtml, namesFor, partiesOf } from "../web/places/work/view.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const strip = (h) => toHtml(h).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
const BETA = "dev-build@beta@host-1a2b3c4d", ALPHA = "dev-build@alpha";
// Core's outbound row: this machine's dev-build asks the network's dev-build (another machine), blocked while the hub works on it.
const outRow = (id, over = {}) => ({ qitemId: id, sourceSession: ALPHA, destinationSession: "daemon@kernel", state: "blocked",
  summary: `To ${BETA} via network hub: Check the build`, body: "Check the build",
  tags: ["network-binding:netb-0001", `network-peer:${BETA}`, "network-hub-item:qitem-netout-0123456789abcdef0123", "network-direction:outbound"],
  tsCreated: "2026-12-22T09:00:00.000Z", tsUpdated: "2026-12-22T09:00:00.000Z", resolution: null, closureReason: null, ...over });
// A request to this machine's own dev-build (Core's local row: the seat is live here).
const localRow = { qitemId: "qitem-local-1", sourceSession: "lead@alpha", destinationSession: ALPHA, state: "in-progress", summary: "Fix the page", body: "x",
  tags: [], tsCreated: "2026-12-22T09:01:00.000Z", tsUpdated: "2026-12-22T09:01:00.000Z", resolution: null, closureReason: null };
const who = { agents: new Map([[ALPHA, { name: "dev-build" }], ["lead@alpha", { name: "lead" }]]) };

test("served shape: a network agent keeps address '' and carries its network address for naming only", () => {
  const i = toItem(outRow("qitem-out-1"), { who });
  assert.equal(i.assignee.kind, "agent");
  assert.equal(i.assignee.address, "", "the roster, prompts, conversation, send and Ask read .address: empty, so none acts on a remote agent");
  assert.equal(i.assignee.networkAddress, BETA);
  assert.equal(partyAddress(i.assignee), BETA, "only naming reads the network address");
  assert.equal(partyAddress({ kind: "person", networkAddress: BETA }), "", "a person never gets one");
});

test("Work rows: the network agent and this machine's seat with one short name read apart in one list", () => {
  const items = [toItem(outRow("qitem-out-1"), { who }), toItem(localRow, { who })];
  const named = listNames(items);
  assert.equal(strip(whoCell(items[0], new Map(), undefined, named)), "dev-build · beta");
  assert.equal(strip(whoCell(items[1], new Map(), undefined, named)), "dev-build · alpha");
  assert.match(toHtml(whoCell(items[0], new Map(), undefined, named)), new RegExp(`title="${BETA}"`), "the network address in the tooltip");
});

test("item page: History's relayed 'Done by' and the recorded answer read the network agent apart from the sender here", () => {
  const i = toItem(outRow("qitem-out-2", { state: "done", closureReason: "no-follow-on", resolution: "Built." }), { who });
  // History in its served shape: each step's actor classified as a party (the server's who()), Core's provenance on each.
  const history = [{ actor: { kind: "agent", address: ALPHA, name: "dev-build" }, by: ALPHA, provenance: "transport:v1", state: "pending", at: "2026-12-22T09:00:00.000Z" },
    { actor: { kind: "unknown", address: "daemon@kernel" }, by: "daemon@kernel", provenance: "transport:v1", state: "done", at: "2026-12-22T09:05:00.000Z" }];
  const named = namesFor([...partiesOf(i, history), i.network?.toAddress, i.network?.fromAddress].filter(Boolean));
  const runs = historyRuns(history, i, { reason: "no-follow-on" }, named);
  assert.ok(runs.some((r) => r.who === "dev-build · beta" && r.net), JSON.stringify(runs));
  assert.ok(runs.some((r) => r.who === "dev-build · alpha"), `the sender here reads apart too: ${JSON.stringify(runs)}`);
  const answered = { ...i, ask: { recorded: { by: { kind: "agent", address: ALPHA, name: "dev-build" }, provenance: "transport:v1", at: "2026-12-22T09:05:00.000Z", text: "ok" } } };
  assert.match(strip(itemAnswerHtml(answered, { history }, named)), /dev-build · alpha/);
});

test("agent page: the thread and the composer name the agent and the lead it hears from apart", async () => {
  const { threadMessage } = await import("../web/places/agents/network-messages.mjs");
  const { sentAsLine } = await import("../web/places/agents/index.mjs");
  const { namesOf } = await import("../web/live-log.mjs");
  const pair = namesOf([BETA, ALPHA]);
  const line = strip(threadMessage({ id: "m1", from: "dev-build", to: "dev-build", fromAddress: ALPHA, toAddress: BETA, text: "hi" }, "", pair));
  assert.match(line, /^dev-build · alpha to dev-build · beta/, line);
  assert.equal(sentAsLine(pair(BETA), pair(ALPHA), null, "Bench"), "dev-build · beta sees this from dev-build · alpha, your team's lead agent.");
  assert.match(strip(threadMessage({ id: "m2", from: "dev-build", to: "dev-build", fromAddress: ALPHA, toAddress: BETA, text: "hi" })), /^dev-build to dev-build/, "without the page's names, unchanged");
});

test("agent page: the pair comes from the binding's own seat, so a machine with no lead (no kernel) still reads them apart", async () => {
  const { bindingPair } = await import("../web/places/agents/index.mjs");
  // A machine with no kernel: lead null, the binding's seat dev-build on alpha, the network agent dev-build on beta.
  const p = bindingPair({ name: "dev-build", address: BETA, sentAs: "dev-build", sentAsAddress: ALPHA, lead: null });
  assert.equal(p.seat, ALPHA);
  assert.equal(p.pair?.(BETA), "dev-build · beta"); assert.equal(p.pair?.(ALPHA), "dev-build · alpha");
  // An older host without the seat: the lead stands in only when its short name is sentAs.
  assert.equal(bindingPair({ name: "dev-build", address: BETA, sentAs: "dev-build", lead: "dev-build@alpha" }).pair?.(BETA), "dev-build · beta");
  assert.equal(bindingPair({ name: "dev-build", address: BETA, sentAs: "dev-build", lead: "advisor-lead@kernel" }).pair, null);
  // No namesake, or the agent is the binding's own seat: nothing to read apart.
  assert.equal(bindingPair({ name: "writer", address: BETA, sentAs: "dev-build", sentAsAddress: ALPHA }).pair, null);
  assert.equal(bindingPair({ name: "dev-build", address: ALPHA, sentAs: "dev-build", sentAsAddress: ALPHA }).pair, null);
});

test("names on Work's network line: a Work row's 'From … via the network' uses the page's names, so it reads apart from the namesake in WHO", async () => {
  const { netFromHtml } = await import("../web/places/work/view.mjs");
  const { namesOf } = await import("../web/live-log.mjs");
  const named = namesOf([BETA, ALPHA]);
  assert.match(strip(netFromHtml({ from: "dev-build", fromAddress: BETA }, named)), /^From dev-build · beta via the network$/);
  assert.match(strip(netFromHtml({ to: "dev-build", toAddress: BETA }, named)), /^Sent to dev-build · beta through the network$/);
  assert.match(strip(netFromHtml({ from: "dev-build", fromAddress: BETA })), /^From dev-build via the network$/, "without the page's names, unchanged");
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/work/index.mjs", import.meta.url), "utf8");
  assert.match(src, /briefShow\(namedWords\(agent, named\)/, "the item page's 'What … was asked' names the agent by the page's set");
});

test("the composer names no lead on a machine with no lead (a machine with no kernel): who it comes from, no title", async () => {
  const { sentAsLine } = await import("../web/places/agents/index.mjs");
  assert.equal(sentAsLine("dev-build · beta", "dev-build · alpha", null, "Bench", false), "dev-build · beta sees this from dev-build · alpha.");
  assert.equal(sentAsLine("dev-build · beta", "dev-build · alpha", null, "Bench"), "dev-build · beta sees this from dev-build · alpha, your team's lead agent.", "with a lead, as before");
});
