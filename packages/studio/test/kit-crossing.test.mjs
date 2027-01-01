// The crossing's one address for an agent on the network (kit/crossing.mjs) and Studio's way back to it (web/shell/crossing.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { networkAgentHref, AGENT_SECTIONS } from "../web/kit/crossing.mjs";
import { networkAgentLink } from "../web/shell/crossing.mjs";

test("networkAgentHref: the network's own address, with view=agents, the agent and an optional section; nothing else carried over", () => {
  assert.equal(networkAgentHref("https://app.openrig.ai/account?n=net1&view=people&tab=graph", "bakery-lead"),
    "https://app.openrig.ai/account?n=net1&view=agents&agent=bakery-lead");
  assert.equal(networkAgentHref("https://app.openrig.ai/account?n=net1", "bakery-lead", "work"), "https://app.openrig.ai/account?n=net1&view=agents&agent=bakery-lead&section=work");
  assert.equal(networkAgentHref("/account", "a b&c"), "/account?view=agents&agent=a+b%26c", "relative, a person's only network; the name encoded");
  assert.equal(networkAgentHref("/account?n=net1", "x", "graph"), "/account?n=net1&view=agents&agent=x", "an unknown section is left out");
  assert.deepEqual([...AGENT_SECTIONS], ["conv", "work", "about"]);
});

test("networkAgentHref refuses anything but an /account address over https (or relative), and an empty or overlong name", () => {
  for (const bad of ["http://app.openrig.ai/account?n=1", "https://app.openrig.ai/networks", "javascript:alert(1)", "https://evil.example/account/../x", ""])
    assert.equal(networkAgentHref(bad, "a"), "", bad);
  assert.equal(networkAgentHref("/account", ""), "");
  assert.equal(networkAgentHref("/account", "x".repeat(258)), "");
});

test("networkAgentHref takes an agent's whole address: the longest name on the network at its longest location, and a network's id", () => {
  // Red before: anything over 128 characters gave no link, so an agent with a long name and location had none.
  const local = `${"p".repeat(60)}-${"s".repeat(60)}@${"r".repeat(6)}`, location = `L${"o".repeat(63)}`, network = `n${"e".repeat(62)}`;
  for (const address of [`${local}@${location}`, `${local}@${location}@${network}`]) {
    assert.equal(networkAgentHref("/account?n=net1", address), `/account?n=net1&view=agents&agent=${encodeURIComponent(address)}`, `${address.length}`);
  }
  assert.equal(`${local}@${location}@${network}`.length, 257);
});

test("networkAgentLink: an arrow link to the agent's page on the network, escaped; none without an https network address or words", () => {
  const html = networkAgentLink({ network: { url: "https://app.openrig.ai/account?n=net1" }, seat: "bakery-lead", label: "bakery-lead on OpenRig Demo <network>", section: "conv" });
  assert.equal(html, `<a class="or-arrow" href="https://app.openrig.ai/account?n=net1&amp;view=agents&amp;agent=bakery-lead&amp;section=conv" data-network-agent-link>bakery-lead on OpenRig Demo &lt;network&gt;</a>`);
  assert.equal(networkAgentLink({ network: null, seat: "a", label: "x" }), "", "no list read");
  assert.equal(networkAgentLink({ network: { url: "" }, seat: "a", label: "x" }), "");
  assert.equal(networkAgentLink({ network: { url: "http://app.openrig.ai/account" }, seat: "a", label: "x" }), "");
  assert.equal(networkAgentLink({ network: { url: "https://app.openrig.ai/account" }, seat: "a", label: "" }), "", "no words, no link");
});
