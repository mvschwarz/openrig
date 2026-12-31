// People: the door decides. Core on its own has no door (local only), so it says plainly that only this
// computer opens it and links Invite to the network's own page; behind a door it invites in place and lists who can open (people-invite,
// people-everyone). The network's members are their own read, on a door or where the host says it answers them (info.networkPeople: the
// network profile), the same path either way. Names are invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toHtml } from "./browser/tpl-string.mjs";
import { canOpenList, peopleTpl, readNetworkPeople, networkPeopleFrom, withNetworkPeople, oneYou, personCard, PWORDS, NETWORK_PEOPLE_PATH } from "../web/places/people/index.mjs";

const people = { state: "ok", people: [{ id: "maya", name: "Maya" }] };
const base = { network: "", invite: "https://openrig.example/account?view=people&n=net-1", people, persons: [], ctx: { href: () => "" } };

test("Core on its own: 'Can open this Studio' says this computer alone, never a person; Invite is the link, never the form", () => {
  assert.equal(PWORDS.canOpenHere, "Only this computer. Studio opens here and nowhere else, so anyone using this computer can open it.");
  assert.match(toHtml(canOpenList([], { here: true })), /Can open this Studio<\/h3><p class="v2-sub" data-can-open-here>Only this computer\./);
  const h = toHtml(peopleTpl({ ...base, canOpenHere: true }));
  assert.match(h, /data-can-open-here/);
  assert.match(h, /<a class="or-btn primary" href="https:\/\/openrig\.example\/account\?view=people&amp;n=net-1" data-invite>/);
  assert.doesNotMatch(h, /data-invite-form|data-invite-open/);
  assert.doesNotMatch(h, /gives|this Studio to them/i, "never suggests the link gives others this Studio");
  // Without the flag (behind a door, or the network profile): no such line.
  assert.doesNotMatch(toHtml(peopleTpl(base)), /data-can-open-here/);
});

test("the members read: only on a door or where the host answers it; the same path; name, state and an optional role, nothing else", async () => {
  const asked = [];
  const fetchImpl = async (u) => { asked.push(String(u)); return new Response(JSON.stringify({ ok: true, network: { id: "net-1", name: "Research" },
    people: [{ name: "Rowan", state: "joined", role: "owner", email: "rowan@example.com" }, { name: "Ben", state: "joined", role: "member" }, { name: "", state: "invited" }, { name: "X", state: "left" }] }), { status: 200 }); };
  assert.equal(await readNetworkPeople({ behindDoor: false, fetchImpl }), null);
  assert.equal(await readNetworkPeople({ behindDoor: false, networkPeople: false, fetchImpl }), null);
  assert.deepEqual(asked, [], "no door and no networkPeople: not asked");
  const np = await readNetworkPeople({ behindDoor: false, networkPeople: true, fetchImpl });
  assert.deepEqual(asked, [NETWORK_PEOPLE_PATH]);
  assert.deepEqual(np, { network: { id: "net-1", name: "Research" }, people: [{ name: "Rowan", state: "joined", role: "owner" }, { name: "Ben", state: "joined", role: "member" }, { name: "", state: "invited" }] });
  assert.equal(JSON.stringify(np).includes("@"), false, "never an e-mail");
  assert.deepEqual(networkPeopleFrom({ ok: true, people: [{ name: "Ana", state: "joined", role: "admin" }] }).people, [{ name: "Ana", state: "joined" }], "an unknown role is dropped");
  assert.equal(await readNetworkPeople({ behindDoor: false, networkPeople: true, fetchImpl: async () => new Response("", { status: 404 }) }), null);
  assert.deepEqual(await readNetworkPeople({ behindDoor: false, networkPeople: true, fetchImpl: async () => new Response("", { status: 502 }) }), { failed: true });
});

test("members without agents are people too: the owner said beside their name, an invited one, an unnamed one; never twice", () => {
  const out = withNetworkPeople([{ key: "n:Ben", name: "Ben", you: false, role: "", email: "", count: null, locations: [], agents: [{ id: "a" }] }],
    { network: null, people: [{ name: "Rowan", state: "joined", role: "owner" }, { name: "Ben", state: "joined", role: "member" }, { name: "Sam", state: "invited" }, { name: "", state: "joined" }] });
  assert.deepEqual(out.map((p) => [p.name, p.role]), [["Ben", ""], ["Rowan", "Owner"], [PWORDS.unnamedMember, "Member"], ["Sam", "Invited"]], "joined before invited");
});

test("your own card links What I bring you (People › /people/you/notes); nobody else's does", () => {
  const you = { key: "n:you", name: "Maya", you: true, role: "", email: "", count: null, locations: [], agents: [] };
  const href = (/** @type {any} */ r) => `/people/${r.people.who}${r.people.notes ? "/notes" : ""}`;
  assert.match(toHtml(personCard(you, { href })), /data-bring-link><span class="or-person-lab">Needs you<\/span><a class="or-link" href="\/people\/you\/notes">What I bring you<\/a>/);
  assert.doesNotMatch(toHtml(personCard({ ...you, you: false, name: "Ben" }, { href })), /data-bring-link/);
});

