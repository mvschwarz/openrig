// @ts-check
// Accounts place: everything this machine's agents use, connected in one place (Claude, Codex, GitHub, 1Password, Vercel, Tailscale), one card
// each: what it is, its state, who it's signed in as, and the one action.
// It calls the providers this machine already runs, same-origin through the host: the agents' sign-ins and Tailscale (/api/signin*,
// the Sign in provider) and 1Password (/api/hosts/project-secrets*). Nothing here holds a code, token or key past the one request it's in.
// Layout: one card per service on the kit's parts (its mark in the kit's logo tile, the name
// and what it is, the state as a word with its dot at the right, the sentence, the actions at the right); a service that isn't signed in
// draws first on the kit's urgent card; the sidebar lists the services with their state under this location's name. Only the layout
// changed: every request, confirm, done line and who can act is as it was. Remove, Disconnect
// and Leave ask in place before they send the same request they sent before.
// The accounts are the room's: anyone admitted adds, Uses, removes, signs out or signs in again on any account, finishes or cancels a
// sign-in someone else started, and connects 1Password, Vercel and Tailscale. Each account says who added it (Sign in's addedBy), as a
// record, never as a rule. A provider that still refuses a read or a change says so in its own words, as it sent them.
import { html, render, nothing, repeat, mount, trusted } from "../../shell/tpl.mjs";
import { namesOf } from "../../live-log.mjs";   // the one naming rule (Live's): two with one short name read apart
import { waiting } from "../../kit/waiting.mjs";   // one way to say a view is waiting on a read
import { installConfirm } from "../../kit/confirm.mjs";
import { logoParts } from "../../kit/logos.mjs";
import { esc } from "../../shell/html.mjs";
import { sinceWords } from "../../shell/times.mjs";
import { hereName } from "../agents/machines.mjs";
import { fleetSigninsTpl } from "./fleet.mjs";   // the other machines' sign-ins, one section each
import { hereSubOf } from "../agents/locations.mjs";
import { announceSignIn, askKeyOf } from "../agents/signin-banner.mjs";   // The after-sign-in event, across tabs
import { signinEvidence, signinLostWithAccount } from "../agents/recovery.mjs";
import { pairedMachines, hasPaired } from "../../shell/paired.mjs";

