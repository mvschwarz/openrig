// An agent's name is the member's label people were given ("Chief of staff"), never its seat ("staff-lead"), and its card says what it's
// for when Core reports it. Cards once read "staff-lead" and "staff-organizer" with no "What it's for".
// The kernel's own members are the person's Advisor and Operator: their pod's name and Studio's line (kernel-team.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { saysOf } from "../web/places/agents/locations.mjs";

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "", workspace: "Maya's library", lead: null, customer: null, owner: { name: "Maya" }, writes: false, appsRoot: null, roots: {}, origins: [], dataDir: null };
const seat = (name) => ({ key: `k-${name}`, seat: `${name}@staff`, runtime: "claude-code", logicalId: `staff.${name}`, available: true, conversation: "c", state: "running" });
const chat = { handle: async (_req, verb) => verb === "roster" ? [200, { groups: [{ agents: [seat("staff-lead"), seat("staff-organizer")] }] }] : [404, {}] };
let clock = Date.parse("2026-12-14T14:00:00Z");
async function serve(t, fetchImpl, boxChat = chat) {
  const cfg = { ...CFG };
  const handler = await createHost(cfg, { boxChat, fetchImpl, now: () => clock });
  const server = http.createServer(handler); await new Promise((r) => server.listen(0, "127.0.0.1", r)); t.after(() => server.close()); cfg.port = server.address().port;
  return async () => (await (await fetch(`http://127.0.0.1:${cfg.port}/api/studio/agents`)).json()).agents;
}
const res = (status, body) => new Response(JSON.stringify(body), { status });

test("a Core that reports label and agentSummary on the node: the card's name and its What it's for; the seat stays in About", async (t) => {
  const nodes = [
    { logicalId: "staff.lead", canonicalSessionName: "staff-lead@staff", runtime: "claude-code", label: "Chief of staff", agentSummary: "Keeps your projects in order." },
    { logicalId: "staff.organizer", canonicalSessionName: "staff-organizer@staff", runtime: "claude-code", label: "Organizer", agentSummary: null }];
  const asked = [];
  const read = await serve(t, async (url) => { asked.push(String(url)); return String(url).endsWith("/api/ps") ? res(200, nodes) : res(404, {}); });
  const [lead, org] = await read();
  assert.deepEqual([lead.name, lead.seatName, lead.about.whatFor], ["Chief of staff", "staff-lead", "Keeps your projects in order."]);
  assert.deepEqual([org.name, org.seatName, org.about.whatFor], ["Organizer", "staff-organizer", undefined], "a null summary: no line, never guessed");
  assert.ok(!asked.some((u) => u.includes("/api/whoami")), "the node carried the label: no whoami read");
});

test("an older Core (no label on the node): the label from whoami's memberLabel, read once per seat and kept", async (t) => {
  const nodes = [{ logicalId: "staff.lead", canonicalSessionName: "staff-lead@staff", runtime: "claude-code" }, { logicalId: "staff.organizer", canonicalSessionName: "staff-organizer@staff", runtime: "claude-code" }];
  const whoami = [];
  const read = await serve(t, async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/ps") return res(200, nodes);
    if (u.pathname === "/api/whoami") { whoami.push(u.searchParams.get("sessionName")); assert.equal(u.searchParams.get("compact"), "1");
      return res(200, { identity: { memberLabel: u.searchParams.get("sessionName") === "staff-lead@staff" ? "Chief of staff" : null } }); }
    return res(404, {});
  });
  const [lead, org] = await read();
  assert.deepEqual([lead.name, lead.seatName], ["Chief of staff", "staff-lead"]);
  assert.deepEqual([org.name, org.seatName], ["staff-organizer", undefined], "no label: its seat name, as before");
  assert.equal(lead.about.whatFor, undefined, "0.7.32 has no summary for a node: no What it's for line");
  await read(); await read();
  assert.deepEqual(whoami.sort(), ["staff-lead@staff", "staff-organizer@staff"], "once per seat, kept");
});

test("whoami unreadable: the seat name stays, and it's tried again at the next read", async (t) => {
  let up = false, n = 0;
  const read = await serve(t, async (url) => {
    const u = new URL(String(url));
    if (u.pathname === "/api/ps") return res(200, [{ logicalId: "staff.lead", canonicalSessionName: "staff-lead@staff", runtime: "claude-code" }]);
    if (u.pathname === "/api/whoami") { n++; return up ? res(200, { identity: { memberLabel: "Chief of staff" } }) : res(503, {}); }
    return res(404, {});
  });
  assert.equal((await read())[0].name, "staff-lead");
  up = true;
  // The roster is served from its last good read and refreshed behind, so the label lands within a read or two.
  let name = "";
  for (let i = 0; i < 20 && name !== "Chief of staff"; i++) { clock += 30_000; name = (await read())[0].name; if (name !== "Chief of staff") await new Promise((r) => setTimeout(r, 50)); }
  assert.equal(name, "Chief of staff");
  assert.ok(n >= 2);
});

