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
  /** The immutable closing event that a whole reply produced. Later corrections do not rewrite that close. */
  readonly wholeReplyClose?: { readonly transitionId: number; readonly directAnswerIndex: number; readonly correctionsAtClose: number };
}

export interface RelayedAnswerReceipt {
  readonly item: import("./queue-repository.js").QueueItem;
  readonly replyQitemId: string | null;
  readonly unanswered: string[];
  readonly historyOnly?: true;
  readonly corrected?: boolean;
  readonly unplaced?: boolean;
}

/** What a relaying caller saw when it read the ask: its summary and its questions (each question's words and its options' labels). Core
 *  compares them with the ask inside the write, so an answer never lands on a question reworded after the caller read it. */
export type RelayExpectation = {
  readonly summary: string;
  readonly humanQuestions: readonly { readonly question?: unknown; readonly options?: readonly { readonly label?: unknown }[] }[];
};
/** The questions as words only, for comparing what a caller saw with the ask: ids and order of fields don't matter, words and labels do. */
const subjectWords = (questions: readonly { readonly question?: unknown; readonly options?: readonly { readonly label?: unknown }[] }[]) =>
  JSON.stringify(questions.map(q => [String(q?.question ?? ""), (Array.isArray(q?.options) ? q.options : []).map(o => String(o?.label ?? ""))]));
/** Whether the ask still asks what the caller saw. @returns true when its summary and its questions' words are the same */
export function askStillAsks(ask: { readonly summary: string | null; readonly humanQuestions?: readonly { readonly question: string; readonly options: readonly { readonly label: string }[] }[] | null },
  expect: RelayExpectation): boolean {
  return (ask.summary ?? "") === expect.summary && subjectWords(ask.humanQuestions ?? []) === subjectWords(expect.humanQuestions);
}

export type RelayAnswerWrite = {
  readonly qitemId: string;
  /** Optional: what the caller saw (see RelayExpectation). Only a relay that sends it is refused when the ask changed. */
  readonly expect?: RelayExpectation;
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