const W = Object.freeze({
  title: "Sign-ins", lede: "The services your agents sign in to. Each one takes a minute to connect.",
  // The board's lede, because sign-ins belong to a machine; the plain one only when the location has no name yet.
  // The machine's name alone in a sentence; the sidebar's "<name> · your computer" marker stays in the sidebar.
  ledeAt: (/** @type {string} */ where) => `The services your agents on ${where} sign in to. Each one takes a minute to connect.`,
  // A provider read that answered 403 with no words of its own (an older app on this machine): said plainly, never as a failed check.
  readRefused: "This machine's apps didn't share this service's state with Studio. Updating OpenRig on this machine brings it here.",
  // A change a provider refused with no words of its own.
  refused: "That change didn't go through on this machine.",
  couldnt: "Couldn't check this account just now.", tryAgain: "Try again", restart: "Start a new sign-in", cancel: "Cancel",
  // A Studio with no sign-in runtime (the host says signin_unset): not a failed read, so no "Couldn't check". Said once, above the cards.
  // With other machines paired and no agents here, where the agents are is said too.
  unset: "This Studio doesn't manage sign-ins: your agents use their own, on this computer.",
  // The Sign in app without Python 3 (the host says signin_no_python): what's missing and how to install it, once. The agents keep their own
  // sign-ins meanwhile; 1Password doesn't need Python.
  noPython: "Sign-ins needs Python 3 on this machine, and it isn't installed. Install it from python.org/downloads (on a Mac, xcode-select --install also installs it; on Ubuntu or Debian, sudo apt install python3), then restart OpenRig. 1Password works without it.",
  // Sign-ins turned off on purpose (studio.json's apps list leaves out "accounts"): what's off, and the existing way back. Never "Couldn't check".
  accountsOff: "Sign-ins is turned off on this machine: this Studio's studio.json doesn't list the Sign-ins app (\"accounts\"), so your agents use their own sign-ins here. To turn it back on, add \"accounts\" to the apps list in studio.json and restart OpenRig.",
  // With machines paired, each one's sign-ins show below in its own section, with where to sign in on it (fleet.mjs).
  unsetFleet: (/** @type {string} */ here) => `Sign-ins here are for ${here}, which runs no agents. Your other machines' sign-ins are below; each signs in on its own machine.`,
  notYet: "Not finished yet. Finish signing in on OpenAI's page, then check again.",
  // After a sign-in, the agents that were waiting for it are started again.
  startedWaiting: (n) => `Started ${n === 1 ? "the agent that was" : `the ${n} agents that were`} waiting for this sign-in.`,
  // Started though Core couldn't check everything a fresh start needs (#5247's unknown): named, with Core's own warnings.
  startedUnchecked: (/** @type {string} */ who, /** @type {string[]} */ w) => `For ${who}, some of what it needs couldn't be checked first: ${w.join(" ")}`,
  // An agent that had worked and then sat at 'Not logged in' gets one message from Studio to carry on.
  toldWaiting: (n) => `Told ${n === 1 ? "the agent that was" : `the ${n} agents that were`} waiting for this sign-in to carry on.`,
  // Core says this provider refused the sign-in some agents had, even if this page reads
  // it signed in. The other line (agents waiting for a sign-in they never had) is mine by the two tests.
  stoppedWorking: (/** @type {string} */ p, /** @type {string} */ where, /** @type {string} */ who) => `Your ${p} sign-in stopped working on ${where}. ${who} can't work until you sign in again.`,
  waitingFor: (/** @type {string} */ p, /** @type {string} */ who) => `${who} can't work until ${p} is signed in.`,
  checking: (/** @type {string} */ p, /** @type {string} */ where) => `Checking ${p}'s sign-in${where ? ` on ${where}` : ""}…`,
  stoppedChip: "Stopped working",
  whoOf: (/** @type {string[]} */ names) => (names.length <= 3 ? (names.length === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`) : `${names.length} agents`),
  // Name them when there are 3 or fewer, so the person knows which page to open; the count above 3.
  someNotStarted: (names) => {
    const n = names.length, who = n <= 3 ? (n === 1 ? names[0] : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`) : `${n} agents waiting for this sign-in`;
    return `${who} didn't start. Restart ${n === 1 ? "it" : "them"} from ${n === 1 ? "its" : "their"} page in Agents.`;
  },
  // Where this Studio has no sign-in of its own (Core's Studio on a person's computer), the agents use the coding agent's own sign-in on this
  // computer: said as that, never "not available yet" while the team runs on it.
  // Before Claude is signed in, the model this machine's lead actually runs (Core's
  // node, read the way About reads it) and that it uses the person's own Claude plan. No promise of an amount of work or fit for a plan.
  leadModel: (/** @type {string} */ lead, /** @type {string} */ model) => `${lead} runs on Claude ${model} and uses your Claude plan's allowance.`,
  ownSignin: (/** @type {string} */ app, /** @type {string} */ how) => `Your agents use ${app}'s own sign-in on this computer. To change it, sign in again with ${how} in a terminal.`,
  claude: { name: "Claude", what: "Your agents use this Claude account.", none: "Not signed in yet.", start: "Sign in with Claude",
    open: "Open Claude's sign-in page →", paste: "Paste the code Claude shows you here.", finish: "Finish", finishing: "Signing in…",
    // No comma before "since", and the shared date shape (when() below).
    // The account it signed in as, when the Sign in app names one; never the app's own name ("Signed in as Claude.").
    // Nothing when it would only repeat the chip ("Signed in · Signed in." with no account or time known: a staged login).
    signedIn: (who, when) => (who || when ? `Signed in${who ? ` as ${who}` : ""}${when ? ` since ${when}` : ""}.` : ""), again: "Sign in again", add: "+ Add another Claude account",
    // The sign-in worked and the account is saved, but putting it in place for the agents didn't finish (placingOf): said as that, with
    // the one way on, never as a login that ended elsewhere.
    placingFailed: (/** @type {string} */ who) => `Signed in${who ? ` as ${who}` : ""}, but your agents couldn't switch to it yet.`,
    // Half done and stopped: nothing is running; the next account action (Finish) completes it. Never said as work in progress.
    placingUnfinished: (/** @type {string} */ who) => `Switching your agents to ${who || "this account"} stopped before it finished. Finish completes it.`, finishPlacing: "Finish" },
  codex: { name: "Codex", what: "Your agents use Codex with this ChatGPT account.", none: "Not signed in yet.", start: "Sign in with ChatGPT",
    open: "Open OpenAI's sign-in page →", type: "Type this code there:", back: "This page notices when you're done.", check: "Check",
    signedIn: (label) => (label ? `Signed in. Your agents use the account called ${label}.` : ""), add: "+ Add another ChatGPT account" },
  // GitHub: the agents' own GitHub sign-in on this machine (the Sign in app's GitHub sign-in, through GitHub's command-line tool, gh). A device
  // sign-in: GitHub's page and a code typed there; this page notices when it's done. Sign out removes the login from this machine only: it
  // can't end it at GitHub, so the words say where to.
  github: { name: "GitHub", what: "Your agents use GitHub to read your code and push their changes.", none: "Not signed in yet.", start: "Sign in with GitHub",
    open: "Open GitHub's sign-in page →", type: "Type this code there:", back: "This page notices when you're done.",
    signedIn: (/** @type {string} */ who) => `Signed in${who ? ` as ${who}` : ""}. Your agents can read your repositories and push their changes.`,
    // gh signed in, but pointing git at it failed (the provider's gitSetup: false): reads work, pushes may not.
    gitNotSet: "Git on this machine isn't using this sign-in yet, so your agents' pushes may not go through. Start a new sign-in to set it up again.",
    // A login is saved here but GitHub didn't confirm it just now (offline, or a revoked login): never "Signed in".
    unconfirmed: (/** @type {string} */ who) => `A GitHub sign-in${who ? ` for ${who}` : ""} is saved on this machine, but GitHub didn't confirm it just now.`,
    noCli: "GitHub's command-line tool (gh) isn't installed on this machine. Install it from cli.github.com (on a Mac: brew install gh), then come back here.",
    notHere: "Signing in to GitHub isn't set up on this machine.",
    expired: "That code expired before it was approved. Start a new sign-in.", declined: "The sign-in was declined on GitHub. Start a new sign-in to try again.",
    failed: "The sign-in didn't start. Try again.",
    signOutAsk: (/** @type {string} */ who) => `Sign out of ${who}? Your agents on this machine can't read or push to GitHub until you sign in again.`,
    signedOut: (/** @type {string} */ who) => `Signed out of ${who} on this machine. It's still allowed at GitHub: to end it there too, revoke GitHub CLI in GitHub's settings.`,
    revoke: { href: "https://github.com/settings/applications", label: "GitHub's Applications settings" },
    signOutFailed: "That sign-out didn't finish on this machine. Try again." },
  used: "used by your agents", use: "Use this one", remove: "Remove",
  // Who added it is the Sign in app's addedBy (the verified e-mail), never a name the page holds; none recorded (added outside this page,
  // or before Sign in kept it) is said as not known. A record only: anyone admitted changes any account.
  addedBy: (/** @type {string} */ who) => `added by ${who}`, addedNone: "who added it isn't known", you: "you",
  whatBy: { claude: (/** @type {string} */ who) => `Your agents use this Claude account, added by ${who}.`,
    codex: (/** @type {string} */ who) => `Your agents use Codex with this ChatGPT account, added by ${who}.` },
  whatNone: { claude: "Your agents use this Claude account. Who added it isn't known.", codex: "Your agents use Codex with this ChatGPT account. Who added it isn't known." },
  // Another person's sign-in that's still open, where an older Sign in sent it without its link or code. who: their e-mail. Start a new
  // sign-in (beside it) takes it over.
  othersSignin: (/** @type {string} */ who, /** @type {string} */ app) => `${who} is signing in to ${app} on this machine right now. To take it over, start a new sign-in.`,
  // An open sign-in someone else started, with its steps: anyone admitted finishes it. who: their e-mail.
  startedBy: (/** @type {string} */ who) => `Started by ${who}.`,
  someoneElse: "Someone else",
  // Sign out of the account the agents use: every stored copy of that login leaves this machine.
  // It can't end the sign-in at the provider, so the done line says exactly where to (both vendors rename
  // their settings pages often).
  signOut: "Sign out",
  // Sign out stops nothing that's already running (agents keep their login in memory until they restart or refresh it), so
  // the words say so.
  // Sign out, by provider: ChatGPT's "Log out of all devices"
  // does NOT cover Codex CLI (OpenAI's own help article), and a running Claude agent stops at once when its sign-in goes. With a Sign in
  // that reports accounts.signoutEnds, Sign out also ends the sign-in at the provider and removes copies only once that's proven; an older Sign
  // in only removes this machine's copies, and its words say just that.
  // Claude: a running Claude agent isn't stopped by a sign-out, it answers "Not logged in". Said so.
  signOutAsk: {
    codex: (/** @type {string} */ who, /** @type {boolean} */ ends) => ends
      ? `Sign out of ${who}? This ends the sign-in at OpenAI too. Agents already running may keep working for a little while before OpenAI stops them. Agents that need Codex won't work until you sign in again.`
      : `Sign out of ${who}? Agents that start from now on can't use it. Agents already running keep it until they restart, so restart them to stop it now. Agents that need Codex won't work until you sign in again.`,
    claude: (/** @type {string} */ who, /** @type {boolean} */ ends) => ends
      ? `Sign out of ${who}? This ends the sign-in at Anthropic too. Agents using it can't use Claude from then on: they'll answer "Not logged in" until you sign in again.`
      : `Sign out of ${who}? Agents using it can't use Claude from then on: they'll answer "Not logged in" until you sign in again.`,
  },
  logOutAll: "Claude's Settings › Account › Log out of all devices (this signs you out of Claude everywhere, including your own laptop and phone)",
  signedOut: {   // an older Sign in (no revoke): this machine only
    codex: (/** @type {string} */ who) => `Signed out of ${who} on this machine. Agents already running keep it until they restart.`,
    claude: (/** @type {string} */ who) => `Signed out of ${who} on this machine. Agents that were using it now answer "Not logged in" until you sign in again. To end this sign-in everywhere, also go to ${W.logOutAll}.`,
  },
  ended: {   // revoke "ended": ended at the provider and proven, then every copy removed
    codex: (/** @type {string} */ who) => `Signed out of ${who}, and the sign-in was ended at OpenAI, so no saved copy can start an agent. Agents already running may keep working for a little while before OpenAI stops them.`,
    claude: (/** @type {string} */ who) => `Signed out of ${who}, and the sign-in was ended at Anthropic. Agents that were using it now answer "Not logged in" until you sign in again.`,
  },
  notConfirmed: {   // revoke "notConfirmed": nothing removed, never "signed out"
    codex: "We couldn't confirm this sign-in has ended at OpenAI. Nothing was removed from this machine. Check this machine is online, then sign out again.",
    claude: "We couldn't confirm this sign-in has ended at Anthropic. Nothing was removed from this machine. Check this machine is online, then sign out again. If it keeps failing, you can also end it in Claude's Settings › Account › Log out of all devices (this signs you out of Claude everywhere, including your own laptop and phone).",
  },
  removeAnyway: "Remove from this machine anyway",
  removeAnywayAsk: {
    codex: (/** @type {string} */ who) => `Remove ${who} from this machine without confirming the sign-in has ended at OpenAI? Agents already running may keep using it until they restart. Other saved copies may still work until the sign-in expires, and Studio can't end it later.`,
    claude: (/** @type {string} */ who) => `Remove ${who} from this machine without confirming the sign-in has ended at Anthropic? Your agents here will answer "Not logged in" until you sign in again. Other saved copies may still work until the sign-in expires, and Studio can't end it later. You can still end it in Claude's Settings › Account › Log out of all devices (this signs you out of Claude everywhere, including your own laptop and phone).`,
  },
  // Said after an incomplete remove-anyway: the incomplete words first, then this.
  notConfirmedTail: { codex: "Studio couldn't confirm whether the sign-in ended at OpenAI.", claude: "Studio couldn't confirm whether the sign-in ended at Anthropic." },
  removedUnconfirmed: { codex: (/** @type {string} */ who) => `Removed ${who} from this machine. Studio couldn't confirm whether the sign-in ended at OpenAI. Other saved copies may still work.`,
    claude: (/** @type {string} */ who) => `Removed ${who} from this machine. Studio couldn't confirm whether the sign-in ended at Anthropic. Other saved copies may still work.` },
  nothingOnline: (/** @type {string} */ who) => `Signed out of ${who} on this machine. There was no online sign-in to end.`,
  // Anything Sign out had to leave is an INCOMPLETE sign-out, never "signed out".
  signedOutIncomplete: (/** @type {string} */ who, /** @type {number} */ n, /** @type {string | null} */ where) => `${who} is signed out of your agents, but ${n} saved ${n === 1 ? "copy" : "copies"} couldn't be removed from this machine. Ask your OpenRig operator to remove ${n === 1 ? "it" : "them"}${where ? `, and to end this sign-in everywhere, also go to ${where}` : ""}.`,
  // Still the agents' account after Sign out (a refresh or a switch landed in between): never "signed out": it's the agents who are signed in, not the person.
  stillSignedIn: (/** @type {string} */ who) => `Your agents are still signed in as ${who}. Restart them, then sign out again.`,
  settingsPath: { codex: null, claude: "Claude's Settings › Account › Log out of all devices (this signs you out of Claude everywhere, including your own laptop and phone)" },   // none for Codex: no ChatGPT setting covers it
  // A login signed out here that's the agents' again without a sign-in on this page. Said without a cause: a running
  // agent's refresh, Core's switch or a sign-in in a terminal all look the same from here.
  cameBack: (/** @type {string} */ who) => `${who} is signed in again on this machine. Restart your agents, then sign out again.`,
  // Core's one identity rule: two people in one ChatGPT Team workspace are two accounts. A saved sign-in of that
  // workspace that names no person can't be told apart, so Sign out keeps it and says so.
  unsureKept: (/** @type {number} */ n) => `${n} other saved ${n === 1 ? "sign-in" : "sign-ins"} for the same ChatGPT workspace couldn't be told apart from it, so ${n === 1 ? "it was" : "they were"} kept. Ask your OpenRig operator to check ${n === 1 ? "it" : "them"}.`,
  signedOutUnsure: (/** @type {string} */ who) => `${who} is signed out of your agents.`,
  // The sign-in is gone but the account's name stayed in the agents' settings (locked or unreadable as
  // settings), or that settings file is a link, so who's signed in can't be told and nothing was removed.
  accountLeft: (/** @type {string} */ who, /** @type {string} */ app) => `${who} is signed out of your agents, but the account's name is still in their ${app} settings. Try again in a minute.`,
  accountLeftTail: (/** @type {string} */ app) => `The account's name is still in your agents' ${app} settings. Try again in a minute.`,
  configLinked: (/** @type {string} */ app) => `Your agents' ${app} settings file on this machine can't be read as a plain file (it may be a link), so Studio can't tell who they're signed in as, and nothing was removed. Ask your OpenRig operator to make it a plain file.`,
  // The "other" sign-out found the agents' sign-in changed between the read and the removal: nothing was removed.
  // otherLeft: for a Claude sign-in set up outside this page. An API key's own line is otherKeyLeft.
  otherChanged: "Your agents' sign-in changed just now, so nothing was removed. Refresh the page, then sign out again if you still want to.",
  otherLeft: (/** @type {number} */ n) => `${n} saved ${n === 1 ? "copy" : "copies"} of it couldn't be removed from this machine. Ask your OpenRig operator to remove ${n === 1 ? "it" : "them"}.`,
  // An API key signed out here with copies left behind: one combined line, leading with the console,
  // because deleting the key there is what stops every copy.
  otherKeyLeft: (/** @type {number} */ n) => `Your agents no longer use this key, but ${n} saved ${n === 1 ? "copy" : "copies"} of it couldn't be removed from this machine. Delete the key in your OpenAI console so no copy works anywhere, and ask your OpenRig operator to remove ${n === 1 ? "it" : "them"}.`,
  // A Codex sign-in that can't be told apart from the one saved for its workspace.
  ambiguous: (/** @type {string} */ who) => `That sign-in can't be told apart from ${who}, which is already saved for the same ChatGPT workspace, so it wasn't saved. To use it instead, sign out of ${who} first, then sign in again.`,
  // The agents' Codex sign-in file isn't a sign-in (damaged, or not a login): no Sign out is offered for it.
  notASignin: "Your agents' Codex sign-in file can't be read as a sign-in. Nothing here changes it. Ask your OpenRig operator to check it.",
  // A sign-in that isn't one of these accounts (set up outside this page: an API key, or a Claude sign-in with no account named).
  otherAsk: { codex: "Sign out of your agents' Codex sign-in that was set up outside this page? Agents already running keep it until they restart.",
    claude: "Sign out of your agents' Claude sign-in that was set up outside this page? Agents using it can't use Claude from then on: they'll answer \"Not logged in\" until you sign in again." },
  otherAskEnds: { claude: "Sign out of your agents' Claude sign-in that was set up outside this page? This ends the sign-in at Anthropic too. Agents using it can't use Claude from then on: they'll answer \"Not logged in\" until you sign in again." },   // 0.2.90
  otherOut: {
    codex: "Removed your agents' key from this machine. To stop the key working anywhere, delete it in your OpenAI console.",
    claude: "Signed out of your agents' Claude sign-in on this machine. To end it everywhere, also go to Claude's Settings › Account › Log out of all devices (this signs you out of Claude everywhere, including your own laptop and phone).",
  },
  otherLink: { codex: { href: "https://platform.openai.com/api-keys", label: "Open your OpenAI API keys" }, claude: { href: "https://claude.ai/settings/account", label: "Open Claude's settings" } },
  signedOutLink: { codex: null, claude: { href: "https://claude.ai/settings/account", label: "Open Claude's settings" } },
  // The agents' sign-in is gone but saved copies remain (a /logout in a terminal, or Core's own switch): never inferred as a sign-out
  // (Core rewrites auth.json outside our lock), so it's said plainly, with Sign out per saved account and no
  // Use. Said without claiming a cause.
  loginGone: (/** @type {string} */ name) => `Your agents aren't signed in to ${name} any more. That can happen after /logout in a terminal. These saved sign-ins are still on this machine:`,
  signOutAskSaved: (/** @type {string} */ who) => `Sign out of ${who}? Its saved sign-in is removed from this machine.`,
  // A Sign in with accounts.signoutEnds ends a saved account at the provider too.
  signOutAskSavedEnds: { codex: (/** @type {string} */ who) => `Sign out of ${who}? This ends the sign-in at OpenAI too, and its saved sign-in is removed from this machine.`,
    claude: (/** @type {string} */ who) => `Sign out of ${who}? This ends the sign-in at Anthropic too, and its saved sign-in is removed from this machine.` },
  op: { name: "1Password", what: "Your agents read your project's secrets from 1Password, through a service account you control.",
    paste: "Paste a 1Password service account token. It's stored on this machine and never shown again.", connect: "Connect",
    connected: (n) => `Connected. ${n} secret${n === 1 ? "" : "s"} your agents can use:`,
    // A token that's only been saved isn't a connection until a real check passes (as Connections says).
    saved: (n) => `Saved, not checked yet. ${n} secret${n === 1 ? "" : "s"} set up for your agents:`,
    failed: (n) => `Saved, but the last check didn't pass. ${n} secret${n === 1 ? "" : "s"} set up for your agents:`, add: "+ Add a secret", disconnect: "Disconnect",
    notHere: "Not available on this machine yet. It comes with the next update." },
  vercel: { name: "Vercel", what: "Your agents deploy with a Vercel token you keep in 1Password.", step1: "Create a token in Vercel →",
    step2: "Save it in 1Password.", step3: "Add it here as VERCEL_TOKEN = op://…", set: "Set up. Your agents can deploy to Vercel.",
    notSet: "Not set up yet.", needsOp: "Connect 1Password first, then come back here." },
  ts: { name: "Tailscale", what: "Put this machine on your own Tailscale network, so your devices can reach its agents.",
    notInstalled: "Tailscale isn't installed on this machine.", notRunning: "Tailscale isn't running on this machine.",
    signedOut: "Not connected.", join: "Join your Tailscale network",
    // Said before joining: what a tailnet already allows, whatever Studio links.
    reach: "On your tailnet, every device on it can reach this machine's agents and terminals, whether or not you link it. To narrow that, add a Tailscale access rule.", joinKey: "Join with this key", useKey: "Use an auth key instead", keyNote: "Pasted once and not kept.",
    approve: "Approve this machine in Tailscale to finish.", admin: "Waiting for your Tailscale admin to approve this machine.",
    connected: (net, machine, ip, n) => `On ${net} as ${machine}${ip ? ` (${ip})` : ""}. ${n} device${n === 1 ? "" : "s"} online.`,
    off: "Tailscale is turned off on this machine.",
    // Joining from Studio isn't switched on here (the provider's off: true). It didn't run Tailscale, so it can't say whether it's running.
    offHere: "Joining a Tailscale network from Studio isn't switched on for this machine, so Studio hasn't checked whether Tailscale is running. To join from here, ask your operator agent to switch it on.", operator: "Run this once on the machine, then come back:",
    askAdmin: "Tailscale changes need permission on this machine first. Ask your operator agent to allow them, then connect it here.",
    warn: (port) => `Every device on your Tailscale network can use this machine's agents. To limit that, edit your Tailscale access rules: remove or narrow the default rule that allows everything, then add this rule so only your devices can reach this machine on port ${port}.`,
    // One link beside the access-rule notice, to openrig.ai's own Tailscale help.
    lockDown: "How to lock down your tailnet", lockDownHref: "https://openrig.ai/help/tailscale/",
    copyRule: "Copy rule", restart: "OpenRig isn't using your Tailscale network yet. Restart OpenRig on this machine to start.",
    // A machine whose box restarts OpenRig's service once it has a tailnet address (Sign in's rebind: true):
    // it starts by itself. Past 5 minutes on this page, or without a rebind, the restart command shows.
    // Say what the restart does: the rebind restarts OpenRig's
    // service only; the agents run in their own unit, so they keep running.
    restartSelf: "OpenRig isn't using your Tailscale network on this machine yet. Within a minute or two it restarts its service here to start; your agents keep running.",
    starting: "Tailscale is starting on this machine.",
    leave: "Leave your Tailscale network",
    ownerOnly: "Only this machine's owner can join it to a tailnet or take it off one.",
    // The machine was on this tailnet before Studio (or joined it some other way): read-only here.
    outside: "This machine joined Tailscale outside Studio, so change or leave it in Tailscale itself.",
    onlyName: "This machine is on a Tailscale network.", left: "Left. Also remove this machine in your Tailscale admin console →" },
  // The red actions ask in place first: what stops, the plain button that keeps things
  // as they are, then the red one repeating the verb. A secret's Remove too (every red action confirms so).
  ask: {
    remove: (/** @type {string} */ who) => `Remove ${who} from this machine? Agents using it stop until you sign in again.`,
    disconnect: "Disconnect 1Password? Your agents can't read your project's secrets until you connect it again.",
    leave: "Take this machine off your Tailscale network? Your devices can't reach its agents until it joins again.",
    secret: (/** @type {string} */ name) => `Remove ${name}? Agents that use this secret lose it until you add it again.`,
    keep: "Keep it", stay: "Stay", removeVerb: "Remove", disconnectVerb: "Disconnect", leaveVerb: "Leave",
  },
  copy: "Copy", copied: "Copied",
  // The state word at a Claude or Codex card's right (Signed in / Signed out; an open sign-in is
  // "Waiting for you", one being finished "Signing in…"). 1Password, Vercel and Tailscale keep their own words (Connected, Set up, …).
  // Never "Signed out" when Studio can't tell. On a self-hosted computer the agents' sign-in can live on the
  // computer itself, out of the Sign in app's sight: a seat Core reports started and not waiting for a sign-in is "Signed in on this
  // computer"; with no such seat, no state word at all ("out" stays for the saved-copy lines' own words below).
  state: { in: "Signed in", out: "Signed out", here: "Signed in on this computer", waiting: "Waiting for you", finishing: "Signing in…", checking: "Checking" },
  // Signed in with a token set where OpenRig runs (CLAUDE_CODE_OAUTH_TOKEN and the like): the provider's current.<p>.via = "token".
  // Nothing to sign in or out of here; the Studio can't change an environment variable.
  token: { chip: "Connected · token", line: (name) => `Your agents use a ${name} token set on this machine, so there's nothing to sign in to here.`,
    hint: "To change it, ask your operator agent to update the token where OpenRig runs." },
});
/** The Sign-ins runtime of each provider's agents (Core's runtime names). */
const RUNTIME = Object.freeze({ claude: "claude-code", codex: "codex" });
/** Whether Core says a seat on this computer is signed in to the provider: one of its seats of that runtime runs here (Core's node, thisMachine),
 *  finished starting (Core's startupCompletedAt) and isn't waiting for a sign-in (Core's startup or provider-auth facts, about.signinNeeded).
 *  @param {any} roster /api/studio/agents @param {"claude" | "codex"} p */
