// People in every context. A network shows its people (you with your role, and each person whose
// agents the network lists, with their locations and agents); a machine shows the people who use it, the one viewed as marked. A count
// only when it's whole.
import test from "node:test";
import assert from "node:assert/strict";
import { toHtml, fakeEl } from "./browser/tpl-string.mjs";
import people, { peopleOf, personCard, peopleTpl, sideTpl, machineList, inviteFor, PWORDS } from "../web/places/people/index.mjs";
import { buildModel, LWORDS } from "../web/places/agents/locations.mjs";

const seat = (name, rig, pod, app = "claude-code") => ({ id: `${name}@${rig}`, name, rig, pod, app, state: "running", capabilities: { conversation: true }, about: {} });
const ROSTER = [seat("desk-lead", "desk", "lead"), seat("web-builder", "desk", "web", "codex")];
const NET = { network: { name: "Harbor" }, agents: [
  { id: "n1", name: "ana-chatgpt", app: "chatgpt", owner: { label: "Ana", role: "member" } }, { id: "n2", name: "ana-gemini", app: "gemini", owner: { label: "Ana", role: "member" } },
  { id: "n3", name: "my-claude", app: "claude", owner: { label: "You", role: "yours" } }, { id: "n4", name: "team-bot", app: "hermes", owner: { label: "Shared", role: "shared" } }] };
