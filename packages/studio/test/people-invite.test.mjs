// One invite for both: anyone admitted to a Studio behind a sign-in door invites from People
// itself (the door's POST /.openrig/signin/invite asks the network), never sent to another app. The box "Also add them to <network>" is
// CHECKED here; the full-control line sits under the form; the door's answer line says what they got.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { toHtml } from "./browser/tpl-string.mjs";
import { inviteHere, inviteThroughDoor, inviteFormTpl, peopleTpl, INVITE_WORDS, PWORDS, shownNetwork } from "../web/places/people/index.mjs";

const LIST = { here: "m-here", networks: [{ id: "net1", name: "Harbor", role: "owner", current: true, machines: [
  { id: "m-here", name: "harbor-box", kind: "hosted" }, { id: "r-mini", name: "rosa-mini", kind: "rig" }] }] };
const owner = { switcher: LIST, has: (k) => k === "owner", behindDoor: true };

test("anyone admitted to a Studio behind a sign-in door invites from here, owner or not", () => {
  assert.equal(inviteHere(owner), true);
  assert.equal(inviteHere({ ...owner, has: () => false }), true, "a collaborator invites too (the door records who did)");
  assert.equal(inviteHere({ ...owner, behindDoor: false }), false, "no door, no back-channel: the link");
  assert.equal(inviteHere({ ...owner, switcher: { ...LIST, here: "r-mini" } }), false, "an own computer: the network's link");
  // Core's shell has no such list (its chooser is the host's networks): the door alone decides.
  assert.equal(inviteHere({ ...owner, switcher: null }), true, "Core behind a door: the form");
  assert.equal(inviteHere({ behindDoor: true }), true, "Core's own ctx has no switcher at all");
  assert.equal(inviteHere({ switcher: null, behindDoor: false }), false, "Core on its own: the link");
});

