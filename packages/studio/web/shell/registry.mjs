// The place registry (six places, Home first and default). A fifth place is one more import and entry here; nothing else in the shell changes.
import home from "../places/home/index.mjs";
import agents from "../places/agents/index.mjs";
import needs from "../places/needs/index.mjs";
import work from "../places/work/index.mjs";
import files from "../places/files/index.mjs";
import apps from "../places/apps/index.mjs";
import accounts from "../places/accounts/index.mjs";   // connect your accounts ("Sign-ins")
import people from "../places/people/index.mjs";   // People in every context (Invite people)
import settings from "../places/settings/index.mjs";   // a machine's OpenRig settings, read only (Core's browser-safe view)

export const PLACES = [home, agents, needs, work, people, files, apps, accounts, settings].sort((a, b) => a.order - b.order);

// A place can say when it belongs on this Studio (shown(info)); the rest are left out of the strip, the phone bar, badges and routing.
// A machine page shows only this machine's Agents and its Accounts (where its agents are signed in). A network-only Studio's host answers
// files, apps and signins false (each place's own shown()), and those three stay out. Settings stays: the network is managed there.
const MACHINE_PLACES = ["accounts", "agents"];
/** The places this Studio shows, for the host's info. @param {any} info @param {typeof PLACES} [places] */
export const shownPlacesFor = (info, places = PLACES) =>
  places.filter((p) => (typeof p.shown !== "function" || p.shown(info) === true) && (!info?.machinePage || MACHINE_PLACES.includes(p.id)));
/** Where a place this Studio doesn't show (or '/') opens: Accounts on a machine page, else Home, else (a Studio whose Home isn't shown: no
 *  folder for the Press) the first place it shows. @param {any} info @param {typeof PLACES} [places] */
export const landingFor = (info, places = PLACES) => {
  if (info?.machinePage) return "/accounts";
  const shown = shownPlacesFor(info, places);
  return shown.some((p) => p.id === "home") ? "/home" : `/${shown[0]?.id ?? "agents"}`;
};
