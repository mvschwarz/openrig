// Add a location (the Agents sidebar's "+ Add a location"): three ways, in this order, each a name and one line. Connect a computer you
// run opens this Studio's own step where it can link one itself, else openrig.ai's rig path; Connect a chat app and Add a Hosted machine
// open openrig.ai. openrig.ai's links open in a new tab, carry the network (n=), and carry the way back (back=) only from a loopback or a
// hosted https Studio, never a tailnet name. When this machine's OpenRig isn't answering, everyone reads one line with openrig.ai's way in.
// Everyone admitted gets the same ways, owner or not: there is no "Only <owner> can…" line.
// The page itself is drawn here (lit-html read as text: test/browser/tpl-string.mjs); test/browser/machines.mjs draws it in a browser.
import test from "node:test";
import assert from "node:assert/strict";
import { fakeEl } from "./browser/tpl-string.mjs";
import { addLocationView, backParam, addLinks, VWORDS } from "../web/places/agents/views.mjs";
import { MWORDS } from "../web/places/agents/machines.mjs";
import agentsPlace from "../web/places/agents/index.mjs";
import { siteLinks } from "../web/shell/frame.mjs";

const SITE = "https://app.invented.example";
const CLOUD = siteLinks({ account: { href: `${SITE}/account?n=net1` } });
const HERE = (/** @type {boolean} */ owner, extra = {}) => ({ ok: true, requests: [], here: { name: "harbor-box", owner, ownerName: "Maya" }, ...extra });
const ctxOf = (/** @type {any} */ o = {}) => ({ lead: null, workspace: "harbor-box", cloud: CLOUD, has: (/** @type {string} */ k) => k === "owner" && o.owner !== false,
  href: (/** @type {any} */ t) => (t.agent ? `/agents/${encodeURIComponent(t.agent)}${t.tab ? `?tab=${t.tab}` : ""}` : "/"),
  api: async (/** @type {string} */ p) => (p === "/api/places/link/requests" ? o.link ?? HERE(o.owner !== false) : {}), ...o.ctx });

/** The page at that address, drawn. */
async function draw(at, o = {}) {
  const had = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: at }, configurable: true, writable: true });
  try {
    const el = fakeEl({}), ac = new AbortController();
    await addLocationView(/** @type {any} */ (el), { agent: "add-machine", tab: "conv" }, ctxOf(o), ac.signal);
    ac.abort();
    return el.innerHTML;
  } finally { if (had) Object.defineProperty(globalThis, "location", had); else delete (/** @type {any} */ (globalThis)).location; }
}
/** Each choice as drawn: [key, the link's href, target, its name as shown]. */
const choices = (/** @type {string} */ h) => [...h.matchAll(/<div class="ad-card[^"]*" data-add-choice="([a-z]+)"[^>]*>(.*?)<\/div>/g)].map(([, k, row]) => {
  const a = /<a class="or-row-link" href="([^"]*)"((?: target="_blank" rel="noopener")?)><b>([^<]*)<\/b><\/a>/.exec(row);
  return [k, a ? a[1].replace(/&amp;/g, "&") : "", a?.[2] ? "_blank" : "", a ? a[3] : (/<b>([^<]*)<\/b>/.exec(row)?.[1] ?? "")];
});
const back = (/** @type {string} */ page) => `&back=${encodeURIComponent(page)}`;

test("the words, as agreed", () => {
  assert.deepEqual([VWORDS.addTitle, VWORDS.addLede], ["Add a location", "Where should your next agents run?"]);
  assert.deepEqual([VWORDS.addComputer, VWORDS.addComputerWhat], ["Connect a computer you run", "Your Mac or a server with OpenRig. Its agents join this list."]);
  assert.deepEqual([VWORDS.addChat, VWORDS.addChatWhat], ["Connect a chat app", "Claude, ChatGPT, Gemini or Grok. Connect it once on openrig.ai."]);
  assert.deepEqual([VWORDS.addHosted, VWORDS.addHostedWhat], ["Add a Hosted machine", "We run it for you, from $20 a month."]);
  assert.equal(`${VWORDS.notAnswering("harbor-box")}, or ${VWORDS.addFromSite}`, "harbor-box isn't answering right now. Try again in a moment, or add from openrig.ai ↗");
  assert.equal("onlyOwnerAdds" in VWORDS, false, "no 'Only <owner> can add' line: anyone admitted adds");
  assert.equal(VWORDS.addNoNetwork, "Connect this Studio to a network on openrig.ai first.");
  assert.equal("noLead" in MWORDS, false, "'Only the owner can add computers.' is gone: the owner read it too");
});

