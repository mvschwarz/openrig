// @ts-check
// The requests this Studio filed to the network's Needs you for the box's questions (needs-notify.mjs mirrorPass), by Core's request id:
// their outbound rows are bookkeeping in the box's Work (housekeeping.mjs), and only these, never a request a team agent sends a person.
// Filled from the mirror's own records when the notify loop starts and on each send; this process only.
const ids = new Set();
/** @param {string} id */ export const noteMirrored = (id) => { if (typeof id === "string" && id) ids.add(id); };
/** @param {unknown} id */ export const isMirrored = (id) => typeof id === "string" && ids.has(id);
