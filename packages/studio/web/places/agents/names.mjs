// @ts-check
// A network agent's name and whose it is, from the network roster's label.
// Strict: only the roster's FIXED suffixes at the very end are recognised. Anything else keeps its whole text as the name and whose stays
// null (never guessed). Shared by the page and the host (the host reads the lead's own listed name with it).
import { kernelNameOf } from "./kernel-team.mjs";   // a kernel agent's name is Studio's own, never parsed
const TEAM_LEAD = /^(.*\S)['’]s OpenRig team lead \(([^()\s]+)\)(?:; .*)?$/;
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