const said = (text) => ({ from: "agent", text, at: "2026-12-14T13:46:00Z" });
const openrig = (text) => ({ from: "other", sender: "OpenRig", handoff: false, text, at: "2026-12-14T13:40:00Z" });
const from = (sender, text) => ({ from: "other", sender, handoff: true, text, at: "2026-12-14T13:50:00Z" });

test("the card line never takes an agent's own run (its startup, a watch's wake): an organizer at its pool says nothing there", () => {
  // Two Organizer previews, each in a run OpenRig started.
  assert.equal(saysOf([openrig("OpenRig: this seat's startup notes."), said("Batch A is back. I'll load the filing skill while batch B finishes.")]).says, "");
  assert.equal(saysOf([openrig("Scheduled task: artifact pool ready"), said("Reading the new session."), said("The pool file is retired (the .intake-pool listing came back empty), and SOURCES.md still shows 6 of 6 read.")]).says, "");
  // A run's line that's for the person after all: a question, a link, a failure.
  assert.equal(saysOf([openrig("Scheduled task: artifact pool ready"), said("Which project should the garden notes go in?")]).says, "Which project should the garden notes go in?");
  assert.equal(saysOf([openrig("Scheduled task: artifact pool ready"), said("Filing failed: the library folder is missing.")]).says, "Filing failed: the library folder is missing.");
  // A turn someone else started is for the person: the Chief's answer to the Organizer's hand-off, and to the person.
  assert.equal(saysOf([openrig("OpenRig: this seat's startup notes."), said("Waiting for the first pass."), from("staff-organizer", "First pass done: 6 of 6 sessions read."),
    said("Your first pass is ready: 4 projects, 5 open items. See them in Work.")]).says, "Your first pass is ready: 4 projects, 5 open items. See them in Work.");
  assert.equal(saysOf([openrig("OpenRig: this seat's startup notes."), { from: "me", text: "What's open?", at: "x" }, said("Two things: the deck and the tax form.")]).says, "Two things: the deck and the tax form.");
});

test("the kernel's members: the pod's name (Advisor, Operator, Queue worker) and Studio's What it's for; Core's own summary wins; the seat stays", async (t) => {
  const kseat = (name, lid) => ({ key: `k-${name}`, seat: `${name}@kernel`, runtime: "claude-code", logicalId: lid, available: true, conversation: "c", state: "running" });
  const kchat = { handle: async (_req, verb) => verb === "roster"
    ? [200, { groups: [{ agents: [kseat("advisor-lead", "advisor.lead"), kseat("operator-agent", "operator.agent"), kseat("queue-worker", "queue.worker")] }] }] : [404, {}] };
  const nodes = [
    { logicalId: "advisor.lead", canonicalSessionName: "advisor-lead@kernel", rigName: "kernel", runtime: "claude-code", label: null, agentSummary: null },
    { logicalId: "operator.agent", canonicalSessionName: "operator-agent@kernel", rigName: "kernel", runtime: "claude-code", label: null, agentSummary: null },
    { logicalId: "queue.worker", canonicalSessionName: "queue-worker@kernel", rigName: "kernel", runtime: "claude-code", label: null, agentSummary: "Core's own line." }];
  const read = await serve(t, async (url) => (String(url).endsWith("/api/ps") ? res(200, nodes) : res(404, {})), kchat);
  const by = Object.fromEntries((await read()).map((a) => [a.seatName ?? a.name, a]));
  assert.deepEqual([by["advisor-lead"].name, by["advisor-lead"].about.whatFor],
    ["Advisor", "The one you talk to. Catches you up, brings you what needs you, and writes your morning front page."]);
  assert.deepEqual([by["operator-agent"].name, by["operator-agent"].about.whatFor],
    ["Operator", "Works in the background. Organizes your Claude and Codex sessions, and keeps OpenRig running."]);
  assert.deepEqual([by["queue-worker"].name, by["queue-worker"].about.whatFor], ["Queue worker", "Core's own line."], "Core's own summary wins");
  for (const a of Object.values(by)) assert.ok(/@kernel$/.test(a.id), "the address stays the address");
});

test("an agent whose node carries its rig's team name (Core's rigLabel): it reads by it; one without it carries none, and nothing extra is read", async (t) => {
  const nodes = [{ logicalId: "staff.lead", canonicalSessionName: "staff-lead@staff", runtime: "claude-code", label: "Builder", rigLabel: " Build and check " },
    { logicalId: "staff.organizer", canonicalSessionName: "staff-organizer@staff", runtime: "codex", label: "Checker", rigLabel: null }];
  const asked = [];
  const read = await serve(t, async (url) => { asked.push(new URL(String(url)).pathname); return String(url).endsWith("/api/ps") ? res(200, nodes) : res(404, {}); });
  const got = await read();
  assert.deepEqual(got.map((a) => [a.name, a.rigLabel ?? null]), [["Builder", "Build and check"], ["Checker", null]]);
  assert.equal(asked.filter((p) => p === "/api/ps").length, 1, "the nodes' own read: no second read for team names");
});
