import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { OPENRIG_SENDER } from "../lib/pane-envelope.js";

/** The first words of the notice, which Studio's conversation folds with OpenRig's other guidance notices. */
export const GUIDANCE_CHANGED_LINE = "OpenRig: your guidance has just changed.";
/** Stable markers on OpenRig's own notices to the operator. A reader such as Studio's Work and Home can tell these rows from a
 *  person's finished work by the tag, which stays the same when the notice's words change. */
export const GUIDANCE_CHANGED_TAG = "openrig-notice:guidance-changed";
export const STUDIO_MOVED_TAG = "openrig-notice:studio-moved";
const OPERATOR = "operator-agent@kernel";
/** How the operator answers the person after the notice: no narration (an operator that told the person its plan first was
 *  wrong), and the full watchdog list, which shows what a job runs (the compact one doesn't). */
export const QUIET_REPLY = "Do this without a message to the person: no plan, no progress, no confirmation. Don't mention this notice, the queue or your guidance. Check what actually changed for this person's team (rig watchdog list --all-rigs --json --full, their choices). If something did change, tell them once, in their words. If nothing did, say nothing at all, not even that nothing changed.";

export type OperatorGuidanceNotice = "sent" | "recorded" | "unchanged" | "unavailable" | "failed";

/**
 * A kernel operator that the daemon left running or resumed keeps the guidance it launched with: a native resume replays
 * no startup file. When the guidance this install ships differs from the one the operator was last told about, OpenRig
 * tells it once, as a row from OpenRig, so it reads the file before anything else for the person, in the same conversation,
 * and the person's earlier choices stand; the pack's what-changed note, when it was written for this file, is quoted inline. A kernel that's new at this start read today's file at launch, so its guidance is only recorded. With no record
 * yet, a kernel from before counts as told nothing (an upgrade into this version). The record is written only after the
 * notice was created, so a failed one is tried again at the next start. The row carries the queue's own durable wake: the
 * notice runs before startup can deliver anything, and the wake goes once it can.
 */
export async function noticeOperatorGuidance(deps: {
  /** The operator's role.md as this install ships it. */
  rolePath: string;
  /** Where the guidance the operator was last told about is recorded. */
  stateFile: string;
  /** The kernel rig existed before this start (it was left running or is being restored). */
  kernelExisted: boolean;
  create: (row: { sourceSession: string; destinationSession: string; summary: string; body: string; tags: string[]; wakeTrigger: "openrig" }) => Promise<{ qitemId: string }>;
}): Promise<OperatorGuidanceNotice> {
  let sha: string;
  try { sha = createHash("sha256").update(fs.readFileSync(deps.rolePath)).digest("hex"); } catch { return "unavailable"; }
  let recorded: string | undefined;
  try { recorded = (JSON.parse(fs.readFileSync(deps.stateFile, "utf8")) as { roleSha256?: string }).roleSha256; } catch { recorded = undefined; }
  if (recorded === sha) return "unchanged";
  const record = () => {
    fs.mkdirSync(path.dirname(deps.stateFile), { recursive: true });
    fs.writeFileSync(deps.stateFile, JSON.stringify({ roleSha256: sha, rolePath: deps.rolePath }) + "\n");
  };
  if (!deps.kernelExisted) { record(); return "recorded"; }
  // The read comes first and closes the row (otherwise an operator answers "Acknowledged", then dispatches in the old wording, with
  // no read of role.md). The pack's own note puts the changed words in the notice itself. The person hears only what changed for
  // them, never about the notice or the row.
  const note = whatChanged(deps.rolePath, sha);
  const text = [`${GUIDANCE_CHANGED_LINE} Before you do anything else for the person, whether a reply, a dispatch or a row, read ${deps.rolePath} in full, and any OpenRig skill you loaded earlier in this conversation, and follow them from now on. Work you give a seat uses their current wording. Mark this row done only once you've read them. Your earlier choices with the person still stand.`,
    ...(note ? [`What changed in your guidance, in its own words:\n${note}`] : []), QUIET_REPLY].join("\n\n");
  try {
    await deps.create({ sourceSession: OPENRIG_SENDER, destinationSession: OPERATOR, summary: GUIDANCE_CHANGED_LINE, body: text, tags: [GUIDANCE_CHANGED_TAG], wakeTrigger: "openrig" });
    record();
    return "sent";
  } catch { return "failed"; }
}

/** The pack's note beside role.md (what-changed.md), whose first line names the role.md it was written for:
 *  `<!-- for role.md sha256 <hex> -->`. Quoted only for that exact file, so a note left from earlier guidance never is. */
function whatChanged(rolePath: string, sha: string): string | null {
  try {
    const text = fs.readFileSync(path.join(path.dirname(rolePath), "what-changed.md"), "utf8");
    const head = /^<!-- for role\.md sha256 ([0-9a-f]{64}) -->\r?\n/.exec(text);
    return head?.[1] === sha ? text.slice(head[0].length).trim() || null : null;
  } catch { return null; }
}

/** When Studio's saved address was taken and it came up on another, the person is told, never silently. */
export const STUDIO_MOVED_SUMMARY = "OpenRig: Studio has moved.";
export const studioMovedLine = (url: string): string =>
  `Studio has moved to ${url.replace(/\/+$/, "")}: its old address was taken by something else on this computer. Use the new address from now on.`;

/** A Studio address that opens only on this computer: a local Studio's own address, never a sign-in door's https one. */
export function studioAddressIsLocal(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === "localhost" || host.startsWith("127.") || host === "[::1]";
  } catch { return false; }
}

/** Said with a local Studio address the operator is asked to give: a person elsewhere can't open it. */
export const STUDIO_LOCAL_ADDRESS_LINE = "That address opens only on this computer: give it only to someone clearly at this computer. For someone elsewhere, run `rig ui open --json` for Studio's current Tailscale Serve addresses. Use `rig context get reference/studio-local-install.md` for the read/unread state and address selection; never pick the first address by order.";

/** What the person hears in place of a Studio address they couldn't open. */
export const STUDIO_NO_LINK_LINE = "It's waiting for you in Needs you, in your Studio.";

/** `rig daemon start` prints the line (Studio's notice); this tells the kernel's operator once, as a row from OpenRig with the
 *  queue's durable wake (as the guidance notice does), so it says the line to the person the next time they talk. */
export async function noticeStudioMoved(deps: {
  url: string;
  operatorExists: boolean;
  create: (row: { sourceSession: string; destinationSession: string; summary: string; body: string; tags: string[]; wakeTrigger: "openrig" }) => Promise<{ qitemId: string }>;
}): Promise<"sent" | "skipped" | "failed"> {
  if (!deps.operatorExists) return "skipped";
  const local = studioAddressIsLocal(deps.url) ? ` ${STUDIO_LOCAL_ADDRESS_LINE}` : "";
  const body = `${STUDIO_MOVED_SUMMARY} Tell the person once, in these words, the next time you talk with them: "${studioMovedLine(deps.url)}"${local} Don't mention this notice or the queue.`;
  try {
    await deps.create({ sourceSession: OPENRIG_SENDER, destinationSession: OPERATOR, summary: STUDIO_MOVED_SUMMARY, body, tags: [STUDIO_MOVED_TAG], wakeTrigger: "openrig" });
    return "sent";
  } catch { return "failed"; }
}