/** How often an open Accounts page reads its accounts again while it's in view (a change made elsewhere shows without a reload). */
/**
 * Accounts' note after a sign-in started the agents waiting for it: who started, each started agent's unchecked warnings (a fresh start
 * whose preview read unknown, #5247), who couldn't start, and who was told to carry on. A failed start never drops another agent's
 * warnings: both are said.
 * @param {any[]} list the host's relaunched answers @param {number} told how many were told to carry on
 * @param {(seat: string) => string} seatNm a seat's name as the page shows it
 * @returns {{ text: string, bad?: true, asIs?: boolean }}
 */
export function afterSignInNote(list, told, seatNm) {
  const started = list.filter((x) => x.launched).length;
  const missed = list.filter((x) => !x.launched).map((x) => (x.seat ? seatNm(String(x.seat)) : "")).filter(Boolean);
  const unchecked = list.filter((x) => x.launched && Array.isArray(x.warnings) && x.warnings.length)
    .map((x) => W.startedUnchecked(x.seat ? seatNm(String(x.seat)) : "this agent", x.warnings.filter((/** @type {unknown} */ w) => typeof w === "string")));
  const toldLine = told ? W.toldWaiting(told) : "";
  if (!missed.length) return { text: [started ? W.startedWaiting(started) : "", ...unchecked, toldLine].filter(Boolean).join(" ") };
  return { text: [W.someNotStarted(missed), ...unchecked, toldLine].filter(Boolean).join(" "), bad: true, asIs: missed.length <= 3 };
}
export { W as SIGNIN_WORDS };   // the cards' words, for their tests
export const ACCOUNTS_REFRESH_MS = 30_000;
export function seatSignedIn(roster, p) {
  const agents = roster && roster.ok !== false && Array.isArray(roster.agents) ? roster.agents : [];
  return agents.some((/** @type {any} */ a) => a?.app === RUNTIME[p] && ["running", "working", "waiting", "idle"].includes(a.state) && a.about?.thisMachine === true
    && typeof a.about.startedAt === "string" && a.about.startedAt !== "" && a.about.signinNeeded == null && !a.readAt);
}
/** The seat rule, unless this page's own Sign out ended the provider's sign-in here (Sign in's accounts.<p>SignedOutHere): running agents
 *  "may keep working for a little while" after it, and an idle seat never meets an auth error, so a started seat proves nothing then
 *  @param {any} d the page's reads ({ signin, roster }) @param {"claude" | "codex"} p */
export const seatSaysIn = (d, p) => d?.signin?.accounts?.[`${p}SignedOutHere`] !== true && seatSignedIn(d?.roster, p);
/** A Claude model id as a person reads it, after "Claude": "opus" -> "Opus", "claude-sonnet-5-5" -> "Sonnet 5.5",
 *  "claude-3-5-haiku-20241022" -> "Haiku 3.5"; an id with no family it knows is shown as it is. The same rule as openrig.ai's Add machines
 *  line, so the order and Sign-ins name the lead's model alike. @param {unknown} id */
export function modelName(id) {
  const raw = String(id ?? "").trim(), parts = raw.toLowerCase().replace(/^claude-/, "").split(/[-_.]/).filter(Boolean);
  const i = parts.findIndex((x) => ["opus", "sonnet", "haiku", "fable"].includes(x));
  if (i < 0) return raw;
  const nums = (i === 0 ? parts.slice(1) : parts.slice(0, i)).filter((x) => /^\d{1,2}$/.test(x));
  return [parts[i][0].toUpperCase() + parts[i].slice(1), nums.join(".")].filter(Boolean).join(" ");
}
/** "<lead> runs on Claude <Model> …" for this machine's lead when it's a Claude agent with a model Core reports (About's own read:
 *  about.model, else the observed one), or "" (no lead here, a Codex lead, or no model known: nothing guessed).
 *  @param {any} roster /api/studio/agents @param {string | null | undefined} lead the Studio's lead session (member@rig) */
export function leadModelLine(roster, lead) {
  const agents = roster && roster.ok !== false && Array.isArray(roster.agents) ? roster.agents : [];
  const a = agents.find((/** @type {any} */ x) => x?.about?.thisMachine !== false && (lead ? x?.id === lead : !!x?.about?.network));
  if (!a || (a.about?.runtime || a.app) !== RUNTIME.claude) return "";
  const model = modelName(a.about?.model || a.about?.modelObservation?.model || "");
  return model ? W.leadModel(String(a.name ?? String(a.id).split("@")[0]), model) : "";
}
/** The sign-in providers this machine's agents use, in the order its agents are listed. Null when the roster
 *  wasn't read or lists no agent yet (then nothing is judged unused). @param {any} roster @returns {("claude" | "codex")[] | null} */
export function providersUsed(roster) {
  // A roster that lists no agent, but whose host read the lead's runtime from Core (leadApp): the lead's provider first, so a Codex lead
  // before any sign-in is asked for ChatGPT, never Claude by the page's order. The other stays listed: the team's other agents aren't
  // known yet, and may run it (a Codex lead with Claude workers), so its card keeps its own urgency.
  if (roster && (!Array.isArray(roster.agents) || !roster.agents.length) && (roster.leadApp === "claude" || roster.leadApp === "codex"))
    return roster.leadApp === "codex" ? ["codex", "claude"] : ["claude", "codex"];
  // No agents yet (a fresh machine) counts as unread: the first sign-in is the next step there, so it stays orange.
  if (!roster || roster.ok === false || !Array.isArray(roster.agents) || !roster.agents.length) return null;
  const out = /** @type {("claude" | "codex")[]} */ ([]);
  for (const a of roster.agents) {
    if (a?.about?.thisMachine === false) continue;
    const p = a?.app === RUNTIME.claude ? "claude" : a?.app === RUNTIME.codex ? "codex" : null;
    if (p && !out.includes(p)) out.push(p);
  }
  // Agents listed, but none says its runtime at all: the team's providers aren't known, so nothing is judged unused. A team whose agents
  // name another runtime (neither Claude nor Codex) uses neither: an empty list, so Home never suggests a Claude sign-in to it.
  return out.length || roster.agents.some((/** @type {any} */ a) => a?.about?.thisMachine !== false && typeof a?.app === "string" && a.app) ? out : null;
}
/** The person's next needed sign-in, the one orange on Sign-ins: the first provider this machine's agents use that isn't signed in (or
 *  whose sign-in stopped working). None when everything they need is signed in. @param {any} d @returns {"claude" | "codex" | ""} */
export function nextSignin(d) {
  // Agents unread: the page's order (Claude, then Codex), as before.
  for (const p of providersUsed(d?.roster) ?? /** @type {("claude" | "codex")[]} */ (["claude", "codex"])) {
    const cur = d?.signin?.current?.[p] ?? {};
    if ((cur.signedIn === false && !seatSaysIn(d, p)) || (cur.signedIn && heldBy(d?.roster, p, d?.signin).lost.length)) return p;
  }
  return "";
}
/**
 * The one link: /accounts?start=claude (or codex) starts that sign-in on arrival, through the page's own start,
 * only when it's the sign-in this machine still needs and none is open or finishing already; otherwise nothing,
 * and the page shows as usual. Unknown values do nothing. @param {any} d the page's data @param {string | null} want @returns {"claude" | "codex" | ""}
 */
export function startFromLink(d, want, now = Date.now()) {
  if (want !== "claude" && want !== "codex") return "";
  if (!d || d.signin?.ok === false) return "";
  // A Claude sign-in waiting to be put in place (waitsToPlace) keeps its Finish or Try again: a stale ?start=claude link (an old page, a kept
  // link, a typed address) never starts a new login over it (CodeRabbit on #5331).
  if (want === "claude" && waitsToPlace(d.signin)) return "";
  if (nextSignin(d) !== want) return "";
  const a = latest(d.signin?.attempts, want);
  if (a && (openNow(a, now) || a.status === "verifying")) return "";
  return want;
}
/** Read the one link's provider and take it off the address at once, so a reload or Back never starts a second sign-in. @returns {string} */
export function takeStartParam() {
  if (typeof location === "undefined" || typeof history === "undefined") return "";
  const u = new URL(location.href), want = u.searchParams.get("start") ?? "";
  if (want) { u.searchParams.delete("start"); try { history.replaceState(history.state, "", u.pathname + u.search + u.hash); } catch { /* the address stays; the start is still once */ } }
  return want;
}
/** Whether Sign-ins shows a service's card: every service but Claude and Codex; those two only where the machine's team uses them, or
 *  they're signed in here, or the card still has something to manage. @param {any} id @param {any} d */
export const shownProvider = (id, d) => (id !== "claude" && id !== "codex") || used(id, d) || d?.signin?.current?.[id]?.signedIn === true || seatSaysIn(d, id)
  // A seat here waiting on that provider's sign-in: the team uses it, whatever its runtime reads.
  || (Array.isArray(d?.roster?.agents) && d.roster.agents.some((/** @type {any} */ a) => a?.about?.signinNeeded === id))
  // Part of the team unread this time: its agents may use either provider, so neither card is judged unused.
  || (Array.isArray(d?.roster?.unreadRigs) && d.roster.unreadRigs.length > 0)
  // Saved accounts the Sign in app still reports: their Sign out stays reachable whatever the team uses now.
  || (Array.isArray(d?.signin?.accounts?.[id]) && d.signin.accounts[id].length > 0)
  // An attempt the Sign in app accepted and hasn't finished (its code entry, Replace and Cancel stay until it reports an outcome).
  || ((a) => a?.status === "waiting" || a?.status === "verifying")(latest(d?.signin?.attempts, id));
/** Whether this machine's agents use the provider (unknown roster: assumed, so nothing is hidden). @param {"claude" | "codex"} p @param {any} d */
export const used = (p, d) => { const u = providersUsed(d?.roster); return !u || u.includes(p); };
/** Sign-ins' order: the providers this machine's agents use first, in that order; then an urgent card; then the page's order.
 *  @template {{ id: string, urgent: boolean }} C @param {C[]} cards @param {any} d @returns {C[]} */
export function signinOrder(cards, d) {
  const u = providersUsed(d?.roster) ?? [], rank = (/** @type {{ id: string, urgent: boolean }} */ c) => (u.includes(/** @type {any} */ (c.id)) ? u.indexOf(/** @type {any} */ (c.id)) : u.length + (c.urgent ? 0 : 1));
  return [...cards].map((c, i) => ({ c, i })).sort((x, y) => rank(x.c) - rank(y.c) || x.i - y.i).map((x) => x.c);
}
/** A failed or abandoned attempt matters while signed in only if it came after the current sign-in (a leftover from before is noise).
 *  @param {any} a @param {any} cur */
export const attemptAfter = (a, cur) => !cur?.signedIn || !cur.since || (Number.isFinite(Date.parse(a?.createdAt)) && Date.parse(a.createdAt) > Date.parse(cur.since));
/** This machine's agents Core says are held by this provider's sign-in, split into the ones whose sign-in
 *  stopped working (signinLost) and the ones that never had one. Their names, for the card's line. @param {any} roster @param {"claude" | "codex"} p */
export function heldBy(roster, p, signin = null) {
  const agents = roster && roster.ok !== false && Array.isArray(roster.agents) ? roster.agents : [];
  const held = agents.filter((/** @type {any} */ a) => a?.about?.signinNeeded === p && a.about?.thisMachine !== false);
  const name = (/** @type {any} */ a) => String(a.name ?? a.id);
  const current = signinEvidence(signin);
  // "Can't work until <Provider> is signed in" shows only while the card reads not signed in (the agent page's rule). Core's
  // signinNeeded clears at the agent's next check-in, so for that minute after a sign-in it would sit under "Signed in".
  // A sign-in that stopped working still follows Core, whatever the Sign in app reads.
  const inNow = signin?.current?.[p]?.signedIn === true;
  // checking: the host acted on these after Core's error and is checking the new sign-in: neither lost nor waiting.
  const isChecking = (/** @type {any} */ a) => a.about?.signinChecking === true;
  const open = held.filter((a) => !isChecking(a));
  const checking = held.filter(isChecking).map(name);
  return { lost: open.filter((a) => signinLostWithAccount(a, current)).map(name), waiting: inNow ? [] : open.filter((a) => !signinLostWithAccount(a, current)).map(name),
    ...(checking.length ? { checking } : {}) };
}
// Why an attempt didn't finish: the Sign in page's own words, so the two never disagree while both exist.
const REASON = {
  code_rejected: "Claude didn't accept that code.", code_not_picked_up: "The code wasn't used in time.",
  signed_in_as_other_account: "That sign-in came back as a different account than the one you named, so it wasn't saved.",
  login_process_ended: "The sign-in stopped before it finished.", verification_unavailable: "The sign-in finished, but your machine couldn't confirm it.",
  superseded: "Replaced by a newer sign-in.", failed: "The sign-in didn't finish.",
};
const TS_KEY = /^tskey-[A-Za-z0-9_-]{8,240}$/;
const ADMIN = "https://login.tailscale.com/admin/machines", VERCEL_TOKENS = "https://vercel.com/account/tokens";
/** The agents' GitHub sign-in on this machine (the Sign in app's GitHub routes: GET, POST …/start, POST …/signout). */
const GITHUB = "/api/signin/dev/github";
// The shared date shape (as the agents' "since" words): "since 4:20 PM today", "since yesterday", "since 3 Dec"
// (day first, the year when it isn't this one). One shape for every page: times.mjs sinceWords.
export const when = sinceWords;
const slots = new WeakMap();
function draw(el, tpl) { if (slots.get(el)?.parentNode !== el) slots.set(el, mount(el)); render(tpl, slots.get(el)); }

