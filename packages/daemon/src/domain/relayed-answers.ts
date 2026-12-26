import { formatHumanAnswers, type HumanAnswers, type HumanQuestion, type TypedHumanReply } from "@openrig/work-rules/human-questions";

/** Core's own record of an answer that came back over the network (a mirrored card's copy answered there): the hub item, and
 *  the name the hub gives who answered (null when they chose none). Only Core's network reconcile sets it, always with the
 *  channel "network"; the relayed-answer route never passes one, so no relayer can set it. The channel word isn't reserved. */
export interface NetworkRelay {
  readonly hubQitemId: string;
  readonly answeredByName: string | null;
}

export interface RelaySubmission {
  readonly attributedTo: string;
  readonly text: string;
  readonly channel: string;
  readonly questionId?: string;
  readonly optionId?: string;
  readonly answeredAt?: string;
  /** With channel "network" only, from Core's own network reconcile. Then attributedTo is either the registered person the
   *  hub credits, or the recording seat itself when the answerer isn't a person registered here (never the asked person). */
  readonly network?: NetworkRelay;
}

interface AnswerRecord {
  readonly by: string;
  readonly at: string;
  readonly text: string;
  readonly questionId: string | null;
  readonly optionId?: string;
}

export interface RelayedAnswer extends AnswerRecord {
  readonly kind: "relayed-answer";
  readonly recordedBy: string;
  readonly channel: string;
  readonly answeredAt?: string;
  readonly network?: NetworkRelay;
}

export interface DirectAnswer extends AnswerRecord {
  readonly kind: "direct-answer";
  readonly placement?: TypedHumanReply["placement"];
  readonly eventId?: string;
}

export interface DirectCorrection extends AnswerRecord {
  readonly kind: "direct-correction";
  readonly placement?: TypedHumanReply["placement"];
  readonly qitemId: string;
  readonly eventId?: string;
}

export interface UnplacedReply extends AnswerRecord {
  readonly kind: "unplaced-reply";
  readonly qitemId: string;
  readonly eventId?: string;
}

export interface RelayJournal {
  readonly relays: readonly RelayedAnswer[];
  readonly corrections: readonly DirectCorrection[];
  readonly directAnswers?: readonly DirectAnswer[];
  readonly unplacedReplies?: readonly UnplacedReply[];
  readonly returnId: string | null;
}

export interface RelayedAnswerReceipt {
  readonly item: import("./queue-repository.js").QueueItem;
  readonly replyQitemId: string | null;
  readonly unanswered: string[];
  readonly historyOnly?: true;
  readonly corrected?: boolean;
  readonly unplaced?: boolean;
}

export type RelayAnswerWrite = {
  readonly qitemId: string;
  readonly actorSession: string;
  readonly identityProvenance?: string;
  readonly identityPrincipal?: string;
  readonly writerRuntime?: string;
  readonly nudge?: boolean;
} & ({ readonly relay: RelaySubmission } | {
  readonly direct: {
    readonly questionId?: string;
    readonly optionId?: string;
    readonly text?: string;
    readonly primaryUser?: boolean;
    readonly eventId?: string;
    readonly recovering?: boolean;
    readonly attachments?: { readonly body: string; readonly tag: string };
    /** Send and close: the words close the whole ask, whatever is still open (#3556). */
    readonly closeAsk?: boolean;
  };
});

export type ReturnedRelayAnswer = ((RelayedAnswer | DirectAnswer) & { readonly qitemId: string | null }) | DirectCorrection | UnplacedReply;

export function renderRelayedAnswers(journal: RelayJournal, questions: readonly HumanQuestion[], direct: HumanAnswers): string {
  return [...journal.relays.filter(relay => !journal.corrections.some(answer => answer.questionId === relay.questionId)).map(relay => {
    const target = relay.questionId === null ? "" : `; question ${relay.questionId}${relay.optionId ? `, option ${relay.optionId}` : ""}`;
    const network = relay.network ? `; answered on the network${relay.network.answeredByName ? ` by ${relay.network.answeredByName}` : ""} (hub item ${relay.network.hubQitemId})` : "";
    return `RELAYED answer attributed to ${relay.by}${network}; recorded by ${relay.recordedBy} via ${JSON.stringify(relay.channel)} at ${relay.at}${relay.answeredAt ? `; answered at ${relay.answeredAt}` : ""}${target}:\n${relay.text}`;
  }), ...formatHumanAnswers(questions, direct).map(line => `Direct answer: ${line}`)].join("\n\n");
}