const model = (owner = true) => buildModel({ hereName: "harbor-box", agents: ROSTER, net: NET, owner });
const ctx = { href: (t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}` : "/") };

test("Invite people opens the network's own invitation page, for the owner and a collaborator alike", () => {
  const c = { has: (k) => k === "owner", cloud: { account: "https://cloud.example/account?n=old", invite: "https://cloud.example/account?view=people&n=net1" } };
  assert.equal(inviteFor(c), c.cloud.invite);
  assert.equal(inviteFor({ ...c, has: () => false }), c.cloud.invite, "a collaborator gets the same Invite people");
  assert.equal(inviteFor({ ...c, cloud: { account: "javascript:alert(1)", invite: "" } }), "", "no link known: none");
});

test("you, as the network's owner on your own machine: this machine (counted) and your network agents", () => {
  const [you, ...others] = peopleOf({ model: model(), role: "owner", owns: true, you: { name: "Rosa", email: "rosa@harbor.invalid" } });
  assert.equal(you.key, "you"); assert.equal(you.role, "Owner"); assert.equal(you.email, "rosa@harbor.invalid");
  assert.deepEqual(you.locations.map((l) => [l.name, l.sub, l.count]), [["harbor-box", "", 2], ["Chat agents", "", 1]]);
  assert.equal(you.count, 3, "every part is known, so the total is said");
  assert.deepEqual(you.agents.map((a) => a.name), ["my-claude", "desk-lead", "web-builder"], "the network's first, then this machine's");
  assert.deepEqual(others.map((p) => [p.key, p.name, p.role, p.count]), [["n:Ana", "Ana", "", null]], "no role or total for anyone else; a shared agent is nobody's");
  assert.deepEqual(others[0].locations.map((l) => [l.name, l.count]), [["Chat agents", 2]]);
});

// An agent's card follows who brought it, never who's looking. The network says "yours" for this machine's own seat, so on a machine a member
// doesn't own those are the machine owner's agents, on the owner's card, never the member's (a member saw the owner's 4 agents as theirs).
test("a member viewing a machine they don't own: the agents the network calls 'yours' are on this machine's owner's card, not theirs", () => {
  const all = peopleOf({ model: model(false), role: "member", owns: false, you: { email: "theo@harbor.invalid" }, here: { name: "Rosa", owner: true } });
  const [you] = all;
  assert.equal(you.key, "you"); assert.equal(you.role, "Member");
  assert.deepEqual([you.locations, you.agents], [[], []], "nothing of the owner's on the member's own card");
  // The owner owns the network: their own agents go on the network owner's one card (the page names it "<network>'s owner").
  const owner = all.find((p) => p.key === "n:the network owner");
  assert.deepEqual(owner?.agents.map((a) => a.name), ["my-claude"]);
  // An owner who isn't the network's owner: a card of their own name.
  const named = peopleOf({ model: model(false), owns: false, you: {}, here: { name: "Rosa" } }).find((p) => p.key === "here-owner");
  assert.deepEqual([named?.name, named?.agents.map((a) => a.name)], ["Rosa", ["my-claude"]]);
  assert.equal(all.find((p) => p.key === "machines"), undefined, "no machines card without the network's machines");
  // Without a name for the owner, the plain words.
  assert.equal(peopleOf({ model: model(false), owns: false, you: {} }).find((p) => p.key === "here-owner")?.name, PWORDS.hereOwner);
});

test("the network's owner viewing a member's Studio: the member's agents go on 'This machine's owner', never on a second card of the viewer's name", () => {
  const all = peopleOf({ model: model(false), role: "owner", owns: false, you: { name: "Rosa" }, here: {} });
  assert.deepEqual(all.filter((p) => p.name === "Rosa").map((p) => p.key), ["you"], "one Rosa card, and it's the viewer's");
  const theirs = all.find((p) => p.key === "here-owner");
  assert.deepEqual([theirs?.name, theirs?.agents.map((a) => a.name)], [PWORDS.hereOwner, ["my-claude"]]);
});

test("the network owner's own agents are recognized by the hub's label ('The owner's …'): a change to that wording moves them to the fallback card", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /a\?\.owner\?\.role === "yours" && \/\^The \(\?:network \)\?owner's \/\.test\(String\(a\?\.label \?\? ""\)\)/);
});

test("the owner and a member viewing the same Studio get the same agents, each attributed to the one who brought it", () => {
  const as = (/** @type {boolean} */ owns) => {
    const all = peopleOf({ model: model(owns), role: owns ? "owner" : "member", owns, you: { name: owns ? "Rosa" : "Theo" }, here: { name: "Rosa" } });
    const net = (/** @type {any} */ p) => p.agents.filter((a) => ["my-claude", "ana-chatgpt", "ana-gemini"].includes(a.name)).map((a) => a.name);
    // Rosa's own: on "you" for Rosa, on Rosa's card for Theo. Ana's: on Ana's card for both.
    return { rosa: net(owns ? all[0] : all.find((p) => p.key === "here-owner")), ana: net(all.find((p) => p.key === "n:Ana")) };
  };
  assert.deepEqual(as(true), as(false));
  assert.deepEqual(as(false), { rosa: ["my-claude"], ana: ["ana-chatgpt", "ana-gemini"] });
});

test("a person's card: avatar, '(you)', email and a whole count, the role chip, location chips into Agents, agent chips, 'and N more'", () => {
  const p = { key: "you", name: "Rosa", you: true, role: "Owner", email: "rosa@harbor.invalid", count: 7, locations: [{ key: "chat", name: "Chat agents", sub: "", kind: "chat", count: 7 }],
    agents: Array.from({ length: 7 }, (_, i) => ({ id: `net:n${i}`, name: `bot-${i}`, app: "claude" })) };
  const h = toHtml(personCard(p, ctx));
  assert.match(h, /<span class="or-avatar" aria-hidden="true">R<\/span><div class="or-person-who"><b class="or-person-name">Rosa \(you\)<\/b><span class="or-person-sub">rosa@harbor\.invalid · 7 agents<\/span><\/div><span class="or-chip or-person-role">Owner<\/span>/);
  assert.match(h, /<a class="or-chip" href="\/agents\?in=loc%3Achat">.*Chat agents · 7<\/a>/s);
  assert.equal((h.match(/href="\/agents\/net%3An\d"/g) ?? []).length, 5, "five agents shown");
  assert.match(h, /<span class="or-person-more">and 2 more in the locations<\/span>/);
  const bare = toHtml(personCard({ ...p, you: false, role: "", email: "", count: null, name: "Ana" }, ctx));
  assert.doesNotMatch(bare, /or-person-role|agents<\/span>|\(you\)/, "no role, no total, not you");
});

test("the page: the network's lede and Invite people (owner); the cards; the machine's people with Viewing as; one person by address", () => {
  const persons = peopleOf({ model: model(), role: "owner", owns: true, you: { name: "Rosa" } });
  const machine = { state: "ok", people: [{ id: "p-rosa", name: "Rosa" }, { id: "p-theo", name: "Theo" }] };
  const h = toHtml(peopleTpl({ network: "Harbor", invite: "https://app.invented.example/account?view=people", owner: true, people: machine, persons, help: "https://app.invented.example/account?view=help", viewing: "p-theo", ctx }));
  assert.match(h, /Everyone in Harbor can ask any connected agent for help\. People bring their own agents\./); assert.match(h, /data-invite>/);
  assert.match(h, /data-person="you".*data-person="n:Ana"/s);
  assert.match(h, /<tr data-person="m:p-theo"><td>.*Theo<\/span><\/td><td class="actions"><span class="or-chip">Viewing as<\/span><\/td><\/tr>/s);
  assert.doesNotMatch(h.split('data-person="m:p-theo"')[0], /Viewing as<\/span>/, "only the person viewed as is marked");
  assert.match(h, /Setting up or stuck\? <a href="https:\/\/app\.invented\.example\/account\?view=help">Setup help →<\/a>/);
  const one = toHtml(peopleTpl({ network: "Harbor", invite: "", owner: false, people: machine, persons, only: "n:Ana", ctx }));
  assert.match(one, /data-person="n:Ana"/); assert.doesNotMatch(one, /data-person="you"|On this machine/);
});

test("a machine with no network: its people, the one viewed as marked; no network words, no invite", () => {
  const h = toHtml(peopleTpl({ network: "", invite: "", owner: false, people: { state: "ok", people: [{ id: "p1", name: "Rosa" }] }, persons: null, viewing: "p1" }));
  // One person: said plainly, with no pointer to a Viewing as the account menu doesn't show.
  assert.match(h, /The person who uses this machine\./); assert.equal(h.match(/The person who uses this machine\./g).length, 1, "said once, not again under the panel's heading"); assert.doesNotMatch(h, /Viewing as, in the account menu/); assert.doesNotMatch(h, /Everyone in|Invite people|owner invites|or-person/);
  const two = toHtml(peopleTpl({ network: "", invite: "", owner: false, people: { state: "ok", people: [{ id: "p1", name: "Rosa" }, { id: "p2", name: "Ana" }] }, persons: null, viewing: "p1" }));
  // One line under the title, said once; the Viewing as pointer once, under "On this machine" (several: the choice is real).
  assert.equal((two.match(/The people who use this machine\./g) ?? []).length, 1, "said once");
  assert.equal((two.match(/Choose whose Needs you to see, under Viewing as in the account menu\./g) ?? []).length, 1, "the pointer once");
  assert.match(two, /<h2 class="v2-panelh">On this machine<\/h2><p class="v2-sub">Choose whose Needs you/, "where the choice is");
  assert.match(h, /Rosa<\/span><\/td><td class="actions"><span class="or-chip">Viewing as<\/span>/);
  assert.match(toHtml(machineList({ state: "failed", people: [] })), /Couldn't load the people on this machine\./);
});

test("the sidebar: All people, the network's people with your role (a count only when whole), the machine's people; Find a person filters", () => {
  const persons = peopleOf({ model: model(), role: "owner", owns: true, you: { name: "Rosa" } });
  const machine = { state: "ok", people: [{ id: "p-theo", name: "Theo" }] };
  const h = toHtml(sideTpl({ network: "Harbor", persons, people: machine, only: "", query: "", viewing: "p-theo" }));
  assert.match(h, /<b>All people<\/b><\/span><span class="or-tree-count">2<\/span>/);
  assert.match(h, /<h3 class="or-tree-head">In Harbor<\/h3>.*Rosa \(you\) <span class="or-tree-sub">· Owner<\/span><\/span><span class="or-tree-count">3<\/span><\/a>/s);
  assert.match(h, /href="\/people\/n%3AAna"><span class="or-tree-label">Ana<\/span><\/a>/, "no count beside a person whose total isn't whole");
  assert.match(h, /<h3 class="or-tree-head">On this machine<\/h3>.*Theo <span class="or-tree-sub">· Viewing as<\/span>/s);
  const found = toHtml(sideTpl({ network: "Harbor", persons, people: machine, only: "", query: "an", viewing: null }));
  assert.match(found, /Ana/); assert.doesNotMatch(found, /Rosa|Theo/);
  assert.match(toHtml(sideTpl({ network: "Harbor", persons, people: machine, only: "", query: "zz" })), /No one matches\./);
});

test("the place: /people/<who> opens one person; the page reads people, agents and the network once, shared with the sidebar", async () => {
  assert.deepEqual(people.parse(["n:Ana"]), { who: "n:Ana" }); assert.deepEqual(people.parse([]), {}); assert.equal(people.parse(["a", "b"]), null);
  assert.equal(people.href({ who: "n:Ana" }), "/n%3AAna");
  const reads = [];
  const api = async (p) => { reads.push(p); return p === "/api/studio/people" ? { people: [{ id: "p1", name: "Rosa" }] } : p === "/api/studio/agents" ? { agents: ROSTER } : p === "/api/studio/network" ? NET : {}; };
  const c = { ...ctx, api, has: (k) => k === "network" || k === "owner", cloud: { invite: "https://app.invented.example/i", help: "" }, viewer: { email: "rosa@harbor.invalid" }, me: { name: "Rosa" }, person: "p1" };
  const main = fakeEl({}), side = fakeEl({}), ac = new AbortController();
  await Promise.all([people.main(main, {}, c, ac.signal), people.sidebar(side, {}, c, ac.signal)]);
  assert.deepEqual(reads.sort(), ["/api/studio/agents", "/api/studio/network", "/api/studio/people"]);
  assert.match(main.innerHTML, /Rosa \(you\)<\/b><span class="or-person-sub">rosa@harbor\.invalid · 3 agents<\/span>/);
  assert.match(side.innerHTML, /In Harbor/);
  // With no network, nothing about agents or the network is read.
  reads.length = 0;
  await people.main(fakeEl({}), {}, { ...c, api: async (p) => { reads.push(p); return { people: [] }; }, has: () => false }, ac.signal);
  assert.deepEqual(reads, ["/api/studio/people"]);
});


test("failed local or network reads never claim a zero or a complete total", async () => {
  for (const failed of ["local", "network"]) {
    const c = { ...ctx, workspace: "harbor-box", has: () => true, cloud: {},
      api: async (p) => p === "/api/studio/people" ? { people: [] }
        : p === "/api/studio/agents" ? failed === "local" ? { ok: false, why: "Local list unavailable" } : { agents: ROSTER }
        : failed === "network" ? { ok: false, status: 404 } : NET };
    const main = fakeEl({}); await people.main(main, {}, c, new AbortController().signal);
    assert.doesNotMatch(main.innerHTML, / · 0 agents| · 0<|or-person-sub">[^<]*\d+ agents/);
    // The human bar: a failed local read says the page's own line, never the host's reason ("Local list unavailable").
    if (failed === "local") assert.match(main.innerHTML, /The agents on this machine can(&#39;|')t be read right now\./);
    if (failed === "local") assert.doesNotMatch(main.innerHTML, /Local list unavailable/);
  }
});




test("the owner reads as '<network>'s owner'", () => {
  const net = { network: { name: "Lilypad" }, agents: [{ id: "a1", name: "cursor (the network owner's agent)", app: "cursor" }] };
  const m = buildModel({ hereName: "box", agents: [], net, owner: false });
  const ps = peopleOf({ model: m, networkKnown: true });
  assert.ok(ps.some((p) => /^the network owner$/i.test(p.name)), "peopleOf keeps the hub's label; the page names it (personsNow)");
  assert.equal(machineList({ state: "ok", people: [{ id: "a", name: "Nadia" }] }).strings.join("").includes("or-person-sub"), false, "no address sent: no line");
});
