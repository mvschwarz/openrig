// Studio's way back to the network: a link from Studio's page for a network agent to that agent's page on openrig.ai, at the one
// address both apps build (kit/crossing.mjs). The agent page places it; the words are the caller's. The network's https address comes
// from the caller (openrig.ai's origin and the network, as frame.mjs siteLinks knows them), so a Studio that doesn't know it shows no
// link rather than a guessed one.
import { esc } from "./html.mjs";
import { networkAgentHref } from "../kit/crossing.mjs";

/**
 * Where the link goes, or "" when there's nowhere to go: only to the network's https page.
 * @param {{ network: { url?: string } | null | undefined, seat: string, section?: string }} o (as networkAgentLink's)
 */
export function networkAgentLinkHref({ network, seat, section = "" }) {
  const url = String(network?.url ?? "");
  return /^https:\/\//.test(url) ? networkAgentHref(url, seat, section) : "";
}

/**
 * The link's HTML, or "" when there's nowhere to go.
 * @param {{ network: { url?: string } | null | undefined, seat: string, label: string, section?: string }} o
 *   network: the agent's network, with its https page (url); seat: the agent's address on that network (pod-seat@rig@location, as the
 *   network page keys it: ?view=agents&agent=<address>); label: the link's words; section: conv | work | about (the network page's section).
 */
export function networkAgentLink({ network, seat, label, section = "" }) {
  const href = label ? networkAgentLinkHref({ network, seat, section }) : "";
  return href ? `<a class="or-arrow" href="${esc(href)}" data-network-agent-link>${esc(label)}</a>` : "";
}
