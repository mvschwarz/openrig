// OpenRig's own housekeeping in the queue: rows Core raises about the team's work, not work a person asked for. Used by Home's Latest and
// Work shipped. One test, Core's own markers, never a looser copy. items.mjs systemRow (every marker agreeing: the stuck sweep's
// findings and backlog notices, the wake ladder's escalations) already keeps those rows from being items at all; this adds the one other
// row Core makes by id, a recovery finding (queue-recovery.ts recoveryId: qitem-recovery-<16 hex>). A row merely FROM daemon@kernel is not
// housekeeping: Core files network requests, stream intake and gateway deliveries as daemon@kernel too.
import { systemRow, classify } from "./items.mjs";
import { isMirrored } from "./mirrored.mjs";
const RECOVERY = /^qitem-recovery-[0-9a-f]{16}$/;
const PERSON_PEER = /^network-peer:person-[a-z0-9]{16}(?:-[a-z0-9]{1,6})?@/;
export function isOpenRigHousekeeping(row) {
  if (!row || typeof row !== "object") return false;
  return systemRow(row) || (typeof row.qitemId === "string" && RECOVERY.test(row.qitemId));
}

// Work shows work, not bookkeeping. Core writes rows that record how work moved, not
// work a person asked for: In flight showed four "Team seats and edges recorded (information only)" rows, and Done mixed the real result
// with "Permission: … asks to Bash: …", "You answered: …" and "1 new stream observation(s) from you". Work folds these under one closed line
// (Needs you still shows an open permission ask: it's the person's to answer there). Each kind is known by Core's own markers, all agreeing,
// never by a title alone; anything that doesn't match stays a work item.
//   team-notice   roster-ready-notice.ts noticeRosterReady: id qitem-roster-ready-<20 hex>, from daemon@kernel, tag roster-ready
//   stream        stream-intake.ts: id qitem-stream-intake-<16 hex>, from daemon@kernel, tag stream-subscription
//   permission    runner-permissions.ts: the ask, id qitem-runner-permission-<24 hex> with tag runner-permission; and queue-repository.ts's
//                 receipt to the person who answered it (qitem-runner-permission-passed-/kept-<24 hex>, an update)
//   answer        queue-repository.ts createHumanAnswer / the Slack gateway: a person's reply row to an ask (tag human-answer), which the
//                 ask itself already records; Core's reply id (qitem-human-answer-/qitem-slack-answers-<20 hex>) or a person's address as
//                 its source. An agent's own row someone tagged human-answer stays.
//   operator-notice  operator-guidance-notice.js (daemon/dist/domain): OpenRig telling its operator agent its guidance changed or Studio
//                 moved, sourceSession OPENRIG_SENDER "daemon@kernel". Core's contract (trial/notice-markers 9c7e5ec22): each such row carries
//                 exactly one tag, openrig-notice:guidance-changed or openrig-notice:studio-moved (exact keys, never a prefix). Rows written
//                 before it are untagged: those are known by destination OPERATOR "operator-agent@kernel" AND the exact summary
//                 (GUIDANCE_CHANGED_LINE "OpenRig: your guidance has just changed." / STUDIO_MOVED_SUMMARY "OpenRig: Studio has moved.").
//   network-instructions  network-instructions.js (daemon/dist/domain/network): OpenRig giving a connected seat its standing
//                 instructions for its network, from daemon@kernel, id qitem-network-instructions-<16 hex>-<8 hex>, tag
//                 openrig-notice:network-instructions (exact key). It's the seat's to read, not work a person asked for.
//   relay        Core's network binding: the OUTBOUND record of a message a seat sent through the network hub to a PERSON ("To person:owner
//                 via network hub: …"), to daemon@kernel, tagged network-direction:outbound, network-peer:person:<who> and
//                 network-hub-item:qitem-netout-<id>. The hub takes a person:<who> request as an email notice to that person (stored done,
//                 never a card in the network's Needs you), so this row only records that it went. A request to a network AGENT (network-peer:<agent seat>) is real work ("Sent to <agent> through the network") and
//                 stays, and so does an INBOUND hub row (a network request into a seat).
//   correction   the person's own "Not right?" from Studio (tag studio-correction, summary "Not right: …", to the Operator): the line it
//                 corrects moves in the library, so the request itself isn't the person's work (it was listed
//                 on the mission page). Home's Today still shows it, in words (home todayTitle), as the confirmation it was filed.
const ROSTER_READY = /^qitem-roster-ready-[0-9a-f]{20}$/, STREAM_INTAKE = /^qitem-stream-intake-[0-9a-f]{16}$/;
const PERMISSION_ASK = /^qitem-runner-permission-[0-9a-f]{24}$/, PERMISSION_RECEIPT = /^qitem-runner-permission-(?:passed|kept)-[0-9a-f]{24}$/;
const ANSWER_ID = /^qitem-(?:human-answer|slack-answers)-[0-9a-f]{20}$/;
const NOTICE_TAGS = Object.freeze(["openrig-notice:guidance-changed", "openrig-notice:studio-moved"]);
const NOTICE_LINES = Object.freeze(["OpenRig: your guidance has just changed.", "OpenRig: Studio has moved."]);
const HUB_ITEM = /^network-hub-item:qitem-netout-[0-9a-z]{8,64}$/;
const NETWORK_INSTRUCTIONS = /^qitem-network-instructions-[0-9a-f]{16}-[0-9a-f]{8}$/;
/** Core's continuation of a seat's own network request (network-requests.ts continuationId): the seat's reminder to resume once its request
 *  ends, from daemon@kernel, id qitem-netwait-<20 hex>, tagged network-request:<id> and network-request-hub:<hub>. It's the seat's own
 *  bookkeeping ("Resume network request qitem-…"), never the person's work, so it folds like the relay it continues. */