test("the owner on a self-hosted Studio on loopback: three ways in order, this Studio's own step first, openrig.ai's with the way back", async () => {
  const page = "http://127.0.0.1:7480/agents/add-machine";
  const h = await draw(`${page}#top`);
  assert.match(h, /<h1 class="v2-title">Add a location<\/h1><p class="v2-sub">Where should your next agents run\?<\/p>/);
  assert.deepEqual(choices(h), [
    ["computer", "/agents/add-machine?tab=computer", "", "Connect a computer you run"],
    ["chat", `${SITE}/account?n=net1&connect=add${back(page)}`, "_blank", "Connect a chat app"],
    ["hosted", `${SITE}/account/add-machines?n=net1${back(page)}`, "_blank", "Add a Hosted machine"]]);
  for (const what of [VWORDS.addComputerWhat, VWORDS.addChatWhat, VWORDS.addHostedWhat.replace("$", "\\$")]) assert.match(h, new RegExp(`<span class="sub">${what.replace(/\./g, "\\.")}</span>`));
  assert.doesNotMatch(h, /Only the owner|data-not-owner|data-not-answering|data-add-no-network/);
  assert.doesNotMatch(h, /class="or-btn"/, "plain links, no orange button");
  // localhost too, and its query rides along (never the #).
  assert.equal(backParam("http://localhost:7433/agents/add-machine?x=1#y"), back("http://localhost:7433/agents/add-machine?x=1"));
});

test("the owner on a Hosted Studio: the same three ways, openrig.ai's with the way back", async () => {
  const page = "https://harbor.invented.example/agents/add-machine";
  assert.deepEqual(choices(await draw(page)), [
    ["computer", "/agents/add-machine?tab=computer", "", "Connect a computer you run"],
    ["chat", `${SITE}/account?n=net1&connect=add${back(page)}`, "_blank", "Connect a chat app"],
    ["hosted", `${SITE}/account/add-machines?n=net1${back(page)}`, "_blank", "Add a Hosted machine"]]);
});

test("a Studio on a tailnet name (or any other address) gets no back=", async () => {
  const h = await draw("https://rosa-mini.example.ts.net:9440/agents/add-machine");
  assert.deepEqual(choices(h).map(([k, href]) => [k, href]), [["computer", "/agents/add-machine?tab=computer"], ["chat", `${SITE}/account?n=net1&connect=add`], ["hosted", `${SITE}/account/add-machines?n=net1`]]);
  assert.doesNotMatch(h, /back=/);
  for (const at of ["http://rosa-mini.example.ts.net:7433/x", "https://box.TS.NET/x", "http://192.168.1.5:7433/agents", "http://mac-mini:7433/agents", "", "not a url"]) assert.equal(backParam(at), "", at);
});

test("someone who isn't the owner (a collaborator, a reviewer): the same three ways, this Studio's own step first, and no 'Only' line", async () => {
  const page = "http://127.0.0.1:7480/agents/add-machine";
  for (const link of [undefined, { ok: true, requests: [], here: { name: "harbor-box" } }]) {
    const h = await draw(page, { owner: false, ...(link ? { link } : {}) });
    assert.deepEqual(choices(h), [
      ["computer", "/agents/add-machine?tab=computer", "", "Connect a computer you run"],
      ["chat", `${SITE}/account?n=net1&connect=add${back(page)}`, "_blank", "Connect a chat app"],
      ["hosted", `${SITE}/account/add-machines?n=net1${back(page)}`, "_blank", "Add a Hosted machine"]], JSON.stringify(link));
    assert.doesNotMatch(h, /Only |data-not-owner/);
  }
});

test("a link place that couldn't be read (an older Studio host, 404): openrig.ai's three ways for everyone, and no 'Only' line", async () => {
  const page = "http://127.0.0.1:7480/agents/add-machine";
  for (const owner of [true, false]) {
    const h = await draw(page, { owner, link: { ok: false, status: 404, why: "That place has no server here." } });
    assert.deepEqual(choices(h), [
      ["computer", `${SITE}/account?n=net1&connect=rig${back(page)}`, "_blank", "Connect a computer you run"],
      ["chat", `${SITE}/account?n=net1&connect=add${back(page)}`, "_blank", "Connect a chat app"],
      ["hosted", `${SITE}/account/add-machines?n=net1${back(page)}`, "_blank", "Add a Hosted machine"]], String(owner));
    assert.doesNotMatch(h, /Only |data-not-owner|data-not-answering/);
  }
});