test("the page decides by the door and the host's flags; the shell says whether there's a door", () => {
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /canOpenHere: !ctx\.behindDoor && !\(typeof ctx\.has === "function" && ctx\.has\("networkPeople"\)\)/);
  assert.match(src, /canOpen: read && ctx\.behindDoor \? canOpenRows\(/);
  assert.match(src, /netPeople: readNetworkPeople\(\{ behindDoor: !!ctx\.behindDoor, networkPeople: typeof ctx\.has === "function" && ctx\.has\("networkPeople"\) \}\)/);
  assert.match(src, /if \(route\.notes\) return bringMain\(el, route, ctx, signal\);/);
  const app = fs.readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(app, /get behindDoor\(\) \{ return !!S\.info\.signOut; \}/);
});

test("the signed-in owner is one card: their own, with the owner's agents and Owner; a member by their name isn't listed again", () => {
  // Never "Rowan (you)" with no agents above "Rowan · Owner" holding Rowan's own chat.
  const loc = (k) => ({ key: k, name: k, sub: "", kind: "chat", count: 1 });
  const you = { key: "n:you", name: "Rowan", you: true, role: "", email: "rowan@example.com", count: 0, locations: [], agents: [] };
  const owner = { key: "n:owner", name: "Rowan", you: false, role: "Owner", email: "", count: 1, locations: [loc("chat")], agents: [{ id: "a1" }] };
  const ben = { key: "n:Ben", name: "Ben", you: false, role: "", email: "", count: 1, locations: [loc("code")], agents: [{ id: "a2" }] };
  const one = oneYou([you, ben, owner], "Rowan");
  assert.deepEqual(one.map((p) => [p.name, p.you, p.role, p.agents.length]), [["Rowan", true, "Owner", 1], ["Ben", false, "", 1]]);
  assert.equal(one[0].count, 1);
  const priya = { ...owner, key: "n:priya", name: "Priya" };
  assert.deepEqual(oneYou([you, ben, priya], "Priya"), [you, ben, priya], "another owner: their card stays theirs, and Rowan's isn't Owner");
  assert.deepEqual(oneYou([you, ben], "Rowan")[0].role, "Owner", "the owner with no agents: their own card says Owner");
  // A collaborator too, never "Ben (you)" above "Ben" holding Ben's own agent: one card, no Owner.
  const benYou = { ...you, key: "n:you", name: "Ben", email: "ben@example.com" };
  const asBen = oneYou([benYou, ben, owner], "Rowan");
  assert.deepEqual(asBen.map((p) => [p.name, p.you, p.role, p.agents.length]), [["Ben", true, "", 1], ["Rowan", false, "Owner", 1]]);
  const np = { network: null, people: [{ name: "Rowan", state: "joined", role: "owner" }, { name: "Ben", state: "joined", role: "member" }] };
  assert.deepEqual(withNetworkPeople([you, ben], np).map((p) => p.name), ["Rowan", "Ben"], "never 'Rowan (you)' and 'Rowan'");
});

test("with no cards (a Core with no network), What I bring you is under On this machine for the person viewed; with a (you) card it's on the card", () => {
  const href = (/** @type {any} */ r) => `/people/${r.people.who}${r.people.notes ? "/notes" : ""}`;
  const two = { state: "ok", people: [{ id: "ben", name: "Ben" }, { id: "maya", name: "Maya" }] };
  const h = toHtml(peopleTpl({ ...base, people: two, persons: null, viewing: "ben", ctx: { href } }));
  assert.match(h, /data-bring-link>Needs you: <a class="or-link" href="\/people\/you\/notes">What I bring you<\/a>/);
  assert.doesNotMatch(toHtml(peopleTpl({ ...base, people: two, persons: null, viewing: null, ctx: { href } })), /data-bring-link/, "nobody viewed: nobody's notes");
  const you = { key: "n:you", name: "Ben", you: true, role: "", email: "", count: null, locations: [], agents: [] };
  assert.equal((toHtml(peopleTpl({ ...base, people: two, persons: [you], viewing: "ben", ctx: { href } })).match(/data-bring-link/g) ?? []).length, 1, "once, on the card");
});

