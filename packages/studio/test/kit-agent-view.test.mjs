// Kit 1.21.0: one agent view for Studio and the network (agent-view.mjs): the same tabs in the same order, the same header line, and the
// same About rows with the same missing words, whichever entrance draws them.
import test from "node:test";
import assert from "node:assert/strict";
import { AWORDS, TABS, headerLine, aboutRows, ABOUT_KEYS } from "../web/kit/agent-view.mjs";

test("the tabs: Studio's full set in its order; a network agent gets Conversation, Work and About, never a Terminal", () => {
  assert.deepEqual(TABS.local.map((t) => AWORDS.tabs[t]), ["Conversation", "Terminal", "Work", "What it knows", "About"]);
  assert.deepEqual(TABS.network.map((t) => AWORDS.tabs[t]), ["Conversation", "Work", "About"]);
  assert.ok(TABS.network.every((t) => TABS.local.includes(t)), "the network's tabs are Studio's, in Studio's order");
  assert.ok(Object.isFrozen(TABS.network) && Object.isFrozen(AWORDS.tabs));
});

test("the header line: app · whose · on the network, leaving out what isn't known; nothing known reads 'Network agent'", () => {
  assert.equal(headerLine({ app: "ChatGPT", whose: "yours", network: "Greystone" }), "ChatGPT · yours · on the Greystone network");
  assert.equal(headerLine({ app: "Claude", network: "Greystone" }), "Claude · on the Greystone network");
  assert.equal(headerLine({ whose: "Maya's" }), "Maya's");
  assert.equal(headerLine({}), "Network agent");
  assert.equal(headerLine(), "Network agent");
});

test("About: Studio's rows in Studio's order; a missing fact reads Not shared or Not known as Studio's network page says it", () => {
  const rows = aboutRows({});
  assert.deepEqual(rows.map((r) => r.label), ["App", "Kind", "Whose", "Network", "Connected since", "Last check-in", "Picks up work", "Model", "Here you can"]);
  assert.deepEqual(rows.map((r) => r.key), [...ABOUT_KEYS]);
  assert.deepEqual(rows.map((r) => r.value), ["Not shared", "Not shared", "Not known", "Not known", "Not shared", "Not known", "Not known", "Not shared", "Not known"]);
  assert.ok(rows.every((r) => r.missing && r.sub === ""));
  const full = aboutRows({ app: "ChatGPT", kind: "Chat agent", whose: "Yours", network: "Greystone", connected: "9 Dec", lastCheckIn: "2 min ago",
    picksUp: "When you open it", model: "", hereYouCan: AWORDS.hereYouCanNetwork }, { app: "as the network records it", model: "never shown when missing" });
  assert.deepEqual(full.map((r) => [r.value, r.missing]).slice(0, 2), [["ChatGPT", false], ["Chat agent", false]]);
  assert.equal(full[0].sub, "as the network records it");
  assert.deepEqual([full[7].value, full[7].missing, full[7].sub], ["Not shared", true, ""], "a blank value is missing, and its sub isn't shown");
  assert.equal(aboutRows({ app: "   " })[0].value, "Not shared", "whitespace only is missing");
  assert.equal(full[8].value, "Message it and follow what you've sent it in Work. It has no terminal here.");
});

test("the About note names the agent", () => {
  assert.equal(AWORDS.aboutNote("chatgpt"), `What OpenRig knows about chatgpt. Anything it doesn't know reads "Not known"; anything the network doesn't share reads "Not shared". Its items are in Work.`);
});