const NETWORK_WAIT = /^qitem-netwait-[0-9a-f]{20}$/;
/** The organize-work kit's notices to a seat (its update, install and remove tells), sent through Core's notice path: a row from daemon@kernel
 *  with one of these tags (exact keys, never a prefix) and a summary in OpenRig's notice words. */
const KIT_TAGS = Object.freeze(["openrig-notice:kit-updated", "openrig-notice:kit-installed", "openrig-notice:kit-removed"]);
/** Which bookkeeping kinds are OpenRig's notices TO an agent, for the agent's Conversation (index.mjs folds them out of the person's words):
 *  "instructions" for the ones that change what the agent reads (guidance, standing instructions, the kit), "notice" for the rest. */
export const CONVERSATION_NOTICE = Object.freeze({ "operator-notice": "instructions", "network-instructions": "instructions", "kit-notice": "instructions", "team-notice": "notice" });
/** A row's kind as a notice to the agent in its Conversation, or null. "Studio has moved" is left to the Conversation's own moved rules (fold.mjs
 *  MOVED): the operator tells the person the new address, which must show. @param {any} row */
export function conversationNotice(row) {
  const kind = workBookkeeping(row);
  if (kind === "operator-notice" && (Array.isArray(row?.tags) && row.tags.includes("openrig-notice:studio-moved") || String(row?.summary ?? "") === "OpenRig: Studio has moved.")) return null;
  return CONVERSATION_NOTICE[kind ?? ""] ?? null;
}
/** The kind of Core bookkeeping a row is, for Work's fold, or null for work. @param {any} row @param {Parameters<typeof classify>[1]} [who]
 *  @returns {"team-notice" | "stream" | "permission" | "answer" | "operator-notice" | "network-instructions" | "kit-notice" | "network-wait" | "relay" | "correction" | null} */
export function workBookkeeping(row, who = {}) {
  if (!row || typeof row !== "object" || typeof row.qitemId !== "string") return null;
  const id = row.qitemId, tags = Array.isArray(row.tags) ? row.tags.filter((t) => typeof t === "string") : [], kernel = row.sourceSession === "daemon@kernel";
  if (ROSTER_READY.test(id) && kernel && tags.includes("roster-ready")) return "team-notice";
  if (STREAM_INTAKE.test(id) && kernel && tags.includes("stream-subscription")) return "stream";
  if (PERMISSION_ASK.test(id) && tags.includes("runner-permission")) return "permission";
  if (PERMISSION_RECEIPT.test(id) && row.humanIntent === "update") return "permission";
  if (tags.includes("human-answer") && (ANSWER_ID.test(id) || ["you", "person"].includes(classify(row.sourceSession, who).kind))) return "answer";
  if (kernel && (tags.some((t) => NOTICE_TAGS.includes(t))
    || (row.destinationSession === "operator-agent@kernel" && NOTICE_LINES.includes(String(row.summary ?? ""))))) return "operator-notice";
  if (kernel && NETWORK_INSTRUCTIONS.test(id) && tags.includes("openrig-notice:network-instructions")) return "network-instructions";
  if (kernel && NETWORK_WAIT.test(id) && tags.some((t) => t.startsWith("network-request:")) && tags.some((t) => t.startsWith("network-request-hub:"))) return "network-wait";
  // The kit's tell: its tag AND a summary in OpenRig's own notice words ("OpenRig: Organize my work was updated."). A row's summary is fixed
  // when it's created and its tags can be added later, so a tag added to an ordinary row never makes it bookkeeping (it stays work in
  // Latest, the queue counts and a stopped agent's restart card).
  if (kernel && tags.some((t) => KIT_TAGS.includes(t)) && /^OpenRig: \S/.test(String(row.summary ?? ""))) return "kit-notice";
  if (row.destinationSession === "daemon@kernel" && tags.includes("network-direction:outbound") && tags.some((t) => HUB_ITEM.test(t))
    && tags.some((t) => t.startsWith("network-peer:person:"))) return "relay";
  // The network copy of one of the box's questions (needs-notify mirrorPass, by its own request id): the box's card is the question, here
  // and on the network; this outbound row only records that it went. A request a team agent sends a person's seat itself stays work.
  // A copy sent as a question to the bound seat's own person (Core's askPerson: tagged network-peer:your person) is the same bookkeeping.
  if (tags.includes("network-direction:outbound") && (tags.some((t) => PERSON_PEER.test(t)) || tags.includes("network-peer:your person")) && isMirrored(id)) return "relay";
  if (tags.includes("studio-correction") && String(row.summary ?? "").startsWith("Not right: ")) return "correction";
  return null;
}
