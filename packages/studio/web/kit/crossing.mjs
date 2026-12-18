// The crossing between openrig.ai's network and a Studio, the one copy both apps use.
//
// The one address of an agent on the network: /account?n=<network>&view=agents&agent=<name>[&section=conv|work|about]. The network page
// opens that agent's page from it (?tab= stays the Agents view's layout), so a reload, a pasted link and Studio's way back all land on the
// same agent. Pure: it imports nothing, and runs in a browser, a Worker and node alike.

/** The agent page's sections that an address may name; anything else is left out (the page opens its default). */
export const AGENT_SECTIONS = Object.freeze(["conv", "work", "about"]);

/**
 * An agent's address on the network, built on the network's own address (the switcher's url, which already names the network with ?n=, or
 * /account for a person's only network). Keeps that address's path and its n; drops any other view state it carried. "" when the network
 * address isn't an /account path (relative, or https), or there's no agent name: never a link to some other page.
 * @param {string} networkUrl  the network's address: an absolute https URL, or a site path starting /account
 * @param {string} agentName   the agent's name as the network shows it (its seat name)
 * @param {string} [section]   one of AGENT_SECTIONS
 */
export function networkAgentHref(networkUrl, agentName, section = "") {
  const name = String(agentName ?? "").trim();
  if (!name || name.length > 128) return "";
  let u;
  try { u = new URL(String(networkUrl ?? ""), "https://site.invalid"); } catch { return ""; }
  const relative = u.origin === "https://site.invalid";
  if (!relative && u.protocol !== "https:") return "";
  if (!/^\/account\/?$/.test(u.pathname)) return "";
  const n = u.searchParams.get("n");
  const q = new URLSearchParams();
  if (n) q.set("n", n);
  q.set("view", "agents");
  q.set("agent", name);
  if (AGENT_SECTIONS.includes(section)) q.set("section", section);
  const path = `/account?${q.toString()}`;
  return relative ? path : `${u.origin}${path}`;
}
