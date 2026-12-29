// The network's own Settings in a Studio whose machine is on an OpenRig network: the host reads and changes them through Core
// (GET and PUT /api/network/settings) and the page draws the four sections in order, in the network's own words, and a network agent's
// page draws the step it inherits or its own. Every value is the network's. A Studio with no network shows nothing of this. Invented
// answers; no real Core, hub or Cloud.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHost } from "../server/host.mjs";
import { createNetworkSettings, settingsHref } from "../server/places/lib/network-settings.mjs";
import { networkSectionsTpl, networkSettings, changeOf, pickupLineTpl, agentPickupOf, fill, earlier, clockWords, STUDIO_NET_WORDS } from "../web/places/settings/network.mjs";
import { pageTpl } from "../web/places/settings/index.mjs";
import { networkAboutRows } from "../web/places/agents/index.mjs";
import { toHtml } from "./browser/tpl-string.mjs";

const STEPS = ["now", "10m", "1h", "6h", "requests"];
// Core's answer field for field as its route sends it (routes/network-settings.ts, networkSettingsOf).
const coreBody = (over = {}) => ({
  enrollment: "neti-1", network: { id: "team-net", handle: "team", label: "The team" }, site: "https://account.example/", available: true, reason: null,
  account: { id: "team-net", name: "The team" }, steps: STEPS,
  words: { title: "How fast agents pick up work", line: "A request always wakes them at once.",
    step: { now: "Right away", "10m": "About every 10 minutes", "1h": "About hourly", "6h": "A few times a day", requests: "Requests only" },
    stepInLine: { now: "right away", "10m": "about every 10 minutes", "1h": "about hourly", "6h": "a few times a day", requests: "requests only" },
    requestsHint: "Messages wait for its next run.", change: "Change for this agent", inherited: "<type> setting: <step>", own: "Just this agent: <step>", useType: "Use the <type> setting" },
  rows: [{ typeId: "chatgpt-dot", type: "ChatGPT dots", step: "10m", from: "type", default: "1h" }, { typeId: "claude-ai", type: "Claude chats", step: "1h", from: "default", default: "1h" }],
  agents: [
    { agent: "ada@chats@chatgpt", typeId: "chatgpt-dot", type: "ChatGPT dots", step: "10m", from: "type", default: "1h" },
    { agent: "bo@chats@claude", typeId: "claude-ai", type: "Claude chats", step: "now", from: "agent", default: "1h", by: "studio:host-a" },
    { agent: "gone@chats@claude", typeId: "claude-ai", type: "Claude chats", step: "1h", from: "default", default: "1h" },
  ],
  settings: {
    about: { name: "The team", description: "A pottery studio" }, edition: { time: "07:00", tz: "America/Los_Angeles" }, arrives: { at: "06:55", tz: "America/Los_Angeles" }, advisor: null,
    words: { title: "Settings", lede: "How the agents on this network work. Anyone on the network can change these.",
      about: { heading: "Name and what it's for", nameLabel: "Network name", nameHint: "People you invite see this name.", label: "What does this team run? (optional)", placeholder: "A pottery studio", hint: "Agents read this." },
      advisor: { heading: "Default Advisor", line: "The Advisor that writes this network's Press and catches you up. Each computer's team keeps its own Advisor too.", current: "Default Advisor: <name>", change: "Change" },
      frontPage: { heading: "Morning front page", line: "When the Advisor's front page is due.", timeLabel: "Time", zoneLabel: "Time zone", due: "Posts are due by <post> and journals by <journal>.",
        running: "Lately it arrives about <time>.", notYet: "No front page written yet.", noneChosen: "Not set yet." },
      save: "Save", saving: "Saving…", saved: "Saved.", failed: "That didn't save. Refresh and try again." } },
  ...over,
});
// The network module: its network, and the opaque ids it gives the agents it lists (gone@chats@claude isn't one of them).
const IDS = { "ada@chats@chatgpt": "agent-ada", "bo@chats@claude": "agent-bo" };
const netWith = (over = {}) => ({ network: async () => ({ network: { id: "team-net" } }), matchSeats: (seats) => ({ known: true, ids: seats.map((s) => IDS[s]).filter(Boolean) }), ...over });

