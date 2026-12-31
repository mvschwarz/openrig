// @ts-check
// A network agent's name and whose it is, from the network roster's label.
// Strict: only the roster's FIXED suffixes at the very end are recognised. Anything else keeps its whole text as the name and whose stays
// null (never guessed). Shared by the page and the host (the host reads the lead's own listed name with it).
import { kernelNameOf, KERNEL_TEAM } from "./kernel-team.mjs";   // a kernel agent's name is Studio's own, never parsed
const TEAM_LEAD = /^(.*\S)['’]s OpenRig team lead \(([^()\s]+)\)(?:; .*)?$/;
/** A kernel seat as people know it, from its address, by the kernel's one mapping (kernel-team.mjs kernelNameOf): this computer's own
 *  (pod-member@kernel) is "your Advisor"; another computer's (pod-member@kernel@location) is never "your", it reads "Advisor · location".
 *  null for any other seat or one the kernel doesn't name. @param {unknown} address */
export const kernelRole = (address) => { const name = kernelNameOf(address), loc = String(address ?? "").split("@")[2];
  return !name ? null : loc ? `${name} · ${loc}` : `your ${name}`; };
export const isTeamLeadLabel = (text) => typeof text === "string" && TEAM_LEAD.test(text);
/** @type {[RegExp, (m: RegExpExecArray) => string, number?][]} */
const SUFFIXES = [
  [/^(.*\S) \(the network owner['’]s agent\)$/, () => "The network owner's"],
  [/^(.*\S) \(([^()]*[^()\s])['’]s agent, owner\)$/, (m) => `${m[2]}'s`],
  [/^(.*\S) \(([^()]*[^()\s])['’]s agent, invited\)$/, (m) => `${m[2]}'s`],
  [/^(.*\S) \(a reviewer['’]s agent\)$/, () => "A reviewer's"],
  [/^(.*\S) \(the network['’]s shared agent\)$/, () => "The network's shared agent"],
  // The roster's team-lead label: "<Team>'s OpenRig team lead (<slug>); send work for <Team>'s team here". The listed
  // name is the slug; it's the team's own lead, so whose is the team's.
  [TEAM_LEAD, (m) => `${m[1]}'s`, 2],
];
// The roster label: a RECORDED app leads the label as '<App> · ' (the name, a space, U+00B7, a space),
// an exact match against this FIXED list, longest first; never on a person's Studio or a declared team lead. The network strips U+00B7 from every
// supplied name, so only this prefix can carry ' · '. Matched, it's the agent's app ({ id, name }); nothing else is ever parsed for an app.
export const APP_PREFIXES = Object.freeze([["Claude Code", "claude-code"], ["ChatGPT", "chatgpt"], ["Claude", "claude"], ["Codex", "codex"], ["Hermes", "hermes"], ["OpenRig", "openrig"]]);
export function splitRosterName(text) {
  let t = typeof text === "string" ? text : text == null ? "" : String(text);
  let app = null;
  const pre = APP_PREFIXES.find(([p]) => t.startsWith(`${p} \u00b7 `) && t.length > p.length + 3);
  if (pre) { app = { id: pre[1], name: pre[0] }; t = t.slice(pre[0].length + 3); }
  const withApp = (o) => (app ? { ...o, app } : o);
  for (const [re, whose, nameGroup] of SUFFIXES) {
    const m = re.exec(t);
    if (m) return withApp({ name: m[nameGroup ?? 1], whose: whose(m) });
  }
  return withApp({ name: t, whose: null });
}

/** A network agent's name as Studio shows it, by its address: a kernel agent's name is Studio's own ("<Name> · <its machine>", the network
 *  module's kernelNetName), with another person's machine name in it, so it's kept whole; any other agent's loses the network's label suffix.
 *  The one rule the page (netName, the agents tree) and the server (Work's titles, the sent list) name an agent by. */
export const listedName = (name, address) => {
  const n = typeof name === "string" ? name : name == null ? "" : String(name);
  return kernelNameOf(String(address ?? "")) ? n : splitRosterName(n).name || n;
};

// A roster field as plain text: control characters as spaces, trimmed, at most `max` (the network modules' own text()).
const netText = (/** @type {unknown} */ v, /** @type {number} */ max) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max) : "");
// A kernel's member on the network, by kernelNameOf (the one kernel mapping), the same on both network modules (core.mjs, server.mjs). The network's own label wins when it's a real name; a label
// that's only the seat, its logical id, seat@rig, the address or a bare kernel name ("Advisor", "Operator") isn't one. Otherwise another
// computer's Advisor, Operator or Queue worker reads "<Name> · <place>": the name the network gives its computer (runsOn.machine: the one
// its person gave it, or the machine's own name), unless that's only an id; else the address's location. The roster names no network's
// default Advisor, so none reads plain. This computer's own (own) reads its kernel name alone. Null for any other agent. The address stays
// the address.
const KERNEL_NAMES = Object.values(KERNEL_TEAM).map((m) => m.name);
// A machine name that's only an id: Core's machine id (host-<hex>), a bare hex or uuid, an IP address.
const ID_ONLY = /^(?:host-[0-9a-f]{6,}|[0-9a-f]{8,}(?:-[0-9a-f]{4,})*|(?:ip-)?\d{1,3}(?:[.-]\d{1,3}){3})$/i;
export const kernelNetName = (/** @type {any} */ s, /** @type {string} */ label, own = false) => {
  const session = String(s?.session ?? ""), k = kernelNameOf(session);
  if (!k) return null;
  const [seat, rig, location = ""] = session.split("@");
  // The network's label, without whose it is (that's read from the label itself): a real name is that name; only its seat or kernel name
  // is no name. What this returns is shown whole (listedName), so a label's suffix never rides along.
  const named = label ? splitRosterName(label).name || label : "";
  if (named && ![seat, seat.replace("-", "."), `${seat}@${rig}`, session, ...KERNEL_NAMES].includes(named)) return named;
  if (own) return k;
  const machine = netText(s?.runsOn?.machine, 80), place = (machine && !ID_ONLY.test(machine) && !machine.includes("@") ? machine : "") || location;
  return place ? `${k} · ${place}` : k;
};

/** A paired machine's name (Core names it by its configured name, else its hostname, else its rig name; never
 *  "Unnamed machine"). The name Studio's machine list carries when it has one; where it has none yet (Core's host entry names no machine),
 *  the one rig its agents run in, the last of Core's own fallbacks; else its id in home's registry, the name it was paired under. One rule
 *  for the Agents tree and the server's agent reads, so a machine has one name on every surface.
 *  @param {string | null | undefined} name Studio's name for it ("Unnamed machine" counts as none) @param {string} id @param {any[] | undefined} agents */
export function pairedNameOf(name, id, agents) {
  const n = String(name ?? "").trim();
  if (n && n !== "Unnamed machine") return n;
  const rigs = [...new Set((Array.isArray(agents) ? agents : []).map((a) => String(a?.rig ?? "").trim()).filter(Boolean))];
  return rigs.length === 1 ? rigs[0] : String(id ?? "");
}
