// @ts-check
// A network agent's address, pod-seat@rig@location (advisor-lead@kernel@cloud1, name-claude1@chats@claude): the one name a person sees for
// it, byte-exact and never lowercased, and the key it's known by on every page. Shared by the page, the host and the network modules, so a
// member one of them lists is never left out by another and every page shows the same string. Pure: no imports.
//
// The forms (Core's addresses, 0.8.2):
// - pod-seat@rig@location inside the network;
// - pod-seat@rig@location@<network id>, only to leave it;
// - pod-seat@rig alone, for an agent the network places on no computer yet (a lowercase pod and seat with one dash between them).
// The old flat seat, <slug>@n-<network id>, is gone: never shown and never accepted.

/** An agent's address in the roster: three parts, four whose fourth (group 1) is a network id, or the two-part pod-seat@rig of an agent the
 *  network places on no computer yet. Never the flat seat. The one roster rule (the network modules and the host's write gate read it). */
export const NETWORK_ADDRESS = /^(?![^@]+@n-[A-Za-z0-9-]+$)(?:[a-z0-9]{1,63}-[a-z0-9]{1,63}@[A-Za-z0-9_-]{1,128}|[A-Za-z0-9][A-Za-z0-9._-]{0,127}@[A-Za-z0-9_-]{1,128}@[A-Za-z0-9][A-Za-z0-9._-]{0,63}(?:@([a-z0-9][a-z0-9-]{1,62}))?)$/;

/** The address to show for an agent, exactly as given, or "" when it isn't one (a flat seat, a person's notice, anything else).
 *  @param {unknown} v */
export const shownAddress = (v) => (typeof v === "string" && NETWORK_ADDRESS.test(v) ? v : "");

/** The words for an address: the About row's label and its copy button, "Copied" for COPIED_MS after a click. */
export const ADDRESS_WORDS = Object.freeze({ address: "Address", copy: "Copy", copied: "Copied" });
export const COPIED_MS = 2000;