test("the host's read: through the network this Studio shows; agents by their opaque ids, never an address; a link to the network's Settings", async () => {
  const calls = [];
  const s = createNetworkSettings({ net: netWith(), get: async (p) => { calls.push(p); return { status: 200, body: coreBody() }; }, put: async () => ({ status: 200, body: { ok: true } }) });
  const r = await s.read();
  assert.deepEqual(calls, ["/api/network/settings?network=team-net"]);
  assert.equal(r.available, true);
  assert.deepEqual(r.network, { id: "team-net", name: "The team" });
  assert.equal(r.settingsHref, "https://account.example/account?n=team-net&view=settings");
  assert.deepEqual(r.agents.map((a) => [a.id, a.step, a.from]), [["agent-ada", "10m", "type"], ["agent-bo", "now", "agent"]], "an agent the module doesn't list is left out");
  assert.doesNotMatch(JSON.stringify(r), /@chats@|studio:host-a/, "no address and no chooser reach the page");
  assert.equal(settingsHref("http://account.example/", "team-net"), "", "only an https site");
});

test("the host's read gives nothing to show without a network, an enrollment or an account that answers", async () => {
  const put = async () => ({ status: 200, body: { ok: true } });
  assert.deepEqual(await createNetworkSettings({ net: null, get: async () => ({ status: 200, body: coreBody() }), put }).read(), { available: false, why: "no_network" });
  const of = (answer) => createNetworkSettings({ net: netWith(), get: async () => answer, put }).read();
  assert.deepEqual(await of({ status: 404, body: { error: "not_enrolled" } }), { available: false, why: "not_enrolled" });
  assert.deepEqual(await of({ status: 200, body: { available: false, reason: "not_offered" } }), { available: false, why: "not_offered" });
  assert.deepEqual(await of({ status: 200, body: { available: false, reason: "<b>odd</b>" } }), { available: false, why: "unavailable" });
  assert.deepEqual(await of({ status: 503, body: null }), { available: false, why: "unavailable" });
});

const CFG = { port: 0, daemon: "http://daemon.invalid", bearer: "op-token", workspace: "Northwind", lead: "team-lead@team", owner: { name: "Maya" }, writes: true, appsRoot: null, roots: {}, origins: [], dataDir: null };
async function hostWith(t, network, { cfg: over = {}, put = () => ({ status: 200, body: { ok: true, reason: null } }) } = {}) {
  const seen = [];
  const fetchImpl = async (u, init = {}) => {
    const p = String(u).replace(CFG.daemon, ""), method = init.method ?? "GET";
    seen.push({ method, p, auth: init.headers?.authorization ?? null, body: init.body ? JSON.parse(init.body) : null });
    if (p.startsWith("/api/network/settings") && method === "GET") return new Response(JSON.stringify(coreBody()), { status: 200 });
    if (p.startsWith("/api/network/settings") && method === "PUT") { const a = put(); return new Response(JSON.stringify(a.body), { status: a.status }); }
    return new Response("{}", { status: 404 });
  };
  const cfg = { ...CFG, ...over };
  const h = await createHost(cfg, { network, fetchImpl, accessGate: null }), server = http.createServer(h);
  await new Promise((r) => server.listen(0, "127.0.0.1", r)); cfg.port = server.address().port; t.after(() => server.close());
  const origin = `http://127.0.0.1:${cfg.port}`;
  const putTo = (body, headers = { "content-type": "application/json", origin }) => fetch(`${origin}/api/studio/network/settings`, { method: "PUT", headers, body: JSON.stringify(body) });
  return { origin, seen, putTo, core: () => seen.filter((x) => x.p.startsWith("/api/network/settings")) };
}