// On the network itself (the host answers the members, no door) the members are the people and there's no machine: no "On this machine"
// panel, and never "listed elsewhere, not in this Studio".
test("on the network itself there's no On this machine panel, and the people aren't said to be elsewhere", () => {
  const base = { network: "Harbor", invite: "", people: { state: "ok", people: [] }, persons: [], ctx: { href: () => "/x" } };
  assert.match(toHtml(peopleTpl(base)), new RegExp(PWORDS.here));
  assert.doesNotMatch(toHtml(peopleTpl({ ...base, onNetwork: true })), new RegExp(PWORDS.here));
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const onNetworkOf = \(ctx\) => !ctx\?\.behindDoor && typeof ctx\?\.has === "function" && ctx\.has\("networkPeople"\) === true;/);
  assert.match(src, /np\?\.failed \|\| onNetworkOf\(ctx\) \? PWORDS\.netCant : PWORDS\.netElsewhere/, "on the network, a missing list says it couldn't be read");
  assert.match(src, /!networkKnown && !onNetworkOf\(ctx\) \?/, "and the network-unknown note never claims elsewhere there");
  assert.match(src, /onNetwork: onNetworkOf\(ctx\),/);
});

test("behind a door, a viewer with no name of their own is never the owner, and nobody sharing the owner's name takes the owner's card", () => {
  const loc = (k) => ({ key: k, name: k, sub: "", kind: "chat", count: 1 });
  const owner = { key: "n:owner", name: "Rowan", you: false, role: "Owner", email: "", count: 1, locations: [loc("chat")], agents: [{ id: "a1" }] };
  const nameless = { key: "you", name: PWORDS.you, you: true, role: "", email: "kit@example.com", count: 0, locations: [], agents: [] };
  assert.deepEqual(oneYou([nameless, owner], "Rowan", { named: false, mayOwn: false }), [nameless, owner], "the owner's card stays, and the viewer isn't Owner");
  const alsoRowan = { ...nameless, name: "Rowan" };
  const got = oneYou([alsoRowan, owner], "Rowan", { named: true, mayOwn: false });
  assert.deepEqual(got.map((p) => [p.name, p.you, p.role]), [["Rowan", true, ""], ["Rowan", false, "Owner"]], "a collaborator by the owner's name stays a collaborator");
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const atDoor = !!ctx\.behindDoor \|\| !!ctx\.ownDoor;/, "any door: the sign-in one or the host's own");
  assert.match(src, /const youName = atDoor \? String\(v\?\.name \?\? ""\) : String\(v\?\.name \|\| me\?\.name \|\| ""\);/, "behind a door: the door's name only, never this Studio's own person");
  assert.match(src, /oneYou\(persons, ownerName, \{ named: !!youName\.trim\(\), mayOwn: !atDoor \|\| ctx\.access === "owner" \}\)/);
});

test("on the network itself, a failed agents read still lists the members and says the network couldn't be reached", () => {
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /if \(\(!net \|\| net\.ok === false\) && onNetworkOf\(ctx\)\) \{/);
  assert.match(src, /persons: withNetworkPeople\(\[\], listed\), notes: \[PWORDS\.netCant\] \};/);
  // The page is the network's even then: its name comes from the members read, so the heading never says "the people who use this machine".
  assert.match(src, /return \{ network: String\(listed\?\.network\?\.name \?\? ""\)\.slice\(0, 120\), persons: withNetworkPeople/);
  assert.ok(toHtml(peopleTpl({ ...base, network: "Harbor team" })).includes(PWORDS.lede("Harbor team")));
  assert.doesNotMatch(toHtml(peopleTpl({ ...base, network: "Harbor team" })), new RegExp(PWORDS.ledeHere));
  const np = { network: null, people: [{ name: "Rowan", state: "joined", role: "owner" }, { name: "Ben", state: "joined", role: "member" }] };
  assert.deepEqual(withNetworkPeople([], np).map((p) => [p.name, p.role]), [["Rowan", "Owner"], ["Ben", "Member"]]);
});

test("'Only this computer' only where the host answers on this computer alone; otherwise anyone who reaches its address", async () => {
  assert.match(toHtml(canOpenList([], { here: true })), new RegExp(PWORDS.canOpenHere.slice(0, 30)));
  const reach = toHtml(canOpenList([], { here: "reach" }));
  assert.match(reach, /Anyone who can reach this Studio's address/);
  assert.doesNotMatch(reach, /Only this computer/);
  const { localOnly } = await import("../server/host.mjs");
  assert.equal(localOnly({ port: 7433, origins: [] }), true);
  assert.equal(localOnly({ port: 7433, origins: ["https://studio.example.ts.net"] }), false, "a tailnet address: other devices open it");
  assert.equal(localOnly({ port: 7433, origins: ["http://192.168.1.20:7433"] }), false, "a local network address too");
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /\? \(ctx\.ownDoor \? "door" : ctx\.has\?\.\("localOnly"\) \? true : "reach"\) : false,/);
  const host = fs.readFileSync(new URL("../server/host.mjs", import.meta.url), "utf8");
  assert.match(host, /\.\.\.\(localOnly\(cfg\) && !exposed\(\)\.length \? \{ localOnly: true \} : \{\}\)/);
});
