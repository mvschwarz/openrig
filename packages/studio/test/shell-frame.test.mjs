// The one Studio shell (web/shell/frame.mjs): the chooser (this computer's own network enrollments, or Core's binding), openrig.ai's
// links, and the account menu, as the HTML app.mjs puts in <openrig-shell>'s slots.
import test from "node:test";
import assert from "node:assert/strict";
import { WORDS, agoWords, placesHtml, accountHtml, siteLinks, toolsHtml, helpHtml, peopleHtml, chooserOf, deskCurrent, chooserHref } from "../web/shell/frame.mjs";
import { readFileSync } from "node:fs";

const T = Date.UTC(2026, 11, 3, 20, 0);
const A = { id: "a", name: "Harbor", site: "openrig.ai", connected: true }, B = { id: "b", name: "Rosa lab", site: "openrig.ai", connected: true };
const C = { id: "c", name: "", site: "test.openrig.ai", connected: false };

test("the chooser button: a network's name, No network, or nothing while it isn't known; never the machine's name", () => {
  assert.deepEqual(chooserOf({ read: true, hasNetwork: false }), { name: "", none: true, state: "" }, "no network at all: No network");
  assert.deepEqual(chooserOf({ read: false }), { name: "", none: false, state: "" }, "not read yet: never claims No network");
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true }), { name: "Not connected", none: false, state: "off" }, "on a network it can't name: Not connected, never blank");
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true, networks: [A] }), { name: "Harbor", none: false, state: "ok" }, "one connected: its name");
  assert.equal(chooserOf({ read: true, hasNetwork: true, networks: [A, B] }).name, "Harbor", "several: the first connected");
  assert.equal(chooserOf({ read: true, hasNetwork: true, networks: [A, B], chosen: "b" }).name, "Rosa lab", "several: the one chosen in this browser");
  assert.equal(chooserOf({ read: true, hasNetwork: true, networks: [A, C], chosen: "c" }).name, "Harbor", "a choice that isn't connected now: the first connected");
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true, networks: [{ ...A, connected: false }, C] }), { name: "Not connected", none: false, state: "off" }, "joined, none connected");
  assert.equal(chooserOf({ read: true, hasNetwork: true, networks: [{ ...A, name: "" }] }).name, "A network on openrig.ai", "a connected one openrig.ai hasn't named: never blank");
  assert.equal(chooserOf({ read: true, hasNetwork: true, networks: [{ id: "u", name: "", site: "openrig.ai", connected: true, unnamed: true }] }).name, "Your network");
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true, networks: [A], stale: true }), { name: "Harbor", none: false, state: "idle" }, "openrig.ai out of reach: the kept name, grey");
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true, networks: [C], stale: true }), { name: "Not connected", none: false, state: "off" });
});

test("the chooser names the network this Studio's team is bound to; 'Not connected' only with no live connection", () => {
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true, bound: "Bench" }), { name: "Bench", none: false, state: "ok" });
  assert.deepEqual(chooserOf({ read: true, hasNetwork: false, bound: "Bench" }), { name: "", none: true, state: "" }, "no live connection: never a name");
  assert.deepEqual(chooserOf({ read: true, hasNetwork: true, networks: [{ ...A, connected: false }], bound: "Bench" }), { name: "Bench", none: false, state: "ok" }, "the live binding wins over a list with nothing connected");
  assert.equal(chooserOf({ read: true, hasNetwork: true, networks: [{ ...A, name: "" }], bound: "Bench", boundId: "a" }).name, "Bench", "an unnamed enrollment that is the bound network: its name");
});