test("the form: Email, Name, the network box CHECKED, Invite people, and the full-control line under it; Sending… while it goes", () => {
  const h = toHtml(inviteFormTpl({ network: "Harbor", machine: "General team", sending: false, line: "", bad: false }));
  assert.match(h, /<label>Email<input name="email" type="email"/);
  assert.match(h, /<label>Name \(optional\)<input name="name"/);
  assert.match(h, /<input type="checkbox" name="network" checked(="")? data-invite-network> Also add them to Harbor<\/label>/);
  assert.match(h, /<button class="or-btn primary" type="submit"[^>]*>Invite people<\/button>/);
  assert.match(h, /data-invite-control>They get full control of General team, as you have\.<\/p>/);
  assert.doesNotMatch(toHtml(inviteFormTpl({ network: "", machine: "General team", sending: false, line: "", bad: false })), /data-invite-network/, "no network known: no box");
  const busy = toHtml(inviteFormTpl({ network: "Harbor", machine: "General team", sending: true, line: "", bad: false }));
  assert.match(busy, /disabled[^>]*aria-busy="true"[^>]*>Sending…<\/button>|aria-busy="true"[^>]*disabled[^>]*>Sending…<\/button>/);
  assert.match(toHtml(inviteFormTpl({ network: "Harbor", machine: "General team", sending: false, line: "Sam can use Harbor and General team's Studio.", bad: false })),
    /<p class="or-notice" role="status" data-invite-said>Sam can use Harbor and General team&#39;s Studio\.<\/p>|<p class="or-notice" role="status" data-invite-said>Sam can use Harbor and General team's Studio\.<\/p>/);
  assert.equal(INVITE_WORDS.button, PWORDS.invite, "the one button label everywhere");
  assert.equal(INVITE_WORDS.alsoNetwork("Your network"), "Also add them to your network", "an unnamed network, mid-sentence");
  assert.equal(INVITE_WORDS.alsoNetwork("Harbor"), "Also add them to Harbor");
  assert.equal(INVITE_WORDS.alsoNetwork("A network on openrig.example"), "Also add them to a network on openrig.example", "the other placeholder (deskName)");
  assert.equal(INVITE_WORDS.alsoNetwork("Your networks team"), "Also add them to Your networks team", "a real name that only starts like one stays");
});

test("People's head: the in-Studio button opens the form (no link to another app); the link stays for everyone else", () => {
  const base = { network: "Harbor", invite: "https://cloud.example/account/people?ws=m-here", owner: true, people: null };
  const closed = toHtml(peopleTpl({ ...base, here: { open: false, machine: "General team", sending: false, line: "", bad: false } }));
  assert.match(closed, /<button class="or-btn primary" type="button" data-invite-open aria-expanded="false">/);
  assert.doesNotMatch(closed, /href="https:\/\/cloud\.example\/account\/people/, "never sent to another app");
  assert.doesNotMatch(closed, /data-invite-form/);
  assert.match(toHtml(peopleTpl({ ...base, here: { open: true, machine: "General team", sending: false, line: "", bad: false } })), /data-invite-form/);
  assert.match(toHtml(peopleTpl(base)), /<a class="or-btn primary" href="https:\/\/cloud\.example\/account\/people\?ws=m-here" data-invite>/, "no in-Studio invite: the link");
});

test("the door call: its header and JSON body; the door's line, or ours when it couldn't be asked or the sign-in ended", async () => {
  const calls = [];
  const fake = (status, body) => async (url, init) => { calls.push({ url, init }); return { status, json: async () => body }; };
  const ok = await inviteThroughDoor({ email: "sam@example.com", name: "Sam", network: true }, fake(200, { ok: true, done: "sent", net: "invited", line: "Sam can use Harbor and General team's Studio." }));
  assert.deepEqual(ok, { ok: true, line: "Sam can use Harbor and General team's Studio." });
  assert.equal(calls[0].url, "/.openrig/signin/invite");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers["x-openrig-request"], "invite");
  assert.equal(calls[0].init.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[0].init.body), { email: "sam@example.com", name: "Sam", network: true });
  assert.deepEqual(await inviteThroughDoor({ email: "x", name: "", network: false }, fake(200, { ok: false, why: "email", line: "Enter their email address." })), { ok: false, line: "Enter their email address." });
  assert.deepEqual(await inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, fake(401, { ok: false })), { ok: false, line: INVITE_WORDS.signIn });
  assert.deepEqual(await inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, fake(403, { ok: false, why: "ended" })), { ok: false, line: INVITE_WORDS.signIn });
  assert.deepEqual(await inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, fake(502, { ok: false, why: "unavailable" })), { ok: false, line: INVITE_WORDS.unknown }, "a 5xx may have sent it: never 'Nothing was sent'");
  assert.deepEqual(await inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, async () => { throw new TypeError("network"); }), { ok: false, line: INVITE_WORDS.unknown }, "no answer: it may have gone");
  assert.deepEqual(await inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, fake(200, { ok: true })), { ok: false, line: INVITE_WORDS.unknown }, "a 200 without the door's line doesn't say");
  assert.deepEqual(await inviteThroughDoor({ email: "a@b.invalid", name: "", network: false }, fake(400, { ok: false, why: "shape" })), { ok: false, line: INVITE_WORDS.failed }, "the door's own refusal: nothing was sent");
  assert.doesNotMatch(INVITE_WORDS.unknown, /Nothing was sent|Try again/);
  assert.ok(calls[0].init.signal, "the invite has the same bounded wait as the door's reads");
});

// The placeholder is known by the switcher's flag (the network's unnamed flag), not by its words; the words only without a flag.
test("the invite line lowercases by the switcher's unnamed flag; a real name that starts like a placeholder stays as typed", () => {
  assert.equal(INVITE_WORDS.alsoNetwork("Your network", true), "Also add them to your network");
  assert.equal(INVITE_WORDS.alsoNetwork("A network on the hill", false), "Also add them to A network on the hill", "flagged named: as typed");
  assert.equal(INVITE_WORDS.alsoNetwork("A network on openrig.example"), "Also add them to a network on openrig.example", "no flag (a door that sends none): by its words");
  const src = fs.readFileSync(new URL("../web/places/people/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const \{ network: shownNet, unnamed \} = shownNetwork\(ctx, now\?\.network\);/);
  assert.match(src, /\$\{INVITE_WORDS\.alsoNetwork\(network, unnamed\)\}/);
});