test("the host route: GET and PUT through to Core with its bearer; an agent's change goes by its address, which the page never had", async (t) => {
  const { origin, putTo, core } = await hostWith(t, netWith());
  const read = await (await fetch(`${origin}/api/studio/network/settings`)).json();
  assert.equal(read.available, true); assert.equal(read.canChange, true);
  assert.deepEqual(read.agents.map((a) => a.id), ["agent-ada", "agent-bo"]);
  for (const [change, sent] of [
    [{ speeds: { "chatgpt-dot": "6h", "claude-ai": "now" } }, { speeds: { "chatgpt-dot": "6h", "claude-ai": "now" } }],
    [{ agent: "agent-ada", step: "1h" }, { agent: "ada@chats@chatgpt", step: "1h" }],
    [{ agent: "agent-bo", step: null }, { agent: "bo@chats@claude", step: null }],
    [{ about: { name: "Harbor", description: "Boats" } }, { about: { name: "Harbor", description: "Boats" } }],
    [{ edition: { time: "06:30", tz: "Europe/Berlin" } }, { edition: { time: "06:30", tz: "Europe/Berlin" } }],
  ]) {
    const r = await putTo(change);
    assert.equal(r.status, 200); assert.deepEqual(await r.json(), { ok: true, reason: null });
    const last = core().at(-1);
    assert.deepEqual([last.method, last.p, last.body, last.auth], ["PUT", "/api/network/settings?network=team-net", sent, "Bearer op-token"], JSON.stringify(change));
  }
  // An agent the page can't name, and a body that isn't one change: nothing is sent.
  const before = core().filter((x) => x.method === "PUT").length;
  assert.deepEqual(await (await putTo({ agent: "agent-nobody", step: "1h" })).json(), { ok: false, reason: "not_found" });
  assert.deepEqual(await (await putTo({ speeds: { a: "now" }, about: { name: "x" } })).json(), { ok: false, reason: "invalid" });
  assert.equal(core().filter((x) => x.method === "PUT").length, before);
});

test("the host route: a change needs this machine's own page and a Studio that makes changes; the account's refusal comes back in its words", async (t) => {
  const { putTo, core } = await hostWith(t, netWith(), { put: () => ({ status: 200, body: { ok: false, reason: "name_taken", message: "You already have a network called that. Pick another name." } }) });
  assert.equal((await putTo({ about: { name: "Harbor" } }, { "content-type": "application/json" })).status, 403, "no Origin: not this machine's page");
  assert.deepEqual(await (await putTo({ about: { name: "Harbor" } })).json(), { ok: false, reason: "name_taken", message: "You already have a network called that. Pick another name." });
  const off = await hostWith(t, netWith(), { cfg: { writes: false } });
  const r = await off.putTo({ about: { name: "Harbor" } });
  assert.equal(r.status, 403);
  assert.equal((await r.json()).why, "This Studio doesn't make changes.");
  assert.equal(off.core().filter((x) => x.method === "PUT").length, 0);
  assert.equal(core().filter((x) => x.method === "PUT").length, 1);
});

