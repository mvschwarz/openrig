// The place registry (six places, Home first and default). A fifth place is one more import and entry here; nothing else in the shell changes.
import home from "../places/home/index.mjs";
import agents from "../places/agents/index.mjs";
import needs from "../places/needs/index.mjs";
import work from "../places/work/index.mjs";
import files from "../places/files/index.mjs";
import apps from "../places/apps/index.mjs";
import accounts from "../places/accounts/index.mjs";   // connect your accounts ("Sign-ins")
import people from "../places/people/index.mjs";   // People in every context (Invite people)
import settings from "../places/settings/index.mjs";   // a machine's OpenRig settings (Core's browser-safe view); this computer's change here

export const PLACES = [home, agents, needs, work, people, files, apps, accounts, settings].sort((a, b) => a.order - b.order);
