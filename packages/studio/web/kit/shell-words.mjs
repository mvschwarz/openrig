// The words of the shell's own chrome, the same on every Studio and on openrig.ai (the network: "the Studio with no machine"): the header,
// the network chooser and the account menu. One copy for both apps, so they can't drift (they had: "All networks" against "All networks →").
// Studio's shell (web/shell/frame.mjs) and the network's own shell import these; each
// keeps its own words for what only it shows. Studio's are the standard (one product, Studio's patterns first).
export const SHELL_WORDS = Object.freeze({
  studio: "Studio",
  // The chooser: its heading, each network's role, a machine's place words, and its footer link.
  networks: "Your networks",
  owner: "Owner",
  member: "Member",
  hosted: "OpenRig hosts",
  rig: "your computer",
  allNetworks: "All networks →",
  switcher: "Switch network",
  // The header's right side and the account menu, in the contract's order: email, current network · Account, Plan & billing, All
  // networks · Help (a phone's, where the header has none) · Sign out.
  help: "Help",
  yourAccount: "Your account",
  account: "Account",
  plan: "Plan & billing",
  allNetworksMenu: "All networks",
  signOut: "Sign out",
});

/** The account menu's network line: "<network> · Owner" ("owner"), "<network> · Member" (any other role), or the network alone (no role). */
export const menuNetworkLine = (network, role = "") => [String(network ?? "").trim(), role ? (role === "owner" ? SHELL_WORDS.owner : SHELL_WORDS.member) : ""]
  .filter(Boolean).join(" · ");