test("Studio's network agent page draws from the kit: its tabs and its About labels are the kit's, in the kit's order", async () => {
  const { NET_TABS, networkAboutRows, netHeaderLine } = await import("../web/places/agents/index.mjs");
  assert.deepEqual(NET_TABS.map(([t, w]) => [t, w]), TABS.network.map((t) => [t, AWORDS.tabs[t]]));
  const rows = networkAboutRows({ name: "chatgpt", app: "chatgpt" }, { network: "Greystone" });
  assert.deepEqual(rows.map(([k]) => k), aboutRows({}).map((r) => r.label));
  assert.equal(rows.at(-1)[1], AWORDS.hereYouCanNetwork);
  assert.equal(netHeaderLine({ name: "x" }, ""), "Network agent", "the kit's header line when nothing is known");
});

test("the way back: Studio's network-agent page links to the same agent's page on openrig.ai, on the same section, only with an https network address", async () => {
  const { networkAgentLink } = await import("../web/shell/crossing.mjs");
  const net = { url: "https://app.openrig.ai/account?n=netaaaaaaaaaaaaaaaaaaaaaaaaaa", current: true };
  const html = networkAgentLink({ network: net, seat: "chatgpt", label: "Open on openrig.ai ↗", section: "about" });
  assert.match(html, /^<a class="or-arrow" href="[^"]*view=agents[^"]*agent=chatgpt[^"]*section=about[^"]*" data-network-agent-link>Open on openrig\.ai ↗<\/a>$/);
  assert.equal(networkAgentLink({ network: { url: "http://x" }, seat: "chatgpt", label: "x" }), "", "never a plain-http address");
  assert.equal(networkAgentLink({ network: null, seat: "chatgpt", label: "x" }), "", "no network read: no link");
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const netPage = ctx\.cloud\?\.site \? \{ url: `\$\{ctx\.cloud\.site\}\/account\$\{ctx\.cloud\.net \? `\?n=\$\{encodeURIComponent\(ctx\.cloud\.net\)\}` : ""\}` \} : null;\n\s*const back = networkAgentLink\(\{ network: netPage,/, "the network page places it from the network site's address and the network's id (ctx.cloud)");
});

test("the same crumb on both sides: Studio's network agent ends its breadcrumb with its own name, after its place", async () => {
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /\$\{NET_LOC\[where\]\}<\/a><\/li><li aria-current="page" data-crumb-agent>\$\{name\}<\/li><\/ol><\/nav>/);
});

test("a network never named reads 'on your network'; one kind word per app on both entrances", async () => {
  const { KINDS, kindOf } = await import("../web/kit/agent-view.mjs");
  assert.equal(headerLine({ app: "Claude Code", whose: "yours", network: "Your network" }), "Claude Code · yours · on your network");
  assert.equal(headerLine({ network: "your network" }), "on your network");
  assert.equal(headerLine({ app: "ChatGPT", network: "Greystone" }), "ChatGPT · on the Greystone network");
  assert.deepEqual(["chatgpt", "claude", "claude-code", "codex", "pi", "openrig", "hermes", "", null].map(kindOf),
    ["Chat agent", "Chat agent", "Coding agent", "Coding agent", "Coding agent", "Agent", "", "", ""]);
  assert.ok(Object.isFrozen(KINDS));
  const src = (await import("node:fs")).readFileSync(new URL("../web/places/agents/index.mjs", import.meta.url), "utf8");
  assert.match(src, /const NET_KIND = KINDS;/, "Studio's network page uses the kit's word");
});

test("headerLine: a network name that already ends in 'network' isn't followed by it again (the defaults: \"Ada's network\", \"OpenRig network\")", async () => {
  const { headerLine } = await import("../web/kit/agent-view.mjs");
  const on = (network) => headerLine({ app: "ChatGPT", whose: "yours", network });
  assert.equal(on("Lilypad"), "ChatGPT · yours · on the Lilypad network");
  assert.equal(on("Ada's network"), "ChatGPT · yours · on Ada's network");
  assert.equal(on("Ada’s network 2"), "ChatGPT · yours · on Ada’s network 2");
  assert.equal(on("OpenRig network"), "ChatGPT · yours · on the OpenRig network");
  assert.equal(on("Your network"), "ChatGPT · yours · on your network");
});