test("this machine's OpenRig isn't answering: one line for everyone, openrig.ai's way in, the three ways, and no 'Only'", async () => {
  const page = "http://127.0.0.1:7480/agents/add-machine";
  const rig = `${SITE}/account?n=net1&connect=rig${back(page)}`;
  // server/places/link.mjs requests: Core didn't answer its link requests (ok:false, with here, whatever it says about the viewer).
  const down = (/** @type {boolean} */ owner) => ({ ok: false, why: "This machine couldn't start the link just now. Try again in a minute.", here: { name: "harbor-box", owner, ownerName: "Maya" } });
  const seen = [];
  for (const [owner, link] of [[true, down(true)], [false, down(false)], [true, { ok: false, status: 503, why: "Not now" }], [false, { ok: false }]]) {
    const h = await draw(page, { owner, link });
    const line = /<p class="v2a-note" role="status" data-not-answering>(.*?)<\/p>/.exec(h)?.[1] ?? "";
    assert.equal(line, `harbor-box isn't answering right now. Try again in a moment, or <a class="or-link" href="${rig.replace(/&/g, "&amp;")}" target="_blank" rel="noopener">add from openrig.ai ↗</a>`);
    assert.deepEqual(choices(h).map(([k, href, target]) => [k, href, target]), [["computer", rig, "_blank"], ["chat", `${SITE}/account?n=net1&connect=add${back(page)}`, "_blank"], ["hosted", `${SITE}/account/add-machines?n=net1${back(page)}`, "_blank"]]);
    assert.doesNotMatch(h, /Only |data-not-owner/);
    seen.push(h);
  }
  assert.equal(seen[0], seen[1], "the owner and anyone else read the same page");
  // No openrig.ai link to give: the line ends there, with no dead link.
  const bare = await draw(page, { link: down(true), ctx: { cloud: siteLinks({}, null) } });
  assert.match(bare, /data-not-answering>harbor-box isn't answering right now\. Try again in a moment\.<\/p>/);
});

test("no network (or no openrig.ai): said in one line, never a broken link", async () => {
  for (const cloud of [{ ...CLOUD, net: "" }, siteLinks({}, null)]) {
    const h = await draw("http://127.0.0.1:7480/agents/add-machine", { ctx: { cloud } });
    assert.deepEqual(choices(h), [["computer", "/agents/add-machine?tab=computer", "", "Connect a computer you run"], ["chat", "", "", "Connect a chat app"], ["hosted", "", "", "Add a Hosted machine"]]);
    assert.equal(h.match(/data-add-no-network/g)?.length, 1);
    assert.match(h, /data-add-no-network>Connect this Studio to a network on openrig\.ai first\.</);
  }
  assert.equal(addLinks({ site: SITE, net: "" }, "http://127.0.0.1:1/"), null);
  assert.equal(addLinks({ site: "", net: "net1" }, "http://127.0.0.1:1/"), null);
  assert.equal(addLinks({ site: SITE, net: "a b" }, "")?.hosted, `${SITE}/account/add-machines?n=a%20b`, "the network id is encoded");
});

test("siteLinks names openrig.ai's origin and the current network for the page's own links", () => {
  assert.deepEqual([CLOUD.site, CLOUD.net], [SITE, "net1"]);
  assert.deepEqual([siteLinks({}, null).site, siteLinks({}, null).net], ["", ""]);
  assert.deepEqual([siteLinks({ account: { href: `${SITE}/account?n=net-h` } }, null).site, siteLinks({ account: { href: `${SITE}/account?n=net-h` } }, null).net], [SITE, "net-h"]);
});

test("Connect a computer you run is the add-machine route's own step (tab=computer), nobody else's", () => {
  assert.equal(agentsPlace.parse(["add-machine"], { tab: "computer" })?.tab, "computer");
  assert.equal(agentsPlace.href({ agent: "add-machine", tab: "computer" }), "/add-machine?tab=computer");
  assert.equal(agentsPlace.parse(["lead@team"], { tab: "computer" })?.tab, "conv");
});

test("the cards draw at once (the page stood blank ~10 s): openrig.ai's ways are links straight away; Connect a computer waits on this machine with the waiting mark; each card says what a click does", async () => {
  const page = "http://127.0.0.1:7480/agents/add-machine";
  let answer = (/** @type {any} */ _v) => {};
  const slow = new Promise((r) => { answer = r; });
  const had = Object.getOwnPropertyDescriptor(globalThis, "location");
  Object.defineProperty(globalThis, "location", { value: { href: page }, configurable: true, writable: true });
  try {
    const el = fakeEl({}), ac = new AbortController();
    const done = addLocationView(/** @type {any} */ (el), { agent: "add-machine" }, ctxOf({ ctx: { api: async () => slow } }), ac.signal);
    await new Promise((r) => setTimeout(r, 0));
    const before = el.innerHTML;
    assert.match(before, /data-add-choices>/, "drawn before the answer, not yet ready"); assert.doesNotMatch(before, /data-ready/);
    assert.match(before, /data-add-choice="computer"[^>]*>[\s\S]*?Checking this machine…/, "the computer card waits, with the kit's mark");
    assert.match(before, /data-add-choice="chat"[\s\S]*?<a class="or-row-link" href="https:\/\/app\.invented\.example\/account\?n=net1&amp;connect=add/);
    assert.match(before, /Continue on openrig\.ai ↗/);
    answer(HERE(true)); await done;
    assert.match(el.innerHTML, /data-add-choices data-ready/); assert.match(el.innerHTML, /data-add-choice="computer"[\s\S]*?Set it up here →/);
    ac.abort();
  } finally { if (had) Object.defineProperty(globalThis, "location", had); else delete (/** @type {any} */ (globalThis)).location; }
});

test("without a network, the two openrig.ai cards look unavailable and say so on the card, never a dead link", async () => {
  const h = await draw("http://127.0.0.1:7480/agents/add-machine", { ctx: { cloud: null } });
  for (const k of ["chat", "hosted"]) assert.match(h, new RegExp(`<div class="ad-card ad-dis" data-add-choice="${k}" aria-disabled="true">[\\s\\S]*?Needs a network`));
  assert.match(h, /data-add-no-network>Connect this Studio to a network on openrig\.ai first\.</);
});

test("no account link: Core's network id on the enrolled site that shares its hub's domain; the enrollments' own ids are never a network's", () => {
  const nets = [{ id: "neti-stage", name: "", site: "app-stage.rigs.example", connected: false }, { id: "neti-team", name: "", site: "app.openrig.ai", connected: false }];
  const c = siteLinks({}, { networks: nets, boundId: "netz8tn", boundHub: "network-mcp.openrig.ai" });
  assert.deepEqual([c.site, c.net], ["https://app.openrig.ai", "netz8tn"]);
  const l = addLinks(c, "https://fleet.invented.example/agents/add-machine");
  assert.ok(l && l.chat.startsWith("https://app.openrig.ai/account?n=netz8tn&connect=add") && l.hosted.startsWith("https://app.openrig.ai/account/add-machines?n=netz8tn"));
  const stage = siteLinks({}, { networks: nets, boundId: "netq", boundHub: "network-mcp.rigs.example" });
  assert.deepEqual([stage.site, stage.net], ["https://app-stage.rigs.example", "netq"]);
  // No binding: the connected enrollment's site, but no network named, so Add a location still says it needs one (never an enrollment id as n=).
  const loose = siteLinks({}, { networks: [{ ...nets[0], connected: true }, nets[1]] });
  assert.deepEqual([loose.site, loose.net], ["https://app-stage.rigs.example", ""]); assert.equal(addLinks(loose, "https://x.example/a"), null);
  assert.deepEqual([siteLinks({}, { networks: nets, boundId: "n1", boundHub: "hub.elsewhere.example" }).net, siteLinks({}, { networks: [] }).site], ["", ""], "nothing to match: nothing made up");
});

test("the host says Core's bound network's hub host beside its id (networkBoundHub), never anything that isn't a host name", async () => {
  const { boundInfo } = await import("../server/host.mjs");
  assert.deepEqual(boundInfo({ network: { id: "netz8tn", name: "Harbor", hub: "network-mcp.openrig.ai" } }), { networkName: "Harbor", networkBoundId: "netz8tn", networkBoundHub: "network-mcp.openrig.ai" });
  assert.equal("networkBoundHub" in boundInfo({ network: { id: "n", name: "N", hub: "https://x/<y>" } }), false);
});