/** The newest attempt for a provider. */
export const latest = (attempts, p) => (attempts || []).filter((a) => a.provider === p).sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))[0] || null;
/** A Claude sign-in that worked but isn't the agents' yet: the latest attempt verified, the Sign in app saved its account, and putting it
 *  in place for the agents failed (the agents' config stayed locked, or wasn't JSON) or is half done (activation "failed" | "unfinished",
 *  the Sign in app's own word on the attempt). Use puts it in place and clears the word. Null otherwise, and for Codex (no such step).
 *  @param {any} s the Sign in app's read (signin) @param {"claude" | "codex"} p
 *  @returns {{ accountId: string, label: string, unfinished: boolean } | null} */
export function placingOf(s, p) {
  if (p !== "claude") return null;
  // The newest attempt that placed an account or still may (open, or checking): a later attempt that ended without one (canceled, failed,
  // its link expired, a stale check) never hides an earlier placement still waiting, and one that placed its account ends the wait
  // (CodeRabbit on #5331).
  const a = (s?.attempts || []).filter((/** @type {any} */ x) => x?.provider === p).sort((x, y) => Date.parse(y.createdAt) - Date.parse(x.createdAt))
    .find((/** @type {any} */ x) => x.status === "verified" || openNow(x) || (x.status === "verifying" && !x.stale)) || null;
  if (!a || a.status !== "verified" || (a.activation !== "failed" && a.activation !== "unfinished") || typeof a.accountId !== "string") return null;
  const x = (Array.isArray(s?.accounts?.[p]) ? s.accounts[p] : []).find((/** @type {any} */ y) => y?.accountId === a.accountId);
  if (!x || x.active) return null;
  return { accountId: x.accountId, label: x.label || a.account || "", unfinished: a.activation === "unfinished" };
}
/** A Claude sign-in waiting to be put in place: the verified unfinished or failed placement (placingOf) while the agents' own sign-in isn't
 *  read as in. Mid-change the Sign in app reads Claude's status as unknown (studio-apps 0.3.0-pre.4: signedIn null while its placing journal
 *  exists), so false and null both lead to it; signed in never does (CodeRabbit on #5331). @param {any} s */
export const waitsToPlace = (s) => s?.current?.claude?.signedIn !== true && placingOf(s, "claude") !== null;
export const openNow = (a, now = Date.now()) => a?.status === "waiting" && Boolean(a.link) && Date.parse(a.expiresAt || "") > now;
/** The rebind's promise ("within a minute or two") is kept for 5 minutes; after that the card says who can restart it. The clock is Sign
 *  in's joinedAt when it has one (when this machine's join completed, the same on a reload; the rebind follows the join), else
 *  when this page first saw the tailnet not listened on (an older Sign in, or a machine joined elsewhere). It clears once it listens.
 *  @param {any} st */
export const REBIND_MS = 5 * 60_000;
export function rebindLate(st, now = Date.now()) {
  const t = st?.data?.ts;
  if (!(t?.state === "connected" && t.listening === false)) { if (st) st.tsWaitSince = null; return false; }
  const joined = typeof t.joinedAt === "string" ? Date.parse(t.joinedAt) : NaN;
  if (Number.isFinite(joined) && joined <= now) return now - joined > REBIND_MS;
  if (!st.tsWaitSince) st.tsWaitSince = now;
  return now - st.tsWaitSince > REBIND_MS;
}
/** The open Codex code on this machine, to check by itself while it waits (no "come back and check"), whoever started it; null
 *  otherwise. @param {any} d @param {number} [now] */
export const codeToCheck = (d, now = Date.now()) => { const a = latest(d?.signin?.attempts, "codex"); return a && openNow(a, now) ? a : null; };
/** An open sign-in an older Sign in sent without its link (someone else's): who started it, in words (their e-mail, else "Someone
 *  else"); "" when there's none. One with its link is simply open (openNow), for anyone to finish. @param {any} d @param {any} a */
export const othersOpen = (d, a, now = Date.now()) => (a?.status === "waiting" && Date.parse(a.expiresAt || "") > now && !a.link
  ? (typeof a.by === "string" && a.by ? a.by : W.someoneElse) : "");
/** Whether the sign-in read names its viewer and who added each account (its answer says owner, true or false). @param {any} d */
export const knowsWho = (d) => d?.signin?.ok !== false && typeof d?.signin?.owner === "boolean";
/** The viewer's verified e-mail, lower-cased, from the answer. @param {any} d */
const viewerOf = (d) => (knowsWho(d) && typeof d.signin.viewer === "string" && d.signin.viewer ? d.signin.viewer.toLowerCase() : null);
/** Who started an open sign-in, when it's someone other than the viewer: their e-mail; "" otherwise (the viewer's own, or not said). @param {any} d @param {any} a */
export const starterOf = (d, a) => (typeof a?.by === "string" && a.by && a.by.toLowerCase() !== viewerOf(d) ? a.by : "");
/** Who added an account, in words ("you", the e-mail), "" when none is recorded; undefined where the answer doesn't say (an older Sign in). @param {any} d @param {any} x */
export const adderOf = (d, x) => (!knowsWho(d) || !x || !("addedBy" in x) ? undefined : typeof x.addedBy === "string" && x.addedBy
  ? (x.addedBy.toLowerCase() === viewerOf(d) ? W.you : x.addedBy) : "");
/** A Tailscale access rule that lets only this person's devices reach this machine's OpenRig port. */
export const aclRule = (ts) => JSON.stringify({ grants: [{ src: [ts.signedInAs || "you@example.com"], dst: [ts.ip || "this-machine"], ip: [`tcp:${ts.port || 7433}`] }] }, null, 2);
/** The host's kind on a /api/signin* answer when this Studio has no sign-in runtime (server/host.mjs SIGNIN_UNSET). */
export const SIGNIN_UNSET = "signin_unset";
/** Sign-ins aren't set up on this Studio: the host said so outright on the sign-in read (never guessed from a status). @param {any} signin */
export const signinUnset = (signin) => signin?.ok === false && signin.kind === SIGNIN_UNSET;
/** The host's kind when this Studio's studio.json lists apps without "accounts" (server/host.mjs ACCOUNTS_OFF): turned off on purpose. */
export const ACCOUNTS_OFF = "accounts_off";
/** The host's kind when the Sign in app says Python 3 isn't on this machine (server/host.mjs SIGNIN_NO_PYTHON). */
export const SIGNIN_NO_PYTHON = "signin_no_python";
/** Python 3 missing, per the Sign in app's own answer on the sign-ins read; any other failure isn't this. @param {any} signin */
export const noPython = (signin) => signin?.ok === false && signin.kind === SIGNIN_NO_PYTHON;
/** Sign-ins turned off here: the host said so on the sign-ins read or 1Password's. Any other refusal or 404 is not this. @param {any} d */
export const accountsOff = (d) => [d?.signin, d?.secrets].some((r) => r?.ok === false && r.kind === ACCOUNTS_OFF);
/** This Studio runs no agents of its own: a whole roster read with none in it (a partial or failed read isn't "none"). @param {any} roster */
export const runsNoAgents = (roster) => !!roster && roster.ok !== false && !roster.why && !roster.unreadRigs?.length && Array.isArray(roster.agents) && roster.agents.length === 0;
/** The one line above the cards when sign-ins aren't set up: where the agents are, with other machines paired and none here; else the
 *  plain line. @param {any} d the page's reads @param {string} here this Studio's machine name */
export const unsetLine = (d, here) => (hasPaired(d?.paired) && runsNoAgents(d?.roster) ? W.unsetFleet(here) : W.unset);
/** Whether a 1Password read means "this machine doesn't run it" (no route there) rather than a read that failed. */
export const notHere = (r) => r?.ok === false && r.status === 404;

/** The services, in the page's order (a service that isn't signed in moves first). */
export const SERVICES = Object.freeze(["claude", "codex", "github", "op", "vercel", "ts"]);
// The numbered steps are the kit's .or-flow (it draws "1." "2." "3."), so the step words above carry no number.
// Each service's mark in the kit's logo tile (.or-logo.md, 36px): the kit's registry where it has one, else the tile's letter (1Password, Tailscale).
// Claude keeps its own orange (as the board draws it); the rest draw in the ink.
const MARK = { claude: "claude", codex: "codex", github: "github", vercel: "vercel", op: "", ts: "" };
const logo = (id, name) => { const p = logoParts(MARK[id] || "", { name, brand: id === "claude" });
  return trusted(`<span class="${p.className} md acct-logo" ${p.label ? `role="img" aria-label="${esc(name)}"` : 'aria-hidden="true"'}>${p.html}</span>`); };
/** A state: its dot's kind (ok, wait, off, bad) and its word. */
const status = (kind, text) => ({ kind, text });
const stateTpl = (s) => (s ? html`<span class=${`or-status acct-state ${s.kind}`}><span class=${`or-dot ${s.kind}`}></span>${s.text}</span>` : nothing);
/**
 * One service's card, as the board draws it: the mark; the name with what it is beside it; the state at the right; the body (the sentence,
 * the steps, the lists, a confirm, the notes, and a Remove or Leave last); the actions at the right, under the state. `urgent`: not signed
 * in, so it draws first, on the kit's urgent card. Returns the card and what the sidebar and the order need.
 * @param {string} id @param {string} name @param {{kind: string, text: string} | null} state @param {any} body
 * @param {{ acts?: any, urgent?: boolean, what?: string }} [o]
 */
const card = (id, name, state, body, { acts = nothing, urgent = false, what = W[id]?.what } = {}) => ({ id, name, state, urgent,
  tpl: html`<article class=${`or-card acct-card${urgent ? " urgent" : ""}`} id=${`acct-${id}`} tabindex="-1" aria-labelledby=${`acct-${id}-h`}>${logo(id, name)}
  <div class="acct-head"><div class="acct-title"><h2 id=${`acct-${id}-h`}>${name}</h2>${what ? html`<span class="acct-what">${what}</span>` : nothing}</div>${stateTpl(state)}</div>
  <div class="acct-body">${body}</div>${acts === nothing ? nothing : html`<div class="or-actions acct-acts">${acts}</div>`}</article>` });
const btn = (label, on, { primary = false, busy = false, small = true, danger = false, attr = "" } = {}) =>
  html`<button class=${`or-btn${primary ? " primary" : ""}${small ? " small" : ""}${danger ? " danger" : ""}`} type="button" ?disabled=${busy} aria-busy=${busy ? "true" : "false"} data-act=${attr || nothing} @click=${on}>${label}</button>`;
// An action in words (the kit's .or-act); red (.danger) only for one that removes something for good: Remove, Disconnect, Leave.
const linkBtn = (label, on, attr = "", danger = false, busy = false) => html`<button class=${`or-act${danger ? " danger" : ""}`} type="button" ?disabled=${busy} data-act=${attr || nothing} @click=${on}>${label}</button>`;
// The sidebar: this location's name, then each service with its state (the board's list). The main area draws it once it has read them.
// Each visit starts hollow (main resets it): the last visit's states never show while this one reads.
const hollow = () => SERVICES.map((id) => ({ id, name: W[id].name, state: null }));
const side = { el: /** @type {HTMLElement | null} */ (null), head: "", rows: /** @type {{ id: string, name: string, state: any }[]} */ (hollow()) };
// A sidebar link takes focus to its card too (tabindex="-1"), so the keyboard and a screen reader carry on from there.
const goTo = (/** @type {Event} */ e, /** @type {string} */ id) => { const c = document.getElementById(`acct-${id}`); if (!c) return; e.preventDefault(); c.scrollIntoView({ block: "start" }); c.focus({ preventScroll: true }); };
function drawSide() {
  if (!side.el || !side.el.isConnected) return;
  draw(side.el, html`<div class="v2-side"><nav class="or-tree acct-tree" aria-label="Sign-ins">${side.head ? html`<h3 class="or-tree-head">${side.head}</h3>` : nothing}${
    repeat(side.rows, (r) => r.id, (r) => html`<div class="or-tree-row" data-level="0"><a class="or-tree-item" href=${`#acct-${r.id}`} @click=${(/** @type {Event} */ e) => goTo(e, r.id)}>
      <span class="or-tree-icon"><span class=${`or-dot ${r.state?.kind ?? "hollow"}`}></span></span><span class="or-tree-label">${r.name}</span>${
      r.state && r.state.kind !== "ok" ? html`<span class=${`or-tree-meta acct-meta ${r.state.kind}`}>${r.state.text}</span>`
        : r.state ? html`<span class="or-sr">${r.state.text}</span>` : nothing}</a></div>`)}</nav></div>`);
}
/** "harbor-box · OpenRig hosts": the location these sign-ins belong to, as Files and Agents name it. @param {any} ctx */
const headOf = (ctx) => { const sub = hereSubOf(ctx); return `${hereName(ctx)}${sub ? ` · ${sub}` : ""}`; };
// A provider's words start lowercase where another app wraps them (the 1Password provider's refusals); shown alone, they begin a sentence.
const sentence = (t) => (typeof t === "string" && t ? t[0].toUpperCase() + t.slice(1) : t);
const say = (note) => (note ? html`<p class=${`or-hint acct-say${note.bad ? " bad" : ""}`} role="status">${note.asIs ? note.text : sentence(note.text)}${
  note.link ? html` <a class="or-link" href=${note.link.href} target="_blank" rel="noopener noreferrer">${note.link.label} →</a>` : nothing}</p>` : nothing);   // asIs: a line that starts with an agent's name
const copyBtn = (text) => html`<button class="or-btn small acct-copy" type="button" @click=${async (e) => { try { await navigator.clipboard.writeText(text); e.target.textContent = W.copied; } catch { /* no clipboard: the text is on the page */ } }}>${W.copy}</button>`;

