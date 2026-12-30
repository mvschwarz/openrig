import { formatHumanAnswers, type HumanAnswers, type HumanQuestion, type TypedHumanReply } from "@openrig/work-rules/human-questions";

export interface RelaySubmission {
  readonly attributedTo: string;
  readonly text: string;
  readonly channel: string;
  readonly questionId?: string;
  readonly optionId?: string;
  readonly answeredAt?: string;
}

interface AnswerRecord {
  /** The actor's address: what identity and retries match. */
  readonly by: string;
  /** A direct answer from a person this computer's home vouched for: the home's words for them, which the asker reads. */
  readonly reportedAs?: string;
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
    /** A person this linked computer's home vouches for: answers directly as a registered person does. */
    readonly vouched?: boolean;
    /** That person as the home reports them ("<name> on <home>, as <home> reported"): the words the asker reads for them. */
    readonly vouchedBy?: string;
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
    return `RELAYED answer attributed to ${relay.by}; recorded by ${relay.recordedBy} via ${JSON.stringify(relay.channel)} at ${relay.at}${relay.answeredAt ? `; answered at ${relay.answeredAt}` : ""}${target}:\n${relay.text}`;
  }), ...questions.filter(q => formatHumanAnswers([q], direct).length > 0).map(q => {
    // The person who gave this question's direct answer, as the home reported them, when the home vouched for them.
    const reported = [...(journal.directAnswers ?? []), ...journal.corrections].filter(a => a.questionId === q.id).at(-1)?.reportedAs;
    return `Direct answer: ${formatHumanAnswers([q], direct)[0]}${reported ? ` (from ${reported})` : ""}`;
  })].join("\n\n");
}
