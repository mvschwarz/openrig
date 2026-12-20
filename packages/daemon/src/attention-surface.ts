import type { HumanAnswers, HumanQuestion } from "@openrig/work-rules/human-questions";

/** Passive projection over queue, native proof judgments and canonical health. */
export interface AttentionItem {
  id: string;
  kind: "action" | "update";
  summary: string;
  unblocks: string | null;
  urgency: string;
  at: string | null;
  scope: string;
  project: { id: string; root: string } | null;
  source: string;
  recipient?: string | null;
  /** A person's ask's Needs you reference (its own ref: tag, NWX-0141), for a notice or link that names the card. */
  ref?: string;
  /** How the person answers this request where they read it, through mission control as themselves: `approve` (Steering's
   *  one-tap Approve), or `answer` for an ask with questions, which Approve would close without returning their answers.
   *  `answer` takes a choice or their own words, or sends a complete set's recorded answers back, and the answer goes back
   *  to the asker as Slack's answers do. */
  answer?: { verb: "approve" | "answer" | "resolve"; actorSession: string };
  /** On an open informational update addressed to a person: mission control's `dismiss`, which closes it (not approval,
   *  proof of delivery or a reply), its body and history kept. Absent once it's closed. */
  dismiss?: { actorSession: string };
  /** The seat that asked, which the person can open to answer in their own words (the Feed card's Chat). */
  asker?: string;
  /** `conversation`: a team's question to the person that is also in their own conversation with the team (their Claude
   *  Code or Codex, with the openrig plugin). They answer it here or there, and the first answer settles it: the other
   *  place then shows it answered. It's for whoever owns this OpenRig (`recipient` is null), so it's in every person's view.
   *  A seat's permission prompt sent there has no `answer` here: it's answered in the conversation or the seat's terminal. */
  askedIn?: "conversation";
  /** On a conversation question that's been answered (read by opening it, `?item=`, once it's left the list): where it was
   *  answered (`conversation`, `studio`, or `elsewhere` for a seat's or OpenRig's close), by whom, when, and the words. On a
   *  seat's own permission prompt, also whose answer it is (`answeredAs`: the person's own, an agent's relay of it, an
   *  agent's judgment of their words, or `words`: their own words from Needs you, passed to the conversation's agent to judge
   *  and not decided yet), the words OpenRig got from the person (`said`), and the words an agent reports they
   *  said (`reported`), as the prompt's own read keeps them apart. A seat's own permission prompt asked of a person carries
   *  the same, once it's answered: `studio` for a person's answer, `elsewhere` for an agent's. With `answeredAs: "words"`,
   *  `ended` says the prompt then ended before any agent decided on those words, and why (`answered_in_terminal`: it was
   *  answered or cancelled in the seat's terminal), so the words decided nothing; and `notNotified` says those words were
   *  queued for the conversation's agent but it wasn't notified (its held messages were full). */
  answered?: { place: "conversation" | "studio" | "elsewhere"; by: string; at: string; words: string | null;
    answeredAs?: "person" | "relayed" | "agent" | "words"; said?: string; reported?: string; ended?: string; notNotified?: true };
  /** The row's questions and the answers recorded so far, as the queue row holds them. */
  humanQuestions?: HumanQuestion[];
  humanAnswers?: HumanAnswers;
  /** The settings page where the person decides this request directly, without an agent (a pairing request's Approve and
   *  Deny): a TUI settings category, and the request it opens on there. */
  settingsLink?: { category: string; focus: string; label: string };
  /** A queue request's decision revision: the same opaque token its single-row read returns and a settling act can name. */
  revision?: string;
  /** The requests this is about, by ID: a parked row is itself the request; an ask is about the open rows blocked on it
   *  (at most 100). Empty when no request is recorded as waiting on it, which isn't proof that it's about nothing: a
   *  request that names it only in its text isn't counted. */
  about?: string[];
  /** Present when more than 100 open rows are blocked on this ask: `about` is the newest 100, not all of them. */
  aboutTruncated?: true;
}
export interface AttentionDetail {
  item: AttentionItem;
  lines: string[];
  files: Array<{ label: string; path: string }>;
}
export interface AttentionRead {
  scope: "instance";
  readAt: string;
  items: AttentionItem[];
  sources: Array<{ source: string; state: "available" | "unavailable" | "partial"; detail: string }>;
  detail: AttentionDetail | null;
  detailError: string | null;
  /** The event log's newest seq, read before this snapshot: following /api/events from it (Last-Event-ID) replays every
   *  event since, possibly some already reflected here, never one missed. Absent without an event log. */
  watermark?: number;
  /** Whose queue this Feed shows (`view`), and who acts on it. A view, never an identity: acts on what it shows carry the
   *  primary user's authority, the person at the terminal, whoever's queue it is. `requested` names a view that matched no
   *  registered person. Absent when no person is registered. */
  perspective?: {
    viewing: string | null;
    basis: "all" | "default" | "chosen-here" | "unknown";
    requested?: string;
    /** Where the default person came from: the participants file (`chosen`), the only registered person, or nowhere. The TUI
     *  opens on the default's Feed only when one was chosen. */
    defaultSource: "chosen" | "only-person" | "none";
    actingAs: { person: string | null; authority: "primary-user" };
  };
}

// Consumers must use the same lexical human classification as queue selection.
export { isHumanSeatSessionRef } from "./domain/session-name.js";