test("no network: the host says so and asks Core nothing, and the page shows none of it", async (t) => {
  const { origin, seen } = await hostWith(t, null, { cfg: { network: false } });
  assert.deepEqual(await (await fetch(`${origin}/api/studio/network/settings`)).json(), { available: false, why: "no_network" });
  assert.equal(seen.filter((x) => x.p.startsWith("/api/network/settings")).length, 0);
  for (const why of ["no_network", "not_enrolled", "not_offered"]) {
    const h = toHtml(pageTpl({ ok: true, groups: [] }, "harbor-box", "", () => {}, { network: networkSectionsTpl({ available: false, why }) }));
    assert.doesNotMatch(h, /data-network-settings/, why);
    assert.doesNotMatch(h, /network's settings/, why);
  }
  // A network whose account can't answer right now says so, once.
  assert.match(toHtml(networkSectionsTpl({ available: false, why: "unavailable" })), new RegExp(STUDIO_NET_WORDS.unread.replace(/[.']/g, ".")));
});

/** The page's read: the host's own projection of Core's answer. */
const pageRead = async (body = coreBody(), canChange = true) => ({ ...(await createNetworkSettings({ net: netWith(), get: async () => ({ status: 200, body }), put: async () => ({}) }).read()), canChange });

test("the page draws the four sections in order, in the network's own words as sent", async () => {
  const n = await pageRead();
  const h = toHtml(pageTpl({ ok: true, groups: [] }, "harbor-box", "", () => {}, { network: networkSectionsTpl(n) }));
  const order = [...h.matchAll(/data-network-section="([a-z-]+)"/g)].map((m) => m[1]);
  assert.deepEqual(order, ["pickup", "about", "advisor", "front-page"]);
  const at = (needle) => { const i = h.indexOf(needle); assert.ok(i >= 0, needle); return i; };
  assert.ok(at("How fast agents pick up work") < at("Name and what it's for") && at("Name and what it's for") < at(">Default Advisor<") && at(">Default Advisor<") < at("Morning front page"));
  assert.match(h, /data-network-pickup="chatgpt-dot"[\s\S]*ChatGPT dots[\s\S]*<option value="10m" selected="">About every 10 minutes<\/option>/);
  assert.match(h, /<option value="requests">Requests only \(Messages wait for its next run\.\)<\/option>/);
  assert.match(h, /People you invite see this name\./);
  // The Advisor: changed on the network's own Settings, linked; no name is made up when the network sends none.
  assert.match(h, /href="https:\/\/account\.example\/account\?n=team-net&amp;view=settings" data-network-advisor-change>Change<\/a>/);
  assert.doesNotMatch(h, /data-network-advisor>/);
  assert.match(toHtml(networkSectionsTpl({ ...n, settings: { ...n.settings, advisor: { name: "Northwind's Claude" } } })), /data-network-advisor>Default Advisor: Northwind's Claude<\/p>/);
  // The front page: due 2 h and 1 h before its time, and when it lately arrives, in the person's own clock format.
  assert.match(h, new RegExp(`Posts are due by ${clockWords("05:00")} and journals by ${clockWords("06:00")}\\.`));
  assert.match(h, new RegExp(`Lately it arrives about ${clockWords("06:55")}\\.`));
  assert.match(h, /<option value="America\/Los_Angeles" selected="">/);
  const none = await pageRead(coreBody({ settings: { ...coreBody().settings, edition: null, arrives: { at: "", tz: "UTC" } } }));
  const hn = toHtml(networkSectionsTpl(none));
  assert.match(hn, /data-network-edition-none>Not set yet\.<\/p>/); assert.match(hn, /No front page written yet\./);
  // A Studio that doesn't make changes shows the values with no Save.
  const ro = toHtml(networkSectionsTpl(await pageRead(coreBody(), false)));
  assert.doesNotMatch(ro, /data-network-save/); assert.match(ro, new RegExp(STUDIO_NET_WORDS.readOnly));
  assert.equal(fill("<type> setting: <step>", { type: "Codex", step: "right away" }), "Codex setting: right away");
  assert.equal(earlier("01:00", 2), "23:00");
});

test("a save sends the right PUT, then reads the network's values again; a clash shows the value someone else saved", async () => {
  const n = await pageRead();
  const calls = [];
  let answer = { ok: true, reason: null }, current = n;
  const ctx = { api: async (url, init = {}) => { calls.push([init.method ?? "GET", url, init.body ?? null]); return init.method === "PUT" ? answer : current; } };
  const s = networkSettings(ctx);
  await s.load();
  const forms = [
    ["pickup", { "step:chatgpt-dot": "6h", "step:claude-ai": "now" }, { speeds: { "chatgpt-dot": "6h", "claude-ai": "now" } }],
    ["about", { name: "Harbor", description: "Boats" }, { about: { name: "Harbor", description: "Boats" } }],
    ["edition", { time: "06:30", tz: "Europe/Berlin" }, { edition: { time: "06:30", tz: "Europe/Berlin" } }],
  ];
  for (const [section, values, body] of forms) {
    calls.length = 0;
    const st = await s.save(section, changeOf(section, values, s.state.n));
    assert.deepEqual(calls, [["PUT", "/api/studio/network/settings", body], ["GET", "/api/studio/network/settings", null]], section);
    assert.deepEqual(st.said, { section, text: "Saved." });
  }
  // 409 again: read again, and the page shows the name someone else saved, with the network's words.
  answer = { ok: false, reason: "again", message: "Someone else changed this at the same moment. Read it again, then save." };
  current = { ...n, settings: { ...n.settings, about: { name: "Their name", description: "" } } };
  const st = await s.save("about", { about: { name: "Mine", description: "" } });
  assert.deepEqual(st.said, { section: "about", text: answer.message, bad: true });
  assert.equal(st.n.settings.about.name, "Their name", "the page draws the name the network has now");
  // name_taken with no words of the network's own: Studio's line.
  answer = { ok: false, reason: "name_taken" };
  assert.equal((await s.save("about", { about: { name: "Taken", description: "" } })).said.text, STUDIO_NET_WORDS.nameTaken);
  answer = { ok: false, reason: "unavailable" };
  assert.equal((await s.save("about", { about: { name: "x", description: "" } })).said.text, "That didn't save. Refresh and try again.");
});

test("a network agent's page: the step it inherits with Change for this agent, its own with Use the <type> setting, and the save", async () => {
  const n = await pageRead();
  const ada = agentPickupOf(n, "agent-ada"), bo = agentPickupOf(n, "agent-bo");
  const inherited = toHtml(pickupLineTpl(n, ada));
  assert.match(inherited, /data-agent-pickup-line="type">ChatGPT dots setting: about every 10 minutes · <button[^>]*data-agent-pickup-change[^>]*>Change for this agent<\/button>/);
  const open = toHtml(pickupLineTpl(n, ada, { open: true }));
  assert.match(open, /data-agent-pickup-form[\s\S]*<option value="10m" selected="">/);
  const own = toHtml(pickupLineTpl(n, bo));
  assert.match(own, /data-agent-pickup-line="own">Just this agent: right away · <button[^>]*data-agent-pickup-use-type[^>]*>Use the Claude chats setting<\/button>/);
  assert.doesNotMatch(toHtml(pickupLineTpl({ ...n, canChange: false }, ada)), /<button/, "no change where this Studio makes none");
  assert.equal(agentPickupOf(n, "agent-nobody"), null);
  assert.equal(agentPickupOf({ available: false, why: "no_network" }, "agent-ada"), null);
  // In About's Picks up work row; without it, the row is as before.
  const rows = networkAboutRows({ id: "agent-ada", name: "Ada" }, { pickup: pickupLineTpl(n, ada) });
  assert.match(toHtml(rows.find(([k]) => k === "Picks up work")[1]), /ChatGPT dots setting: about every 10 minutes/);
  assert.equal(toHtml(networkAboutRows({ id: "agent-ada", name: "Ada" }).find(([k]) => k === "Picks up work")[1]).includes("Not known"), true);
  // The change and the clear, as the page sends them.
  const calls = [];
  const s = networkSettings({ api: async (url, init = {}) => { calls.push([init.method ?? "GET", init.body ?? null]); return init.method === "PUT" ? { ok: true, reason: null } : n; } });
  await s.load();
  await s.save("agent", { agent: "agent-ada", step: "6h" });
  await s.save("agent", { agent: "agent-bo", step: null });
  assert.deepEqual(calls.filter(([m]) => m === "PUT").map(([, b]) => b), [{ agent: "agent-ada", step: "6h" }, { agent: "agent-bo", step: null }]);
});
