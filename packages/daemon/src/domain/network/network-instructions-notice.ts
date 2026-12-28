import { OPENRIG_SENDER } from "../../lib/pane-envelope.js";

/** Whether a row is OpenRig's own standing instructions for a network, as giveNetworkInstructions (network-instructions.ts)
 *  gives them: from OpenRig, under that notice's id, its key's 16 hex characters (networkInstructionsKey) then its words' 8.
 *  As isRosterReadyNotice does, it reads who sent the row and its id, never its tags or words, which any row can carry. It
 *  lives apart from network-instructions.ts so the queue's own modules can read it without loading the connector. */
export function isNetworkInstructionsNotice(row: { qitem_id: string; source_session: string }): boolean {
  return row.source_session === OPENRIG_SENDER && /^qitem-network-instructions-[a-f0-9]{16}-[a-f0-9]{8}$/.test(row.qitem_id);
}