export default /** @satisfies {import("../../types").Place} */ ({
  // "Sign-ins": the services agents sign in to; "Account" now means only the person's own. The id and /accounts stay, so links hold.
  id: "accounts", label: "Sign-ins", glyph: "sign-ins", order: 65, sideButton: "Sign-ins",
  parse() { return {}; },
  href() { return ""; },

  sidebar(el, route, ctx, signal) {
    // The location's name and what it is ("harbor-box · OpenRig hosts"), as Files and Agents name it; the sign-ins are this machine's.
    side.el = el; side.head = headOf(ctx); drawSide();
  },

  async main(el, route, ctx, signal) {
    ctx.live?.();
    let want = takeStartParam();   // the one link's provider, read once and taken off the address
    side.rows = hollow(); drawSide();
    const st = { data: /** @type {any} */ (null), notes: /** @type {Record<string, any>} */ ({}), busy: new Set(), asked: /** @type {Set<string>} */ (new Set()), seq: 0, shown: 0, signinSeq: 0, keyOpen: false, addOpen: false, left: false,
      signingOut: /** @type {Record<string, string>} */ ({}),   // provider -> the accountId whose Sign out is waiting for its confirm
      anyway: /** @type {Record<string, {accountId: string, who: string}>} */ ({}), anywayAsk: /** @type {Record<string, boolean>} */ ({}),   // provider -> the account a not-confirmed Sign out can still remove
      asking: /** @type {string | null} */ (null) };   // the red action whose in-place confirm is open ("codex:remove:<accountId>", "op:disconnect", "ts:leave")
    const head = () => html`<header class="v2-head"><div class="v2-headtext"><h1 class="v2-title">${W.title}</h1><p class="v2-sub">${typeof ctx?.workspace === "string" && ctx.workspace.trim() ? W.ledeAt(hereName(ctx)) : W.lede}</p></div></header>`;
    draw(el, html`<div class="v2-page acct">${head()}${trusted(waiting("Reading your accounts…"))}</div>`);
    // Every confirm here: focus goes to its Keep or Cancel, and back to the button that opened it.
    signal.addEventListener("abort", installConfirm(el, "[data-act$='-keep'], [data-act$='-cancel']"), { once: true });

    const load = async () => {
      const seq = ++st.seq, fresh = { signal, fresh: true };
      // The roster (a read only): Core's own facts about this computer's seats, for the state word when the Sign in app says signed out.
      const signinRead = ctx.api("/api/signin", fresh);
      // The sign-in answer draws as soon as it arrives (after Sign out the fresh read said signed out,
      // but the card waited on the page's slower reads, 1Password's or the roster's, and still said "Signed in" until a reload). Only into
      // a page already drawn, and only if no newer read has drawn its own sign-in answer.
      Promise.resolve(signinRead).then((signin) => {
        if (signal.aborted || !st.data || seq < st.shown || seq < st.signinSeq) return;
        st.signinSeq = seq; st.data = { ...st.data, signin }; paint();
      }, () => {});
      // The other machines this Studio pairs, and their sign-ins (places/signins.mjs): each machine's own section under this machine's cards.
      const pairedRead = Promise.resolve(pairedMachines(ctx)).catch(() => null);
      const fleetRead = Promise.resolve(pairedRead).then((ms) => (hasPaired(ms) ? ctx.api("/api/places/signins/", fresh) : null)).catch(() => ({ ok: false }));
      // GitHub: the agents' GitHub sign-in on this machine (the Sign in app's /api/signin/dev/github).
      const [signinAll, ts, secrets, place, roster, paired, fleet, github] = await Promise.all([signinRead, ctx.api("/api/signin/tailscale", fresh),
        ctx.api("/api/hosts/project-secrets", fresh), ctx.api("/api/studio/place", fresh), Promise.resolve(ctx.api("/api/studio/agents", { signal })).catch(() => null), pairedRead, fleetRead,
        Promise.resolve(ctx.api(GITHUB, fresh)).catch(() => null)]);
      // A read older than the one shown is dropped: a late answer never puts back a state a newer read replaced (nor a sign-in answer a
      // newer read already drew).
      if (signal.aborted || seq < st.shown) return;
      const signin = st.signinSeq > seq ? st.data.signin : signinAll;
      st.shown = seq; st.signinSeq = Math.max(st.signinSeq, seq); st.data = { signin, ts, secrets, place, roster, paired, fleet, github }; paint();
      // A sign-in that just finished on this page (on a hosted machine): agents that were waiting at that login don't come up on
      // their own, so this machine starts them again (POST /api/studio/agents/after-sign-in: only seats that never finished starting).
      // A sign-in that finished while this page wasn't watching (reloaded, or closed) left the lead at
      // 'Not logged in', so the page asks on ANY read that finds a provider signed in, once per provider and sign-in attempt (askKeyOf;
      // a sign-out and a new sign-in on this same open page never asked again). The host starts only
      // seats of that runtime that never finished starting, once per seat and attempt, so once they're up the ask finds nothing and the
      // page says nothing.
      // Anyone admitted asks: every person here signs this machine's agents in.
      for (const p of ["claude", "codex"]) { const k = askKeyOf(p, signin?.current?.[p]); if (k && !st.asked.has(k)) { st.asked.add(k); startWaiting(p); } }
    };
    const startWaiting = async (p) => {
      const r = await ctx.api("/api/studio/agents/after-sign-in", { method: "POST", body: { provider: p }, signal });
      if (signal.aborted || !r || r.ok === false) return;
      // Every open Studio tab hears it: a lead page opened before this sign-in re-reads its roster now, while the host waits
      // behind this answer for the relaunched seats' tokens.
      announceSignIn(p);
      const list = Array.isArray(r.relaunched) ? r.relaunched : [];
      const told = (Array.isArray(r.woke) ? r.woke : []).filter((x) => x.sent).length;
      if (!list.length && !told) return;   // a wake that didn't go says nothing: the agent's line still says what to do (sayOf)
      // The roster this page drew was read BEFORE this ask, so its line still said "stopped working" while the agent's own card (read after
      // the host acted) said "Checking Claude's sign-in…". Read again now: the host's checking state shows here too.
      if (!signal.aborted) load();
      st.notes[p] = afterSignInNote(list, told, namesOf(list.map((x) => String(x.seat ?? "")).filter(Boolean)));
      paint();
    };
    // Either signal aborts (AbortSignal.any where the browser has it).
    const anySignal = (a, b) => { if (typeof AbortSignal.any === "function") return AbortSignal.any([a, b]); const c = new AbortController(); for (const x of [a, b]) { if (x.aborted) c.abort(); else x.addEventListener("abort", () => c.abort(), { once: true }); } return c.signal; };
    // One step: busy while it runs, its answer as the card's note, then everything read again.
    /** @param {string} cardId @param {string} path @param {any} body @param {{ ok?: (r: any) => any, timeoutMs?: number, unconfirmed?: string | null }} [o] */
    // timeoutMs: a bounded wait (the 1Password write ran >20 s on a sealed box); past it the answer is 'unconfirmed', and the fresh read shows.
    const act = async (cardId, path, body, { ok, timeoutMs = 0, unconfirmed = null } = {}) => {
      st.busy.add(cardId); st.notes[cardId] = null; delete st.anyway[cardId]; delete st.anywayAsk[cardId]; paint();   // a new action clears an old offer
      const limit = timeoutMs ? AbortSignal.timeout(timeoutMs) : null;
      const r = await ctx.api(path, { method: "POST", body, signal: limit ? anySignal(signal, limit) : signal });
      if (signal.aborted) return r;
      st.busy.delete(cardId);
      // A provider's refusal (an older Sign in's not_yours, or Sign in's other_signin_open): its own line as it is (it can start with an
      // e-mail), else a plain one.
      st.notes[cardId] = limit?.aborted && unconfirmed ? { text: unconfirmed, bad: true } : r?.ok === false && (r.kind === "not_yours" || r.kind === "other_signin_open") ? { text: r.why || W.refused, bad: true, asIs: true }
        : r?.ok === false ? { text: r.why, bad: true } : ok ? ok(r) : null;
      await load(); return r;
    };
    // While a Tailscale or Codex approval is waiting in the person's browser, read again now and then (this page only, until it closes).
    // An open Codex code checks itself (the same /api/signin/check its button calls), one at a time, quietly: nothing is redrawn until
    // the answer is no longer "waiting", and then the page reads it once.
    let codeChecking = false;
    const checkCode = (/** @type {any} */ a) => {
      if (codeChecking) return; codeChecking = true;
      Promise.resolve(ctx.api("/api/signin/check", { method: "POST", body: { attemptId: a.attemptId }, signal })).catch(() => null).then((r) => {
        codeChecking = false;
        const s = (r?.attempt ?? r)?.status;
        if (!signal.aborted && r && r.ok !== false && s && s !== "waiting") load();
      });
    };
    const poll = setInterval(() => { const d = st.data; if (!d || signal.aborted) return;
      const code = !st.busy.size ? codeToCheck(d) : null; if (code) checkCode(code);
      const waiting = (d.ts?.state === "signed_out" && d.ts.loginUrl) || d.ts?.state === "awaiting_approval" || d.ts?.state === "starting"
        || (d.ts?.state === "connected" && d.ts.listening === false && d.ts.rebind === true && !rebindLate(st))
        || ["claude", "codex"].some((p) => latest(d.signin?.attempts, p)?.status === "verifying") || d.github?.state === "waiting";
      if (waiting && !st.busy.size) load(); }, 5000);
    signal.addEventListener("abort", () => clearInterval(poll), { once: true });
    // A sign-in or sign-out made somewhere else (a terminal on this machine, another tab, an agent's own refresh) shows without a reload
    // (Claude signed out, yet the card said "Signed in" until a reload): read again when the page comes
    // back into view, and every ACCOUNTS_REFRESH_MS while it's in view. Never while a step runs or a form or confirm is open here, so
    // nothing being typed or decided is redrawn under the person.
    const inView = () => typeof document === "undefined" || document.visibilityState !== "hidden";
    const settled = () => !st.busy.size && !Object.keys(st.signingOut).length && !st.asking && !st.keyOpen && !st.addOpen;
    const again = () => { if (!signal.aborted && st.data && inView() && settled()) load(); };
    const slow = setInterval(again, ACCOUNTS_REFRESH_MS);
    const onView = () => { if (inView()) again(); };
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", onView);
    signal.addEventListener("abort", () => { clearInterval(slow); if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onView); }, { once: true });

    const paint = () => {
      const d = st.data; if (!d || signal.aborted) return;
      // Every card for everyone admitted. A provider that still refuses a read (an older app's 403) gets its card with the provider's own
      // words (refusedRead): no state, no action, never "Couldn't check … Try again". A service that isn't signed in draws first (the
      // board); the rest keep their order. Keyed, so a card that moves keeps its fields.
      // No sign-in runtime here: Claude, Codex and Tailscale have nothing to read, which isn't a failed read. Their cards say what they are,
      // with no state and no Try again, under the one line that says why.
      const unset = signinUnset(d.signin);
      // Sign-ins turned off on this machine (studio.json lists apps without "accounts"): the person's choice, kept. Every card is quiet
      // (no state, no "Couldn't check", no "Coming soon"), under one line that says what's off and how to turn it back on.
      const off = !unset && accountsOff(d);
      const quiet = (/** @type {string} */ k) => card(k, W[k].name, null, nothing);
      // With no sign-in runtime here, this computer's agents use the coding agent's own sign-in: said so, with no "this Claude account" line
      // that names none. A machine whose agents all run elsewhere (a primary machine) keeps the quiet card: there's nothing of its own to say.
      const ownHere = !(hasPaired(d?.paired) && runsNoAgents(d?.roster));
      const own = (/** @type {"claude" | "codex"} */ k) => ownHere ? card(k, W[k].name, null, html`<p>${k === "claude" ? W.ownSignin("Claude Code", "/login in Claude Code") : W.ownSignin("Codex", "codex login")}</p>`, { what: "" }) : quiet(k);
      // The Sign in app here without Python 3: Claude and Codex say the agents keep their own sign-in (no "Couldn't check"), under the one
      // line that says what's missing and how to install it. 1Password, Vercel and Tailscale read their own routes, as before.
      const noPy = !unset && !off && noPython(d.signin);
      // GitHub's sign-in is the Sign in app's own (no Python needed), so it's read even where Python is missing; with no sign-in runtime, or
      // Sign-ins turned off, it's quiet like Tailscale.
      const cards = off ? [own("claude"), own("codex"), quiet("github"), quiet("op"), quiet("vercel"), quiet("ts")]
        : noPy ? [own("claude"), own("codex"), githubCard(d, true), opCard(d, true), vercelCard(d, true), tsCard(d, true)]
        : unset ? [own("claude"), own("codex"), quiet("github"), opCard(d, true), vercelCard(d, true), quiet("ts")]
        : [claudeCard(d, true), codexCard(d, true), githubCard(d, true), opCard(d, true), vercelCard(d, true), tsCard(d, true)];
      if (!unset && !off && !noPy) cards.splice(0, cards.length, ...signinOrder(cards, d));
      // Only the coding providers this machine's team uses: a Claude team never reads "Codex isn't signed in here". One
      // that's signed in anyway still shows, and so does every provider while the team isn't known yet.
      // A card whose action result is still on it (a sign-out that didn't finish, and how to finish it) stays until that result is cleared.
      cards.splice(0, cards.length, ...cards.filter((c) => shownProvider(c.id, d) || !!st.notes[c.id]));
      side.head = headOf(ctx); side.rows = cards.map((c) => ({ id: c.id, name: c.name, state: c.state })); drawSide();
      const notice = off ? html`<div class="or-notice" role="note" data-accounts-off>${W.accountsOff}</div>`
        : noPy ? html`<div class="or-notice" role="note" data-signin-no-python>${W.noPython}</div>`
        : unset ? html`<div class="or-notice" role="note" data-signin-unset>${unsetLine(d, hereName(ctx))}</div>` : nothing;
      draw(el, html`<div class="v2-page acct">${head()}${notice}<div class="acct-cards">${repeat(cards, (c) => c.id, (c) => c.tpl)}</div>${fleetSigninsTpl(d.fleet)}</div>`);
    };

    // A red action (Remove an account, Disconnect, Leave) asks in place first, as Sign out does (the kit's
    // .or-notice.confirm): its first press only opens the confirm; the plain button closes it and sends nothing; only the red one, which
    // repeats the verb, sends the request, exactly as the action sent it before.
    const askBtn = (/** @type {string} */ k, /** @type {string} */ label, /** @type {string} */ attr, busy = false) => linkBtn(label, () => { st.asking = k; paint(); }, attr, true, busy);
    /** @param {string} k @param {string} words @param {string} keep @param {string} verb @param {string} attr @param {() => any} run @param {boolean} busy */
    const redAsk = (k, words, keep, verb, attr, run, busy) => (st.asking !== k ? nothing
      : html`<div class="or-notice confirm acct-confirm" role="alertdialog"><p>${words}</p><div class="or-actions">${btn(keep, () => { st.asking = null; paint(); }, { attr: `${attr}-keep` })}${
        btn(verb, () => { st.asking = null; run(); }, { danger: true, busy, attr: `${attr}-confirm` })}</div></div>`);

    // A provider read that was refused (an older app's 403, or a Sign in that keeps its accounts to its operator and sends none): the card
    // with the provider's own words, else a plain line; no state and no action, since there's nothing read to act on. null otherwise.
    const refusedRead = (/** @type {string} */ k, /** @type {any} */ r) => (r?.ok === false && r.status === 403) || r?.operatorManaged === true
      ? card(k, W[k].name, null, html`<p>${typeof r.why === "string" && r.why ? r.why : typeof r.message === "string" && r.message ? r.message : W.readRefused}</p>`) : null;

    // ---- Claude and Codex (the agents' own CLI logins) ----
    const pool = (d, p) => (Array.isArray(d.signin?.accounts?.[p]) ? d.signin.accounts[p] : []);
    const startBody = (p, extra = {}) => ({ provider: p, ...extra });
    // The way out of a waiting sign-in that isn't working: replace exactly this attempt (the provider refuses if it moved on; the reread
    // shows what's true). Accounts never names a Claude e-mail, so a restart sends none (""): Claude's own page asks, and an e-mail an
    // earlier sign-in carried (perhaps mistyped) is dropped rather than kept until the link expires.
    // And Cancel: stop it outright (its login and terminal end), back to the card's start (a sign-in whose browser step
    // failed could only be stopped from the shell). Only when Sign in says it can (canCancel): an older provider has no cancel verb.
    const restartLink = (p, a) => html`<div class="or-acts">${linkBtn(W.restart, () => act(p, "/api/signin/start", startBody(p, { replaces: a.attemptId, ...(p === "claude" ? { email: "" } : {}) })), "restart")}${
      a.canCancel === true ? linkBtn(W.cancel, () => act(p, "/api/signin/cancel", { attemptId: a.attemptId }), "cancel") : nothing}</div>`;
    // Sign out of the account the agents use: a confirm first (it stops them now), then every stored copy goes (Sign in's
    // POST /api/signin/signout), and the done line says where to end the sign-in at the provider.
    // The done line: what Sign in actually did. A sign-out that left a copy says so (never "signed out"); the other sign-in has its own.
    const doneNote = (p, so, who, accountId) => {
      if (!so) return null;
      const left = (so.kept || 0) + (so.unchecked || 0), unsure = so.unsure || 0, name = so.label || who;
      delete st.anyway[p];
      // Not ended at the provider, so nothing was removed: said so, never "signed out", with an explicit second choice.
      if (so.revoke === "notConfirmed") { st.anyway[p] = { accountId, who: name }; return { text: W.notConfirmed[p], bad: true, asIs: true }; }
      // Remove anyway: anything it left is said first, as for any sign-out, and never "Removed"; then that it wasn't confirmed at the provider.
      const tail = so.revoke === "removedUnconfirmed" ? ` ${W.notConfirmedTail[p]}` : "";
      if (tail && (so.other ? so.removedActive && left === 0 : !so.stillActive && so.complete !== false)) return { text: W.removedUnconfirmed[p](name), bad: true, asIs: true };
      if (so.other && so.revoke === "ended" && so.removedActive && left === 0) return { text: W.ended[p](`your agents' ${W[p].name} sign-in`), asIs: true };
      if (so.other) return !so.removedActive ? { text: W.otherChanged, bad: true }
        : left > 0 ? { text: (p === "codex" ? W.otherKeyLeft(left) : `${W.otherOut[p]} ${W.otherLeft(left)}`) + tail, link: W.otherLink[p], bad: true }
        : so.accountLeft ? { text: `${W.otherOut[p]} ${W.accountLeftTail(W[p].name)}` + tail, link: W.otherLink[p], bad: true } : { text: W.otherOut[p], link: W.otherLink[p] };
      if (so.stillActive) return { text: W.stillSignedIn(so.label || who) + tail, bad: true };
      if (so.complete === false && left > 0) return { text: W.signedOutIncomplete(so.label || who, left, W.settingsPath[p]) + (unsure > 0 ? ` ${W.unsureKept(unsure)}` : "") + tail, link: W.signedOutLink[p], bad: true };
      if (so.complete === false && unsure > 0) return { text: `${W.signedOutUnsure(so.label || who)} ${W.unsureKept(unsure)}` + tail, link: W.signedOutLink[p], bad: true };
      if (so.complete === false && so.configUnreadable) return { text: W.configLinked(W[p].name) + tail, bad: true };
      if (so.complete === false && so.accountLeft) return { text: W.accountLeft(name, W[p].name) + tail, link: W.signedOutLink[p] ?? undefined, bad: true };
      if (so.complete === false) return { text: W.couldnt + tail, bad: true };
      if (so.revoke === "ended") return { text: W.ended[p](name), asIs: true };
      if (so.revoke === "none") return { text: W.nothingOnline(name), asIs: true };
      return { text: W.signedOut[p](name), link: W.signedOutLink[p] ?? undefined, asIs: true };   // an older Sign in: this machine only
    };
    // After a sign-out that couldn't end the sign-in at the provider: "Remove from this machine anyway", confirmed first, sends anyway:true.
    const anywayOffer = (p) => {
      const o = st.anyway[p]; if (!o) return nothing;
      if (!st.anywayAsk[p]) return html`<div class="or-acts">${linkBtn(W.removeAnyway, () => { st.anywayAsk[p] = true; paint(); }, "remove-anyway", true)}</div>`;
      return html`<div class="or-notice confirm acct-confirm" role="alertdialog"><p>${W.removeAnywayAsk[p](o.who)}</p><div class="or-actions">${btn(W.cancel, () => { delete st.anywayAsk[p]; paint(); }, { attr: "remove-anyway-cancel" })}${btn(W.removeAnyway, () => {
        delete st.anywayAsk[p];
        act(p, "/api/signin/signout", { provider: p, accountId: o.accountId, anyway: true }, { ok: (r) => doneNote(p, r?.signedOut, o.who, o.accountId) });
      }, { danger: true, busy: st.busy.has(p), attr: "remove-anyway-confirm" })}</div></div>`;
    };
    const OTHER_ROW = { accountId: "other", label: null, active: true };
    // The agents' Codex sign-in isn't a pool account: Sign out is offered for a key only (an older Sign in names no kind: as before).
    const otherKey = (d) => d.signin?.accounts?.codexOther === true && d.signin?.accounts?.codexOtherKind !== "unreadable";
    const notASignin = (d) => (d.signin?.accounts?.codexOther === true && d.signin?.accounts?.codexOtherKind === "unreadable" ? say({ text: W.notASignin, bad: true, asIs: true }) : nothing);
    // Who added an account, after its name in a list ("· added by you"); nothing where the Sign in app doesn't say.
    const addedTpl = (d, x) => { const by = adderOf(d, x); return by === undefined ? nothing : html` <span class="v2-dim">· ${by ? W.addedBy(by) : W.addedNone}</span>`; };
    // The card's "what" line names who added the account the agents use.
    const whatOf = (d, p, x) => { const by = x ? adderOf(d, x) : undefined; return by === undefined ? W[p].what : by ? W.whatBy[p](by) : W.whatNone[p]; };
    // Sign out is always the card's LAST action (after Sign in again and Add another): it ends the sign-in at the provider, so it never
    // lands in the spot an earlier action held (after a failed finish, "Check" became "Sign out" under the person's next click).
    const signOutBtn = (p, x) => (x ? btn(W.signOut, () => { st.signingOut[p] = x.accountId; paint(); }, { busy: st.busy.has(p), attr: "signout" }) : nothing);
    const signOutAsk = (p, x) => {
      if (!x || st.signingOut[p] !== x.accountId) return nothing;
      const who = x.label || W[p].name;
      const ends = st.data?.signin?.accounts?.signoutEnds === true;   // a Sign in that reports it ends it at the provider too
      const ask = x.accountId === "other" ? (ends && W.otherAskEnds[p]) || W.otherAsk[p] : x.active ? W.signOutAsk[p](who, ends) : ends ? W.signOutAskSavedEnds[p](who) : W.signOutAskSaved(who);
      return html`<div class="or-notice confirm acct-confirm" role="alertdialog"><p>${ask}</p><div class="or-actions">${btn(W.signOut, () => {
        delete st.signingOut[p];
        act(p, "/api/signin/signout", { provider: p, accountId: x.accountId }, { ok: (r) => doneNote(p, r?.signedOut, who, x.accountId) });
      }, { busy: st.busy.has(p), attr: "signout-confirm" })}${btn(W.cancel, () => { delete st.signingOut[p]; paint(); }, { attr: "signout-cancel" })}</div></div>`;
    };
    // Signed out, with saved copies still here: said plainly, each with Sign out only (a login ended elsewhere is never put back by Use).
    // After THIS page's own Sign out, the others are ordinary saved accounts (Use and Sign out), and the "ended elsewhere"
    // line isn't said; only a sign-in that ended with no sign-out recorded here gets the plain line and Sign out only.
    // placing: a placement waiting (placingOf) keeps each saved account's Sign out, without the "ended elsewhere" line (CodeRabbit on #5331).
    const savedRows = (d, p, can, placing = false) => {
      const list = pool(d, p);
      if (!list.length || d.signin?.accounts?.[`${p}Other`] === true) return nothing;
      const ours = d.signin?.accounts?.[`${p}SignedOutHere`] === true;
      return html`${ours || placing ? nothing : html`<p class="or-hint acct-say bad" role="status">${W.loginGone(W[p].name)}</p>`}<ul class="acct-list">${repeat(list, (x) => x.accountId, (x) => html`<li>
        <span>${x.label || W[p].name}${addedTpl(d, x)}</span>${can ? html`<span class="or-actions">${ours ? btn(W.use, () => act(p, "/api/signin/use", { provider: p, accountId: x.accountId }), { busy: st.busy.has(p), attr: "use" }) : nothing}${signOutBtn(p, x)}</span>${signOutAsk(p, x)}` : nothing}</li>`)}</ul>`;
    };
    const accountRows = (d, p, can) => {
      const list = pool(d, p), other = d.signin?.accounts?.[`${p}Other`] === true;
      if (list.length < 2) return nothing;
      return html`<ul class="acct-list">${repeat([...list].sort((a, b) => Number(b.active) - Number(a.active)), (x) => x.accountId, (x) => html`<li>
        <span>${x.label || W[p].name}${x.active ? html` <span class="v2-dim">· ${W.used}</span>` : nothing}${addedTpl(d, x)}</span>
        ${can && !x.active ? html`<span class="or-actions">${!other ? btn(W.use, () => act(p, "/api/signin/use", { provider: p, accountId: x.accountId }), { busy: st.busy.has(p), attr: "use" }) : nothing}
          ${askBtn(`${p}:remove:${x.accountId}`, W.remove, "remove")}</span>${redAsk(`${p}:remove:${x.accountId}`, W.ask.remove(x.label || W[p].name), W.ask.keep, W.ask.removeVerb, "remove",
            () => act(p, "/api/signin/remove", { provider: p, accountId: x.accountId }), st.busy.has(p))}` : nothing}</li>`)}</ul>`;
    };
    // A Codex sign-in that names no person can't be told apart from the one already saved for its workspace
    // (a teammate, or the same person again), so it wasn't saved. Said in its own words, not "a different account than the one you named".
    // A live attempt belonging to someone else has its link redacted. That does not make it an expired or failed attempt.
    const lastTry = (a, otherOpen = false) => (!otherOpen && a && (a.status === "failed" || (a.status === "waiting" && !openNow(a))) ? html`<p class="or-hint acct-say bad">${a.ambiguous === true ? W.ambiguous(a.account || W.codex.name) : REASON[a.reason] || REASON.failed}</p>` : nothing);
    // A provider signed in with a token from the environment: one state of its own, no Sign in, Sign out or account list.
    // Its note too (what a sign-in started, or what couldn't be checked for an agent that started): a token-backed card still runs the
    // after-sign-in start, so it says what that did, as the other cards do.
    const tokenCard = (p, P) => card(p, P.name, status("ok", W.token.chip), html`<p>${W.token.line(P.name)}</p><p class="or-hint">${W.token.hint}</p>${say(st.notes[p])}`);
    // The card's state word, by the same branch its body takes: an open sign-in waits for you, one being finished is signing in. A sign-in
    // waiting to be placed (placingOf) is the card's one state whether Claude's own reads false or unknown: its line leads, with no chip,
    // never "Couldn't check" beside it (CodeRabbit on #5331); the unknown chip stays where there's no placement evidence.
    const signinState = (cur, a, can, p) => (can && openNow(a) ? status("wait", W.state.waiting) : a?.status === "verifying" && !a.stale ? status("wait", W.state.finishing)
      : cur.signedIn ? status("ok", W.state.in) : cur.signedIn === false ? (seatSaysIn(st.data, p) && !endedElsewhere(st.data, p) && !placingOf(st.data?.signin, /** @type {any} */ (p)) ? status("ok", W.state.here) : null)
      : placingOf(st.data?.signin, /** @type {any} */ (p)) ? null : status("wait", "Couldn't check"));
    // The card says a login ended elsewhere (savedRows' line): Core's own reading of the seat can lag a logout, so the chip never says
    // "Signed in on this computer" beside "aren't signed in ... any more".
    const endedElsewhere = (/** @type {any} */ d, /** @type {string} */ p) => pool(d, p).length > 0 && d?.signin?.accounts?.[`${p}Other`] !== true
      && d?.signin?.accounts?.[`${p}SignedOutHere`] !== true && !placingOf(d?.signin, /** @type {any} */ (p));
    // The agents a provider's sign-in holds, named on its card (Core's reading; the Sign in app can read an expired login as
    // signed in, so "stopped working" leads even then, with the card's own Sign in again).
    const heldTpl = (/** @type {{ lost: string[], waiting: string[], checking?: string[] }} */ h, /** @type {string} */ p) => html`${
      // A sign-in the host is checking says so (no "stopped working", no Sign in again for those agents).
      h.checking?.length ? say({ text: W.checking(p, hereName(ctx)), asIs: true }) : nothing}${
      h.lost.length ? say({ text: W.stoppedWorking(p, hereName(ctx), W.whoOf(h.lost)), bad: true, asIs: true }) : nothing}${
      h.waiting.length ? say({ text: W.waitingFor(p, W.whoOf(h.waiting)), asIs: true }) : nothing}`;
    /** A card's line, or nothing when it has nothing to add to the chip. @param {string} t */
    const lineOf = (t) => (t ? html`<p>${t}</p>` : nothing);
    function claudeCard(d, can) {
      const s = d.signin, P = W.claude;
      if (s?.ok === false && s.kind === "not_set_up") return card("claude", P.name, null, html`<p>${W.ownSignin("Claude Code", "/login in Claude Code")}</p>`, { what: "" });   // one signal: the sentence
      const refused = refusedRead("claude", s); if (refused) return refused;
      if (s?.ok === false) return card("claude", P.name, status("bad", "Couldn't check"), html`<p>${W.couldnt}</p>`, { acts: btn(W.tryAgain, load) });
      const cur = s?.current?.claude ?? {}, a = latest(s?.attempts, "claude"), busy = st.busy.has("claude"), list = pool(d, "claude");
      // One state at a time: a sign-in that stopped working leads with that and Sign in again, never also "Signed in as" and an old
      // attempt's failure line under the same chip.
      const h = heldBy(d.roster, "claude", d.signin), stopped = h.lost.length > 0 && !!cur.signedIn;
      const checking = !!h.checking?.length && !h.lost.length && !h.waiting.length && !openNow(a) && !(a?.status === "verifying" && !a.stale);
      const active = list.find((x) => x.active);
      let body, acts = /** @type {any} */ (nothing);
      if (cur.via === "token") return tokenCard("claude", P);
      const others = can ? othersOpen(d, a) : "";
      if (can && openNow(a)) {
        body = html`${starterOf(d, a) ? html`<p class="or-hint" data-started-by>${W.startedBy(starterOf(d, a))}</p>` : nothing}<ol class="or-flow acct-steps" role="list"><li><a class="or-link" href=${a.link} target="_blank" rel="noopener noreferrer">${P.open}</a></li>
          <li>${P.paste}<div class="acct-row"><input class="or-input" id="acct-claude-code" type="password" autocomplete="one-time-code" spellcheck="false" aria-label=${P.paste}>
          ${btn(P.finish, () => { const i = /** @type {HTMLInputElement} */ (el.querySelector("#acct-claude-code")); const code = i.value.trim(); i.value = ""; if (code) act("claude", "/api/signin/code", { attemptId: a.attemptId, code }); }, { primary: true, busy })}</div></li></ol>
          ${restartLink("claude", a)}`;
      } else if (a?.status === "verifying" && !a.stale) {
        body = nothing; acts = btn(W.codex.check, () => act("claude", "/api/signin/check", { attemptId: a.attemptId }), { busy });
      } else if (cur.signedIn) {
        body = html`${stopped ? nothing : lineOf(P.signedIn(cur.account || active?.label || "", when(cur.since)))}${stopped || !attemptAfter(a, cur) ? nothing : lastTry(a, Boolean(others))}${accountRows(d, "claude", can)}${can ? signOutAsk("claude", active ?? OTHER_ROW) : nothing}
          ${active?.cameBack ? say({ text: W.cameBack(active.label || P.name), bad: true, asIs: true }) : nothing}`;
        acts = can ? html`${!checking ? btn(P.again, () => act("claude", "/api/signin/start", startBody("claude", active ? { mode: "reauth", account: active.accountId } : {})), { busy }) : nothing}
          ${linkBtn(P.add, () => act("claude", "/api/signin/start", startBody("claude", { mode: "add" })), "add")}${signOutBtn("claude", active ?? (d.signin?.accounts?.claudeOther === true ? OTHER_ROW : null))}` : nothing;
      } else if (cur.signedIn !== true && placingOf(s, "claude")) {
        // Signed in, but not yet the agents' sign-in: that, and the one way on (Use), never "Not signed in yet." or a login ended elsewhere.
        const pl = /** @type {{ accountId: string, label: string, unfinished: boolean }} */ (placingOf(s, "claude"));
        body = html`<p class="or-hint acct-say bad" role="status" data-placing>${pl.unfinished ? P.placingUnfinished(pl.label) : P.placingFailed(pl.label)}</p>${savedRows(d, "claude", can, true)}`;
        acts = can ? btn(pl.unfinished ? P.finishPlacing : W.tryAgain, () => act("claude", "/api/signin/use", { provider: "claude", accountId: pl.accountId }), { primary: true, busy, attr: "placing" }) : nothing;
      } else if (cur.signedIn === false) {
        // "Not signed in yet." is the Sign in app's own answer; under "Signed in on this computer" it would contradict the state word. So
        // would an old attempt's failure line ("The sign-in stopped before it finished."): left out too.
        body = html`${checking || seatSaysIn(d, "claude") ? nothing : html`<p>${P.none}</p>`}${checking || seatSaysIn(d, "claude") ? nothing : lastTry(a, Boolean(others))}${savedRows(d, "claude", can)}`;
        acts = can && !checking ? btn(P.start, () => act("claude", "/api/signin/start", startBody("claude")), { primary: nextSignin(d) === "claude", busy }) : nothing;
      } else { body = html`<p>${W.couldnt}</p>`; acts = btn(W.tryAgain, load); }
      // Before Claude is signed in here, the lead's model and whose plan it uses.
      const modelLine = cur.signedIn ? "" : leadModelLine(d.roster, ctx.lead);
      return card("claude", P.name, stopped ? status("bad", W.stoppedChip) : checking ? status("off", W.state.checking) : signinState(cur, a, can, "claude"), html`${heldTpl(h, P.name)}${others ? html`${say({ text: W.othersSignin(others, P.name), asIs: true })}${restartLink("claude", a)}` : nothing}${modelLine ? html`<p class="or-hint" data-lead-model>${modelLine}</p>` : nothing}${body}${say(st.notes.claude)}${anywayOffer("claude")}`, { acts, urgent: used("claude", d) && ((cur.signedIn === false && !checking && !seatSaysIn(st.data, "claude")) || h.lost.length > 0), what: whatOf(d, "claude", cur.signedIn ? active : null) });
    }
    function codexCard(d, can) {
      const s = d.signin, P = W.codex;
      if (s?.ok === false && s.kind === "not_set_up") return card("codex", P.name, null, html`<p>${W.ownSignin("Codex", "codex login")}</p>`, { what: "" });   // one signal: the sentence
      const refused = refusedRead("codex", s); if (refused) return refused;
      if (s?.ok === false) return card("codex", P.name, status("bad", "Couldn't check"), html`<p>${W.couldnt}</p>`, { acts: btn(W.tryAgain, load) });
      const cur = s?.current?.codex ?? {}, a = latest(s?.attempts, "codex"), busy = st.busy.has("codex"), active = pool(d, "codex").find((x) => x.active);
      const h = heldBy(d.roster, "codex", d.signin), stopped = h.lost.length > 0 && !!cur.signedIn;   // one state at a time, as Claude's
      const checking = !!h.checking?.length && !h.lost.length && !h.waiting.length && !openNow(a) && !(a?.status === "verifying" && !a.stale);
      let body, acts = /** @type {any} */ (nothing);
      if (cur.via === "token") return tokenCard("codex", P);
      const others = can ? othersOpen(d, a) : "";
      if (can && openNow(a)) {
        body = html`${starterOf(d, a) ? html`<p class="or-hint" data-started-by>${W.startedBy(starterOf(d, a))}</p>` : nothing}<ol class="or-flow acct-steps" role="list"><li><a class="or-link" href=${a.link} target="_blank" rel="noopener noreferrer">${P.open}</a></li>
          <li>${P.type} <code class="acct-code">${a.userCode}</code> ${copyBtn(a.userCode || "")}</li>
          <li>${P.back} ${btn(P.check, () => act("codex", "/api/signin/check", { attemptId: a.attemptId }, { ok: (r) => ((r?.attempt ?? r)?.status === "waiting" ? { text: W.notYet } : null) }), { busy })}</li></ol>
          ${restartLink("codex", a)}`;
      } else if (a?.status === "verifying" && !a.stale) {
        body = nothing; acts = btn(P.check, () => act("codex", "/api/signin/check", { attemptId: a.attemptId }), { busy });
      } else if (cur.signedIn) {
        body = html`${stopped ? nothing : lineOf(P.signedIn(active?.label))}${stopped || !attemptAfter(a, cur) ? nothing : lastTry(a, Boolean(others))}${accountRows(d, "codex", can)}${can ? signOutAsk("codex", active ?? OTHER_ROW) : nothing}
          ${active?.cameBack ? say({ text: W.cameBack(active.label || P.name), bad: true, asIs: true }) : nothing}${notASignin(d)}`;
        acts = can ? html`${!checking && active ? btn(W.claude.again, () => act("codex", "/api/signin/start", startBody("codex", { mode: "reauth", account: active.accountId })), { busy }) : nothing}
          ${linkBtn(P.add, () => act("codex", "/api/signin/start", startBody("codex", { mode: "add" })), "add")}${signOutBtn("codex", active ?? (otherKey(d) ? OTHER_ROW : null))}` : nothing;
      } else if (cur.signedIn === false) {
        body = html`${checking || seatSaysIn(d, "codex") ? nothing : html`<p>${P.none}</p>`}${checking || seatSaysIn(d, "codex") ? nothing : lastTry(a, Boolean(others))}${notASignin(d)}${savedRows(d, "codex", can)}`;
        acts = can && !checking ? btn(P.start, () => act("codex", "/api/signin/start", startBody("codex")), { primary: nextSignin(d) === "codex", busy }) : nothing;
      } else { body = html`<p>${W.couldnt}</p>`; acts = btn(W.tryAgain, load); }
      return card("codex", P.name, stopped ? status("bad", W.stoppedChip) : checking ? status("off", W.state.checking) : signinState(cur, a, can, "codex"), html`${heldTpl(h, P.name)}${others ? html`${say({ text: W.othersSignin(others, P.name), asIs: true })}${restartLink("codex", a)}` : nothing}${body}${say(st.notes.codex)}${anywayOffer("codex")}`, { acts, urgent: used("codex", d) && ((cur.signedIn === false && !checking && !seatSaysIn(st.data, "codex")) || h.lost.length > 0), what: whatOf(d, "codex", cur.signedIn ? active : null) });
    }

    // ---- GitHub (the agents' own GitHub sign-in on this machine, through the Sign in app) ----
    // The provider's states: not_set_up, not_installed, waiting {link, code, expiresAt}, signed_in {account, gitSetup?}, signed_out {ended?},
    // unconfirmed {account}, unavailable. Every one is said as what it is; a read that failed is "Couldn't check", never "Not signed in".
    function githubCard(d, can) {
      const P = W.github, g = d.github, busy = st.busy.has("github");
      const refused = refusedRead("github", g); if (refused) return refused;
      const start = () => act("github", `${GITHUB}/start`, {});
      const signOut = (/** @type {string} */ who) => act("github", `${GITHUB}/signout`, {}, { ok: (r) => (r?.state === "signed_out"
        ? { text: P.signedOut(who), link: P.revoke, asIs: true } : { text: P.signOutFailed, bad: true }) });
      // Sign out asks in place first (as Claude's and Codex's do): what stops, then Sign out again to send it, or Cancel.
      const who = (typeof g?.account === "string" && g.account) || P.name;
      const signOutBtn = can ? btn(W.signOut, () => { st.asking = "github:signout"; paint(); }, { busy, attr: "github-signout" }) : nothing;
      const signOutAsk = st.asking !== "github:signout" ? nothing : html`<div class="or-notice confirm acct-confirm" role="alertdialog"><p>${P.signOutAsk(who)}</p><div class="or-actions">${
        btn(W.signOut, () => { st.asking = null; signOut(who); }, { busy, attr: "github-signout-confirm" })}${btn(W.cancel, () => { st.asking = null; paint(); }, { attr: "github-signout-cancel" })}</div></div>`;
      const couldnt = () => card("github", P.name, status("wait", "Couldn't check"), html`<p>${W.couldnt}</p>${say(st.notes.github)}`, { acts: btn(W.tryAgain, load) });
      // An older Sign in app without these routes answers 404: the same as not set up here.
      if (g?.ok === false && g.status === 404) return card("github", P.name, status("off", "Not set up"), html`<p>${P.notHere}</p>`);
      if (!g || g.ok === false) return couldnt();
      let chip, body = /** @type {any} */ (nothing), acts = /** @type {any} */ (nothing);
      switch (g.state) {
        case "not_set_up": case "unknown_service": chip = status("off", "Not set up"); body = html`<p>${P.notHere}</p>`; break;
        case "not_installed": chip = status("off", "Not installed"); body = html`<p>${P.noCli}</p>`; break;
        case "waiting": {
          // Only GitHub's own page is a link here; the code is GitHub's, shown to type there.
          const link = typeof g.link === "string" && /^https:\/\/github\.com\//.test(g.link) ? g.link : null;
          chip = status("wait", W.state.waiting);
          body = can ? html`<ol class="or-flow acct-steps" role="list">${link ? html`<li><a class="or-link" href=${link} target="_blank" rel="noopener noreferrer">${P.open}</a></li>` : nothing}
            ${g.code ? html`<li>${P.type} <code class="acct-code">${g.code}</code> ${copyBtn(String(g.code))}</li>` : nothing}<li>${P.back}</li></ol>
            <div class="or-acts">${linkBtn(W.restart, start, "github-restart", false, busy)}</div>` : nothing;
          break;
        }
        case "signed_in":
          chip = status("ok", W.state.in);
          body = html`<p>${P.signedIn(typeof g.account === "string" ? g.account : "")}</p>${g.gitSetup === false ? html`${say({ text: P.gitNotSet, bad: true })}${
            can ? html`<div class="or-acts">${linkBtn(W.restart, start, "github-restart", false, busy)}</div>` : nothing}` : nothing}${signOutAsk}`;
          acts = signOutBtn;
          break;
        case "unconfirmed":
          chip = status("wait", "Couldn't check");
          body = html`<p>${P.unconfirmed(typeof g.account === "string" ? g.account : "")}</p>${signOutAsk}`;
          acts = html`${btn(W.tryAgain, load, { busy })}${signOutBtn}`;
          break;
        case "signed_out": {
          // How the last sign-in on this page's machine ended, when it didn't finish; one that was replaced by a newer one says nothing.
          const ended = g.ended === "expired" ? P.expired : g.ended === "declined" ? P.declined : g.ended === "failed" ? P.failed : "";
          chip = status("off", "Not signed in");
          body = html`<p>${P.none}</p>${ended ? html`<p class="or-hint acct-say bad">${ended}</p>` : nothing}`;
          acts = can ? btn(P.start, start, { busy, attr: "github-start" }) : nothing;
          break;
        }
        default: return couldnt();
      }
      return card("github", P.name, chip, html`${body}${say(st.notes.github)}`, { acts });
    }

    // ---- 1Password (project and service secrets) and Vercel (a secret in it) ----
    // A write counts only with the provider's own receipt (done: true); anything else says it may not have been saved, and the fresh read shows.
    const OP_UNCONFIRMED = "We couldn't confirm that change. This is what 1Password has right now.";
    const opPost = (verb, body, ok) => act("op", `/api/hosts/project-secrets/${verb}`, body, { timeoutMs: 20_000, unconfirmed: OP_UNCONFIRMED, ok: (r) => (r?.done === true ? ok : { text: OP_UNCONFIRMED, bad: true }) });
    const secretsOf = (d) => { const s = d.secrets; return { s, here: !notHere(s), ok: s && s.ok !== false && !["unknown", "unsupported"].includes(s.state), connected: !!s?.connected, refs: Array.isArray(s?.references) ? s.references : [] }; };
    function opCard(d, can) {
      const P = W.op, { s, here, ok, connected, refs } = secretsOf(d), busy = st.busy.has("op");
      const refused = refusedRead("op", s); if (refused) return refused;
      if (!here) return card("op", P.name, status("off", "Coming soon"), html`<p>${P.notHere}</p>`);
      if (!ok && s?.state !== "unconfigured") return card("op", P.name, status("wait", "Couldn't check"), html`<p>${W.couldnt}</p>`, { acts: btn(W.tryAgain, load) });
      const tokenForm = html`<p>${P.paste}</p><div class="acct-row"><input class="or-input" id="acct-op-token" type="password" autocomplete="off" spellcheck="false" aria-label=${P.paste}>
        ${btn(P.connect, () => { const i = /** @type {HTMLInputElement} */ (el.querySelector("#acct-op-token")); const token = i.value.trim(); i.value = ""; if (token) opPost("connect", { token }, null); }, { primary: false /* never the next needed sign-in: no orange */, busy })}</div>`;
      // The chip and first line follow the last real check: resolved/used is connected; a refusal or failure says so; anything else
      // (only saved, a stale or unknown check) is 'Saved, not checked yet', never green.
      const checked = ["resolved", "used"].includes(String(s?.state)), failed = ["use_failed", "refused", "unreachable", "unsupported"].includes(String(s?.state));
      const body = !connected ? (can ? tokenForm : html`<p>Not connected yet.</p>`) : html`<p>${checked ? P.connected(refs.length) : failed ? P.failed(refs.length) : P.saved(refs.length)}</p>
        ${refs.length ? html`<ul class="acct-list">${repeat(refs, (r) => r.name, (r) => html`<li><span><code>${r.name}</code> <span class="v2-dim">· ${r.reference}</span></span>
          ${can ? askBtn(`op:ref:${r.name}`, W.remove, "remove-secret", busy) : nothing}${
          can ? redAsk(`op:ref:${r.name}`, W.ask.secret(r.name), W.ask.keep, W.ask.removeVerb, "remove-secret", () => opPost("references", { action: "remove", name: r.name }, null), busy) : nothing}</li>`)}</ul>` : nothing}
        ${can ? html`${st.addOpen ? html`<div class="acct-row"><input class="or-input mono" id="acct-op-name" placeholder="STRIPE_SECRET_KEY" autocomplete="off" spellcheck="false" aria-label="Name">
          <input class="or-input mono" id="acct-op-ref" placeholder="op://Vault/Item/field" autocomplete="off" spellcheck="false" aria-label="1Password reference">
          ${btn("Add", () => { const n = /** @type {HTMLInputElement} */ (el.querySelector("#acct-op-name")).value.trim(), r = /** @type {HTMLInputElement} */ (el.querySelector("#acct-op-ref")).value.trim(); if (n && r) opPost("references", { action: "set", name: n, reference: r }, null).then(() => { st.addOpen = false; paint(); }); }, { busy })}</div>`
          : nothing}
          <div class="or-acts">${st.addOpen ? nothing : linkBtn(P.add, () => { st.addOpen = true; paint(); }, "add")}${askBtn("op:disconnect", P.disconnect, "disconnect")}</div>
          ${redAsk("op:disconnect", W.ask.disconnect, W.ask.keep, W.ask.disconnectVerb, "disconnect", () => opPost("disconnect", {}, null), busy)}` : nothing}`;
      const chip = !connected ? status("off", "Not connected") : checked ? status("ok", "Connected") : failed ? status("bad", "Check failed") : status("wait", "Not checked yet");
      return card("op", P.name, chip, html`${body}${say(st.notes.op)}`);
    }
    function vercelCard(d, can) {
      const P = W.vercel, { here, connected, refs } = secretsOf(d), busy = st.busy.has("op");
      const refused = refusedRead("vercel", d.secrets); if (refused) return refused;
      const set = refs.some((r) => r.name === "VERCEL_TOKEN");
      const body = !here ? html`<p>${W.op.notHere}</p>` : set ? html`<p>${P.set}</p>` : !connected ? html`<p>${P.needsOp}</p>` : html`<p>${P.notSet}</p>
        <ol class="or-flow acct-steps" role="list"><li><a class="or-link" href=${VERCEL_TOKENS} target="_blank" rel="noopener noreferrer">${P.step1}</a></li><li>${P.step2}</li>
          <li>${P.step3}${can ? html`<div class="acct-row"><input class="or-input mono" id="acct-vercel-ref" placeholder="op://Vault/Item/field" autocomplete="off" spellcheck="false" aria-label=${P.step3}>
            ${btn("Add", () => { const r = /** @type {HTMLInputElement} */ (el.querySelector("#acct-vercel-ref")).value.trim(); if (r) opPost("references", { action: "set", name: "VERCEL_TOKEN", reference: r }, null); }, { primary: true, busy })}</div>` : nothing}</li></ol>`;
      return card("vercel", P.name, !here ? status("off", "Coming soon") : set ? status("ok", "Set up") : status("off", "Not set up"), body);
    }

    // ---- Tailscale (this machine on the person's own tailnet) ----
    function tsCard(d, can) {
      const P = W.ts, t = d.ts ?? {}, busy = st.busy.has("ts");
      // Joining or leaving a tailnet is the machine owner's (a tailnet is another way into the machine, around its sign-in): the Sign in provider
      // says canJoin. One that doesn't say it keeps the old rule; anyone else sees one plain line, never buttons that would be refused.
      const ownerOnly = can && t.canJoin === false;
      can = can && t.canJoin !== false;
      const refused = refusedRead("ts", d.ts); if (refused) return refused;
      const join = (authKey) => act("ts", "/api/signin/tailscale/join", authKey ? { authKey } : {}, { ok: (r) =>
        r?.state === "needs_operator" ? ((st.tsOperator = r.command || ""), null) : (st.tsOperator = null, r?.state === "bad_key") ? { text: "That doesn't look like a Tailscale auth key.", bad: true } : r?.state === "key_refused" ? { text: "Tailscale didn't accept that key. Check that it hasn't expired, or make a new one.", bad: true } : null });
      let chip = status("off", "Not connected"), body, acts = /** @type {any} */ (nothing);
      switch (t.ok === false ? "error" : t.state) {
        // 'Coming soon' only where this machine's version really doesn't offer it; not switched on on a self-hosted machine reads 'Not set up'.
        case "not_set_up": if (t.off === true) { chip = status("off", "Not set up"); body = html`<p>${P.offHere}</p>`; } else { chip = status("off", "Coming soon"); body = html`<p>Coming soon.</p>`; } break;
        case "not_installed": body = html`<p>${P.notInstalled}</p>`; break;
        case "not_running": body = html`<p>${P.notRunning}</p>`; break;
        case "off": body = html`<p>${P.off}</p>`; break;
        case "starting": chip = status("wait", "Starting"); body = html`<p>${P.starting}</p>`; break;
        // The command only where the person runs the machine; a hosted machine's provider sends none (it isn't theirs to change).
        case "needs_operator": body = t.command ? html`<p>${P.operator}</p><div class="acct-row"><code class="acct-code">${t.command}</code>${copyBtn(t.command)}</div>` : html`<p>${P.askAdmin}</p>`; break;
        case "awaiting_approval": chip = status("wait", "Waiting"); body = html`<p>${P.admin}</p>`; break;
        case "signed_out":
          // A join refused for privileges, kept (a fresh status still reads signed out): the command where the person runs the machine; on a
          // hosted machine (no command sent) OpenRig's words. "" = refused with no command; null = no refusal held.
          if (!t.loginUrl && typeof st.tsOperator === "string") { body = html`${st.tsOperator ? html`<p>${P.operator}</p><div class="acct-row"><code class="acct-code">${st.tsOperator}</code>${copyBtn(st.tsOperator)}</div>` : html`<p>${P.askAdmin}</p>`}
            `; if (can) acts = btn(P.join, () => { st.tsOperator = null; join(null); }, { busy }); break; }
        {
          // The auth key, offered both before a join and while a login link waits (once the link showed, the card offered
          // nothing else). A key login doesn't need the waiting link.
          const keyField = st.keyOpen ? html`<div class="or-field"><div class="acct-row"><input class="or-input mono" id="acct-ts-key" type="password" autocomplete="off" spellcheck="false" placeholder="tskey-auth-…" aria-label=${P.useKey}>
              ${btn(P.joinKey, () => { const i = /** @type {HTMLInputElement} */ (el.querySelector("#acct-ts-key")); const k = i.value.trim(); i.value = ""; if (TS_KEY.test(k)) { st.keyOpen = false; join(k); } else { st.notes.ts = { text: "That doesn't look like a Tailscale auth key.", bad: true }; paint(); } }, { busy })}</div>
              <p class="or-hint">${P.keyNote}</p></div>` : nothing;
          const keyLink = st.keyOpen ? nothing : linkBtn(P.useKey, () => { st.keyOpen = true; paint(); }, "use-key");
          if (t.loginUrl) {
            // The way out of a waiting login: 'Start a new sign-in' ends it (tailscale logout drops the pending login), back to Join.
            chip = status("wait", "Waiting");
            body = html`<p><a class="or-link" href=${t.loginUrl} target="_blank" rel="noopener noreferrer">${P.approve}</a></p>
              ${can ? html`<p class="or-hint" data-ts-reach>${P.reach}</p>` : nothing}${can ? html`<div class="or-acts">${linkBtn(W.restart, () => { st.left = false; act("ts", "/api/signin/tailscale/leave", {}); }, "restart")}${keyLink}</div>${keyField}` : nothing}`;
            break;
          }
          body = html`${st.left ? html`<p><a class="or-link" href=${ADMIN} target="_blank" rel="noopener noreferrer">${P.left}</a></p>` : html`<p>${P.signedOut}</p>`}
            ${can ? html`<p class="or-hint" data-ts-reach>${P.reach}</p>` : nothing}${can ? keyField : nothing}`;
          if (can) acts = html`${btn(P.join, () => { st.left = false; join(null); }, { busy })}${keyLink}`;
          break;
        }
        case "connected":
          chip = status("ok", "Connected");
          // A tailnet this Studio didn't join (the machine was on it before, or joined some other way): only its name, not this machine's
          // address, the devices on it, or the tailnet's name (often an e-mail), and no Leave (status --json is readable by any local user).
          body = html`<p>${t.managedHere === true ? P.connected(t.tailnet || "your tailnet", t.machine || "this machine", t.ip, t.devicesOnline ?? 0) : P.onlyName}</p>
            <div class="or-notice warn"><p>${P.warn(t.port || 7433)} <a class="or-link" href=${P.lockDownHref} target="_blank" rel="noopener noreferrer" data-ts-lockdown>${P.lockDown} →</a></p><div class="or-actions"><button class="or-btn small" type="button" data-act="copy-rule" @click=${async (e) => { const b = /** @type {HTMLElement} */ (e.currentTarget); try { await navigator.clipboard.writeText(aclRule(t)); b.textContent = W.copied; } catch { st.ruleShown = true; paint(); } }}>${P.copyRule}</button></div>
              ${st.ruleShown ? html`<p class="or-hint">Your browser didn't let this page copy it. Select the rule below and copy it yourself.</p><pre class="acct-code acct-rule">${aclRule(t)}</pre>` : nothing}</div>
            ${t.listening === false ? (t.rebind === true && !rebindLate(st) ? html`<p>${P.restartSelf}</p>`
              : html`<p>${P.restart}</p><div class="acct-row"><code class="acct-code">rig daemon restart</code>${copyBtn("rig daemon restart")}</div>`) : nothing}
            ${t.managedHere === true ? (can ? html`<div class="or-acts">${askBtn("ts:leave", P.leave, "leave", busy)}</div>${redAsk("ts:leave", W.ask.leave, W.ask.stay, W.ask.leaveVerb, "leave",
              () => act("ts", "/api/signin/tailscale/leave", {}, { ok: () => { st.left = true; return null; } }), busy)}` : nothing)
              : html`<p class="or-hint">${P.outside}</p>`}`;
          break;
        default: chip = status("wait", "Couldn't check"); body = html`<p>${W.couldnt}</p>`; acts = btn(W.tryAgain, load);
      }
      return card("ts", P.name, chip, html`${body}${ownerOnly && t.ok !== false ? html`<p class="or-hint" data-ts-owner-only>${P.ownerOnly}</p>` : nothing}${say(st.notes.ts)}`, { acts });
    }

    await load();
    // The one link: start the sign-in the link names, once, through the button's own start (the same act and body), never a second path.
    if (want && !signal.aborted) { const p = startFromLink(st.data, want); want = ""; if (p) act(p, "/api/signin/start", startBody(p)); }
  },
});