test("the chooser's list: this computer's enrollments with their state; a connected one can be chosen, a not-connected one can't", () => {
  const desk = placesHtml({ desk: [A, B, C], chosen: "b" });
  assert.match(desk, /^<h2 slot="places">Your networks<\/h2>/);
  assert.match(desk, /<a slot="places" href="#" data-place="network" data-choose-network="a"><span class="or-dot idle" aria-hidden="true"><\/span><span>Harbor<\/span><small>Connected<\/small><\/a>/);
  assert.match(desk, /<a slot="places" href="#" aria-current="page" data-place="network" data-choose-network="b"><span class="or-dot working"/);
  assert.match(desk, /<a slot="places" aria-disabled="true" data-place="network"><span class="or-dot hollow" aria-hidden="true"><\/span><span>A network on test\.openrig\.ai<\/span><small>Not connected<\/small><\/a>/);
  assert.ok(desk.indexOf("Rosa lab") < desk.indexOf("A network on"), "in the host's order: connected first");
  assert.equal(placesHtml({ desk: [] }), "", "no enrollments, no openrig.ai address: nothing");
  assert.equal(placesHtml({ desk: [], networksHref: "https://app.invented.example/networks" }), '<a slot="places" href="https://app.invented.example/networks" data-all-networks>All networks →</a>');
  assert.match(placesHtml({ desk: [A], networksHref: "https://app.invented.example/networks" }), /<hr slot="places"><a slot="places" href="https:\/\/app\.invented\.example\/networks" data-all-networks>/);
  assert.doesNotMatch(placesHtml({ desk: [A] }), /data-all-networks|<hr/, "no href: no All networks link");
  const at = new Date(2026, 11, 4, 16, 20), now = new Date(2026, 11, 4, 18, 0);
  assert.match(placesHtml({ desk: [A], stale: true, asOf: at.toISOString(), now }), /data-switcher-foot>Couldn(&#39;|')t reach openrig\.ai\. Showing your networks as of 4:20 PM\.<\/p>/);
  assert.match(placesHtml({ desk: [C], stale: true, asOf: null, now }), /data-switcher-foot>Couldn(&#39;|')t reach openrig\.ai\.<\/p>/, "never answered: no time to give");
  assert.doesNotMatch(placesHtml({ desk: [A], stale: false }), /data-switcher-foot/, "a fresh answer: no footer");
  assert.doesNotMatch(placesHtml({ desk: [A], stale: true, asOf: at.toISOString(), now }), /or-dot working/, "as last known: no green");
});

test("a network the host gives an address for is a link to it, and the host's current one is the current one", () => {
  const P = { id: "p", name: "Harbor", site: "app.invented.example", connected: true, href: "/home?n=p" };
  const Q = { id: "q", name: "Linden", site: "app.invented.example", connected: true, href: "/home?n=q", current: true };
  const list = placesHtml({ desk: [P, Q], chosen: "p" });
  assert.match(list, /<a slot="places" href="\/home\?n=p" data-place="network" data-network-link="p">/);
  assert.match(list, /<a slot="places" href="\/home\?n=q" aria-current="page" data-place="network" data-network-link="q">/, "current: true wins over this browser's choice");
  assert.doesNotMatch(list, /data-choose-network/, "a link, not a choice kept in place");
  assert.equal(deskCurrent([P, Q], "p"), Q);
  // Only a path on this origin or an https address; anything else is the choice kept in place, as before.
  for (const bad of ["javascript:alert(1)", "//elsewhere.example/x", "/\\elsewhere", "http://elsewhere.example/", 7]) assert.equal(chooserHref(bad), "", String(bad));
  // A browser drops tabs and line breaks from a URL, so a path carrying one could leave this origin ("/\t/elsewhere" reads as "//elsewhere").
  for (const bad of ["/\u0009/elsewhere.example", "/\u000a/elsewhere.example", "/\u000d/elsewhere.example", "/home\u0000", "https://\u0009elsewhere.example/", "https://"])
    assert.equal(chooserHref(bad), "", JSON.stringify(bad));
  // The page's own in-place route never takes a network link: the browser opens that network's page.
  const appSrc = readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8");
  assert.match(appSrc, /t\.tagName === "A" && !e\.defaultPrevented && t\.dataset\.networkLink === undefined\)/);
  assert.equal(chooserHref("https://app.invented.example/home?n=p"), "https://app.invented.example/home?n=p");
  assert.match(placesHtml({ desk: [{ ...P, href: "javascript:alert(1)" }] }), /href="#" aria-current="page" data-place="network" data-choose-network="p"/);
});

test("openrig.ai's links: from the Studio's account link, else its enrollments and Core's binding; Help is openrig.dev's docs before either", () => {
  const acct = { account: { href: "https://app.invented.example/account?n=net-h" } };
  const l = siteLinks(acct);
  assert.deepEqual(l, { account: "https://app.invented.example/account?n=net-h", help: "https://app.invented.example/account?view=help&n=net-h", networks: "https://app.invented.example/networks",
    plan: "https://app.invented.example/account?view=plan&n=net-h", invite: "https://app.invented.example/account?view=people&n=net-h", addHosted: "https://app.invented.example/account?view=places&n=net-h",
    site: "https://app.invented.example", net: "net-h" });
  assert.equal(siteLinks({ account: { href: "https://app.invented.example/account" } }).plan, "https://app.invented.example/account?view=plan", "no network in the link: openrig.ai picks it");
  assert.equal(siteLinks({ account: { href: "http://evil.example/account" } }).help, "https://openrig.dev/docs", "only an https account link names openrig.ai");
  assert.equal(siteLinks({}).help, "https://openrig.dev/docs", "no account link: Help still goes somewhere");
  // No account link: the enrollment on the hub's domain, with Core's bound network; else the connected one, with no network named.
  const desk = { networks: [{ id: "e1", site: "app.openrig.ai", connected: true }], boundId: "net-core", boundHub: "network-mcp.openrig.ai" };
  assert.equal(siteLinks({}, desk).invite, "https://app.openrig.ai/account?view=people&n=net-core");
  assert.equal(siteLinks({}, { networks: [{ id: "e1", site: "app.openrig.ai", connected: true }] }).invite, "https://app.openrig.ai/account?view=people");
  assert.equal(siteLinks({}, { networks: [{ id: "e1", site: "not a host", connected: true }] }).site, "", "a site that isn't a host name is never linked");
});

test("the account menu: who, Account, Plan & billing, All networks; Viewing as; Your mode. Same tab, kit avatar", () => {
  const links = siteLinks({ account: { href: "https://app.invented.example/account?n=net1" } });
  const viewing = peopleHtml({ people: [{ id: "p1", name: "Maya" }, { id: "p2", name: "Sam" }], state: "ok", cur: "p1", source: "default" });
  const h = accountHtml({ email: "maya@example.com", links, choosable: true, viewing, mode: true });
  const order = ["data-menu-email", ">Account<", ">Plan &amp; billing<", ">All networks<", ">Viewing as<", 'data-person="p1"', ">Your mode<", ">At my desk<"].map((k) => h.indexOf(k));
  assert.ok(order.every((i, n) => i > 0 && (n === 0 || i > order[n - 1])), `in order: ${order}`);
  assert.match(h, /^<span slot="header-actions" class="ors-actions"><or-menu label="Your account"><details class="or-menu st-acct" data-account-menu><summary class="or-avatar" id="youbtn" aria-label="Your account" title="Signed in as maya@example\.com">M<\/summary>/);
  assert.doesNotMatch(h, /target=/, "openrig.ai's pages open in this same tab");
  assert.doesNotMatch(h, /data-menu-network/, "no network line: this Studio has no list to name one from");
  assert.match(h, /<button type="button" aria-pressed="false" disabled>Away <small>· Coming soon<\/small><\/button>/, "only Away is coming soon");
  assert.match(h, /data-person="p1" aria-current="true"><span class="st-mgrow">Maya<small>this browser's default<\/small>/);
  assert.equal(helpHtml(links.help), '<a slot="help" class="ors-help" href="https://app.invented.example/account?view=help&amp;n=net1">Help</a>', "Help is its own slot");
  assert.doesNotMatch(accountHtml({ email: "maya@example.com", links, choosable: false }), /Viewing as|Your mode/, "one person, no mode: neither row");
  const local = accountHtml({ name: "Maya", links: siteLinks({}) });
  assert.match(local, /class="or-avatar" id="youbtn" aria-label="Your account">M</); assert.doesNotMatch(local, /Account<|All networks|Plan/, "no account link: no openrig.ai links");
  assert.equal(helpHtml(""), "");
  assert.match(peopleHtml({ state: "loading" }), /Finding the people/); assert.match(peopleHtml({ state: "failed" }), /data-people-retry/);
});

test("the tool strip: shown sections only, the open one marked, a badge where there's a count", () => {
  const h = toolsHtml([{ id: "home", label: "Home", glyph: "home" }, { id: "needs", label: "Needs you", glyph: "bell" }], "needs", { needs: 3 }, (g) => `<i>${g}</i>`);
  assert.match(h, /<a slot="tools" href="\/home" data-place="home"><i>home<\/i><span class="t">Home<\/span><\/a>/);
  assert.match(h, /data-place="needs" aria-current="page"><i>bell<\/i><span class="t">Needs you<\/span><span class="badge">3<\/span><\/a>/);
});

test("agoWords: '<2 hours ago>'", () => {
  assert.equal(agoWords(T, T), "just now"); assert.equal(agoWords(T - 60e3, T), "1 minute ago"); assert.equal(agoWords(T - 5 * 60e3, T), "5 minutes ago");
  assert.equal(agoWords(T - 3600e3, T), "1 hour ago"); assert.equal(agoWords(T - 26 * 3600e3, T), "1 day ago"); assert.equal(agoWords(T - 72 * 3600e3, T), "3 days ago");
});

test("the shell reads no per-viewer network list and keeps no copy of one: the chooser draws from the host's info alone", () => {
  const app = readFileSync(new URL("../web/shell/app.mjs", import.meta.url), "utf8"), frame = readFileSync(new URL("../web/shell/frame.mjs", import.meta.url), "utf8");
  for (const gone of ["/.openrig/signin", "studio-switcher", "readSwitcher", "openrig_retry", "studio:switcher:"]) {
    assert.ok(!app.includes(gone) && !frame.includes(gone), gone);
  }
  // Whether a door stands in front (People invites in place there) is the host's info too, its Sign out, never a list the shell reads.
  assert.match(app, /get behindDoor\(\) \{ return !!S\.info\.door \|\| !!S\.info\.signOut; \}/);
  assert.equal((app.match(/behindDoor/g) ?? []).length, 1, "only that getter");
  assert.match(app, /chooserOf\(\{ hasNetwork: S\.info\.network === true \|\| S\.info\.networkUnknown === true, read: true,/);
  assert.equal(WORDS.places, "Your networks");
});
