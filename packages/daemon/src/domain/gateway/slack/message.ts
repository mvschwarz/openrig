// Complete, bounded human messages. No content is silently clipped.
// Slack contracts checked 2026-09-10:
// https://docs.slack.dev/reference/methods/chat.postMessage/ (4,000 recommended;
// 40,000 truncation; top-level text is the screen-reader/notification fallback)
// https://docs.slack.dev/reference/block-kit/blocks/section-block/ (3,000)
// https://docs.slack.dev/reference/block-kit/blocks/ (50 blocks)
import { createHash } from "node:crypto";
import { MAX_OPTION_LABEL, type HumanQuestion } from "@openrig/work-rules/human-questions";

export const SLACK_TEXT_CAP = 3900; // Our conservative complete-fallback budget, not Slack’s hard limit.
export const SLACK_SECTION_CAP = 3000;
/** @deprecated Complete rendering ignores excerpt requests. */
export const DEFAULT_BODY_EXCERPT = SLACK_SECTION_CAP;

export interface QitemLike {
  qitemId: string;
  ownerNotificationKind?: string | null;
  summary?: string | null;
  body?: string | null;
  destinationSession?: string | null;
  /** #193 — structured questions, rendered as one button row per question. */
  humanQuestions?: readonly HumanQuestion[] | null;
  /** Posted into a registered shared channel (0.7.3): nobody there can answer, so questions show as text, not buttons. */
  sharedChannel?: boolean | null;
  /** #1013 — row state + tags, so a workflow gate PARKED on a human seat can be
   *  re-rendered for the person instead of posting the seat's agent packet. */
  state?: string | null;
  tags?: readonly string[] | null;
  /** #1013 — the structured evidenceRef: for a parked gate it rides the evidence link/media
   *  path when it is an https ref, else it renders as one Evidence line (never the packet). */
  evidenceRef?: string | null;
  /** The code fence an earlier part of a split brief left open; this body starts inside it. */
  bodyOpenFence?: string | null;
  /** #4401: a row its sender closed before it was posted, delivered as a closed notice: its questions inert, no reply
   *  hint, and who closed it with the recorded resolution. A sender's close is never the person's answer. */
  closedNotice?: { by: string; at: string; resolution: string | null } | null;
  /** #4400: the same unanswered question asked again of the same person on the same row: a short reminder that keeps
   *  the question's answer path (its buttons and the reply hint) instead of the whole brief again. */
  reminder?: { askedAt: string } | null;
}

/** #1013 — a workflow gate row parked on a human seat (the projector parks it
 * `state=blocked, blocked_on=<human seat>` and tags it `gate`; every workflow gate also
 * carries the `workflow` tag — the projector and the runtime both set it). Agents also
 * put `gate` on rows they write by hand, so requiring both keeps a hand-tagged row's
 * own body intact. A gate's body is the agent packet — instance/step/Continuation lines
 * for the seat that resumes after sign-off — while the person needs only the headline
 * (`gate.summary`, plain language per C6) and the evidence link. The row itself is
 * untouched; this gates the OUTBOUND render only. */
export function isHumanGatePacket(q: Pick<QitemLike, "state" | "tags">): boolean {
  const tags = q.tags ?? [];
  return q.state === "blocked" && tags.includes("gate") && tags.includes("workflow");
}

/** M1 A5b — an outbound image attachment. A media-bearing OutboundDecision carries these;
 *  the connector renders each as a Slack Block Kit `image` block on the SHIPPED outbound path.
 *  This is the T1076 seam finally wired (Slice-12's image relay), not a redesign. */
export interface SlackMediaRef {
  imageUrl: string; // a resolvable image URL (https). NEVER a secret-bearing URL (rejected below).
  altText: string;  // accessibility + notification fallback text
}

export interface OutboundMessageOpts {
  sourceLabel: string; // where the queue lives (host/box/rig), from config — never hardcoded
  /** @deprecated Ignored: complete briefs are rendered or explicitly refused. */
  bodyExcerpt?: number;
  /** @deprecated Refused without an accessible projection; use mediaRefs. */
  extraBlocks?: unknown[];
  /** M1 A5b: outbound image attachments, rendered as Block Kit `image` blocks (the wired seam). */
  mediaRefs?: SlackMediaRef[];
  /** An HTTPS evidence reference rendered as a link in the message text and context block. */
  evidenceLink?: string | null;
  /** S10 / A1.2 — the structured seat-attribution header (rig/host/seat/session), rendered as
   *  one sender context line in ONE honest bot identity. Authorship lives in OUR record;
   *  Slack's transport actor stays the app. NEVER a per-message username/icon override. */
  attribution?: SeatAttribution;
  /** The machine this post comes from, shown after the sender ("from lead@my-rig on vps04") when
   *  the sender's session doesn't already name a host. Absent: the sender line is unchanged. */
  machine?: string;
  machineFallback?: string;
  /** S10 interim loudness rule: an escalation MENTIONS its human (`<@Uxxx>`); everything else
   *  stays quiet-threaded. The value is the Slack USER ID (mention semantics require the id,
   *  never a display name). */
  mentionUserId?: string;
  /** Stable decision/part identity. Included in the complete fallback budget. */
  reconcileMarker?: string;
  /** A retry that couldn't confirm whether an earlier attempt landed says so in one context line, left out when it
   *  doesn't fit. */
  possibleRepeat?: boolean;
  /** A post whose ask OpenRig couldn't check is still open says so in the same line, left out the same way. */
  stateUnconfirmed?: boolean;
  /** A post made although the person's quiet hours couldn't be read says so in the same line, left out the same way. */
  quietUnreadable?: boolean;
  /** A post whose evidence file won't be attached because it's outside the shared roots its writer may read says so in
   *  the same line, left out the same way. */
  evidenceNotAttached?: boolean;
}

const POSSIBLE_REPEAT_NOTE = "Delivery may repeat after an earlier unconfirmed attempt.";
const STATE_UNCONFIRMED_NOTE = "OpenRig couldn't check that this ask is still open.";
const QUIET_UNREADABLE_NOTE = "OpenRig couldn't read your quiet hours.";
const EVIDENCE_NOT_ATTACHED_NOTE = "The evidence file isn't attached: it's outside the files its sender may share.";

/** A1.2 — the four attribution fields. */
export interface SeatAttribution {
  seat: string;
  rig?: string;
  host?: string;
  session: string;
}

/** Parse the stamped session triple (`member@rig[@host]`, the 51-09 stored form) into the
 *  attribution fields. A bare/unparseable ref degrades to seat=session (never a throw). */
export function attributionFromSession(sourceSession: string | null | undefined): SeatAttribution | undefined {
  if (!sourceSession) return undefined;
  const parts = sourceSession.split("@");
  if (parts.length >= 2) {
    const a: SeatAttribution = { seat: `${parts[0]}@${parts[1]}`, rig: parts[1], session: sourceSession };
    if (parts.length >= 3) a.host = parts.slice(2).join("@");
    return a;
  }
  return { seat: sourceSession, session: sourceSession };
}

const SLACK_ALT_TEXT_CAP = 2000; // Slack image alt_text hard limit.

/** M1 A5b — turn media refs into Block Kit `image` blocks. Item-7 hygiene: a secret-bearing
 *  image_url (e.g. a webhook URL smuggled as an image) is REFUSED, never forwarded. Alt text is
 *  redacted and validated without clipping. Returns only the well-formed, secret-free image blocks. */
export function buildImageBlocks(mediaRefs: readonly SlackMediaRef[] | undefined): unknown[] {
  if (!mediaRefs?.length) return [];
  const blocks: unknown[] = [];
  for (const m of mediaRefs) {
    const url = String(m.imageUrl || "");
    // Only forward a clean https URL that carries no secret (defense-in-depth, item 7).
    if (!isSafeHttpsUrl(url)) continue;
    blocks.push({
      type: "image",
      image_url: url,
      // R2 B1: alt text is row-carried → the same inert pipeline (redact + neutralize).
      alt_text: bounded(inert(String(m.altText || "attachment")), SLACK_ALT_TEXT_CAP, "image description"),
    });
  }
  return blocks;
}

/** #193 — the block_id / action_id prefixes a click carries back. The inbound path parses
 *  exactly these (one producer, one parser: see parseQuestionAction). */
export const QUESTION_BLOCK_PREFIX = "or-q:";
export const OPTION_ACTION_PREFIX = "or-opt:";
export const TYPED_REPLY_HINT = "Or reply in this thread with your own answer. A typed reply submits your answer without waiting for every question to be answered.";
export const CHANNEL_REPLY_HINT = "Reply in this thread with your answer.";
export const HUMAN_REQUIRED_REPLY_HINT = "Reply in this thread after this question to answer it. Earlier and extra messages still reach the agent as conversation.";

/** Parse a clicked button back into its question and option ids; null if it is not ours. */
export function parseQuestionAction(blockId: unknown, actionId: unknown): { questionId: string; optionId: string } | null {
  if (typeof blockId !== "string" || typeof actionId !== "string") return null;
  if (!blockId.startsWith(QUESTION_BLOCK_PREFIX) || !actionId.startsWith(OPTION_ACTION_PREFIX)) return null;
  const questionId = blockId.slice(QUESTION_BLOCK_PREFIX.length);
  const optionId = actionId.slice(OPTION_ACTION_PREFIX.length);
  return questionId && optionId ? { questionId, optionId } : null;
}

export function recommendationLabel(label: string, recommended = false): string {
  return recommended && !/\(recommended\)/i.test(label) ? `${label} (recommended)` : label;
}
/** A question or option the asking agent marked irreversible says so beside it, once. */
export const IRREVERSIBLE_WORDS = "can't be undone";
export function irreversibleLabel(label: string, irreversible = false): string {
  return irreversible && !label.includes(`(${IRREVERSIBLE_WORDS})`) ? `${label} (${IRREVERSIBLE_WORDS})` : label;
}

/** #193 — the questions as blocks (a section, then a button row, per question) plus the
 *  complete text they must also appear as in the accessible fallback. Without buttons (a shared channel, where a click
 *  records nothing), each question's options are a list and the reader is asked to reply in the thread. */
function buildQuestionBlocks(questions: readonly HumanQuestion[], buttons = true, resolved = false, withThen = true): { blocks: unknown[]; text: string } {
  const blocks: unknown[] = [];
  const lines: string[] = [];
  for (const q of questions) {
    const question = bounded(irreversibleLabel(`*${inert(q.question)}*`, q.irreversible), SLACK_SECTION_CAP, "question");
    // An option's then (what happens next if it's picked) follows its label: "• <label> (recommended): <then>".
    const options = q.options.map((o) => `• ${irreversibleLabel(recommendationLabel(inert(o.label), o.recommended), o.irreversible)}${withThen && o.then ? `: ${inert(o.then)}` : ""}`);
    // With live buttons, a marked choice is said in the question's section, where the person clicks: never on the button itself
    // (a label may already be at Slack's 75-character button limit).
    const marked = buttons && !resolved ? q.options.filter((o) => o.irreversible).map((o) => `"${inert(o.label)}" ${IRREVERSIBLE_WORDS}.`) : [];
    blocks.push({ type: "section", text: { type: "mrkdwn", text: bounded([question, ...marked].join("\n"), SLACK_SECTION_CAP, "question") } });
    lines.push(question, ...options);
    // A resolved decision keeps its questions as history: options as text, no live buttons, no reply hint.
    if (!buttons || resolved) {
      blocks.push(...optionSections(options));
      continue;
    }
    // A button carries only its label, so options with a then are also listed above the buttons, where the person reads them.
    if (withThen && q.options.some((o) => o.then)) blocks.push(...optionSections(options));
    blocks.push({
      type: "actions",
      block_id: `${QUESTION_BLOCK_PREFIX}${q.id}`,
      elements: q.options.map((o) => ({
        type: "button",
        action_id: `${OPTION_ACTION_PREFIX}${o.id}`,
        value: o.id,
        ...(o.recommended ? { style: "primary" } : {}),
        text: { type: "plain_text", text: bounded(inert(o.label), MAX_OPTION_LABEL, "option label") },
      })),
    });
  }
  if (resolved) return { blocks, text: lines.join("\n") };
  const hint = buttons ? TYPED_REPLY_HINT : CHANNEL_REPLY_HINT;
  blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: hint }] });
  lines.push(hint);
  return { blocks, text: lines.join("\n") };
}

/** A question's options as sections of whole lines, each within Slack's section limit: a list that outgrows one section
 *  (long thens, or text that grows when escaped) continues in the next, and a line is never cut, so no escape is split. */
function optionSections(lines: readonly string[]): unknown[] {
  const texts: string[] = [];
  for (const line of lines) {
    const last = texts.length - 1;
    if (last >= 0 && texts[last]!.length + 1 + line.length <= SLACK_SECTION_CAP) texts[last] += `\n${line}`;
    else texts.push(line);
  }
  return texts.map((text) => ({ type: "section", text: { type: "mrkdwn", text: bounded(text, SLACK_SECTION_CAP, "options") } }));
}

// Secret-looking patterns we refuse to forward (item 7 defense-in-depth).
const SECRET_PATTERNS: RegExp[] = [
  /xox[baprs]-[A-Za-z0-9-]+/g, // Slack bot/user/app/refresh tokens
  /xapp-[A-Za-z0-9-]+/g, // Slack app-level (Socket Mode) token
  /https:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, // incoming webhook URL
  /\bBearer\s+[A-Za-z0-9._-]{12,}/gi, // bearer tokens
  /xoxe\.xox[bp]-[A-Za-z0-9-]+/g, // rotation tokens
];

export function containsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((p) => {
    p.lastIndex = 0;
    return p.test(text);
  });
}

const REDACTED_SECRET = "[redacted-secret]";

export function redactSecrets(text: string): string {
  let out = text;
  for (const p of SECRET_PATTERNS) {
    out = out.replace(p, REDACTED_SECRET);
  }
  return out;
}

/** S10 fix-r1 (R2 B1) — STRUCTURAL neutralization of queue-controlled content. Slack's
 *  formatting contract parses control sequences (<@U…>, <!here>, <!channel>, <!subteam^…>,
 *  <url|label>) only from a literal "<"; its documented rule for displaying user-generated
 *  text is to escape exactly &, <, > (docs.slack.dev/messaging/formatting-message-text).
 *  Escaping these three makes EVERY control form inert BY CONSTRUCTION — present and past
 *  forms alike — never a blocklist of known spellings. Ordinary mrkdwn styling (*bold*,
 *  _italic_, bare URLs) uses none of the three and survives untouched. Order matters: "&"
 *  first, or the escapes themselves would be re-escaped. */
export function escapeSlackText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** The untrusted-field pipeline: secrets redacted, then Slack control syntax neutralized. */
function inert(text: string): string {
  return escapeSlackText(redactSecrets(text));
}

/** Split a matched bare URL from what follows it in the sentence: trailing punctuation, a
 *  `)` or `]` with no opening partner inside the URL, and closing `**` or unbalanced `__`
 *  markers. `…/Function_(mathematics)` and `#object.__init__` stay whole. */
function trimBareUrl(match: string): [url: string, rest: string] {
  const count = (s: string, part: string) => s.split(part).length - 1;
  let url = match;
  for (;;) {
    if (url.endsWith("**")) url = url.slice(0, -2);
    else if (url.endsWith("__") && count(url, "__") % 2 === 1) url = url.slice(0, -2);
    else if (/[.,;:!?]$/.test(url)) url = url.slice(0, -1);
    else if (url.endsWith(")") && count(url, ")") > count(url, "(")) url = url.slice(0, -1);
    else if (url.endsWith("]") && count(url, "]") > count(url, "[")) url = url.slice(0, -1);
    else return [url, match.slice(url.length)];
  }
}

/** Convert one non-fenced, already-redacted line of Markdown to inert Slack mrkdwn. The line is
 *  escaped first, so it holds no raw `<` or `>`, and `<n>` can mark a code span or link set aside
 *  without colliding with input. A Markdown `[text](url)` or a Slack `<url|text>` / `<url>` becomes
 *  a live link only for a safe https URL without `<`, `>` or `|` and a label (code included)
 *  without `|`; otherwise it stays escaped text. */
function inlineMarkdownToMrkdwn(line: string): string {
  const held: string[] = [];
  const hold = (rendered: string) => `<${held.push(rendered) - 1}>`;
  const restore = (s: string) => s.replace(/<(\d+)>/g, (_, i: string) => held[Number(i)] ?? "");
  const link = (original: string, url: string, label?: string) => {
    const text = label === undefined ? undefined : restore(label);
    const raw = url.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&");
    if (!isSafeHttpsUrl(raw) || /[<>|]/.test(raw) || text?.includes("|")) return original;
    return hold(text === undefined ? `<${url}>` : `<${url}|${text}>`);
  };
  return restore(escapeSlackText(line)
    .replace(/`[^`\n]+`/g, hold)
    .replace(/\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)/g, (m, label: string, url: string) => link(m, url, label))
    .replace(/&lt;(https:\/\/[^\s|]+?)(?:\|(.+?))?&gt;/g, (m, url: string, label?: string) => link(m, url, label))
    // A bare URL is held as written: Slack links it, and `__` or `**` inside it is not bold.
    .replace(/https:\/\/[^\s<>|`]+/g, (m) => {
      const [url, rest] = trimBareUrl(m);
      return hold(url) + rest;
    })
    // ***bold italic*** is held as `*_x_*` so the rules below leave it alone; ~~strike~~ becomes
    // Slack's ~strike~; *asterisk italic* becomes _italic_ (Slack reads a single * as bold).
    .replace(/\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*/g, (_, inner: string) => hold(`*_${inner}_*`))
    .replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "~$1~")
    .replace(/(?<!\*)\*(?!\*)(?=\S)([^*\n]+?)(?<=\S)\*(?!\*)/g, "_$1_")
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, "*$1*")
    .replace(/__(?=\S)(.+?)(?<=\S)__/g, "*$1*"));
}

const FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

/** One pass over the lines: the converted text, and the fence still open at its end ("" if none). */
function convertMarkdown(text: string, openFence: string): { text: string; openFence: string } {
  let fence = openFence;
  const lines = redactSecrets(text).split("\n").map((line) => {
    const marker = FENCE_PATTERN.exec(line)?.[1];
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = "";
      return escapeSlackText(line);
    }
    if (marker) {
      fence = marker;
      // Slack knows no fence language, and would show it as the code block's first line.
      return line.trim() === marker ? escapeSlackText(line) : marker;
    }
    const heading = /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      if (!heading[1]) return "";
      const inner = inlineMarkdownToMrkdwn(heading[1]);
      // Bold that already holds its own *pair* stays as it is rather than wrapping again.
      return /^\*[^*\n]+\*$/.test(inner) || inner.includes("*") ? inner : `*${inner}*`;
    }
    // Section mrkdwn has no list syntax; a plain "- " reads better than a typed bullet character.
    // A task item's checkbox becomes ☐ or ☑, since mrkdwn has no checkbox.
    const item = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (item) {
      const [, indent = "", rest = ""] = item;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(rest);
      if (task) return `${indent}- ${task[1]?.trim() ? "☑" : "☐"} ${inlineMarkdownToMrkdwn(task[2] ?? "")}`;
      return `${indent}- ${inlineMarkdownToMrkdwn(rest)}`;
    }
    return inlineMarkdownToMrkdwn(line);
  });
  return { text: lines.join("\n"), openFence: fence };
}

/** Agent-written Markdown as Slack mrkdwn, through the same inert pipeline as every other
 *  queue-controlled field (secrets redacted, then &, <, > escaped). `**b**`/`__b__` become
 *  `*b*`, `***b***` `*_b_*`, `~~b~~` `~b~`, `*i*` `_i_`, `#` headings a bold line, `-`/`*`/`+`
 *  list items `- ` (indent kept, a task item's checkbox ☐ or ☑), and safe https `[text](url)`
 *  and `<url|text>` links live links. A list marker needs a following space, so `*bold*` is
 *  not a list item. Code spans and ``` or ~~~ fenced blocks are only escaped (a fence language
 *  is dropped, since Slack would show it as the code's first line). `openFence` is the fence a
 *  split brief's earlier part left open (see openFenceAfter). */
export function markdownToSlackMrkdwn(text: string, openFence = ""): string {
  const converted = convertMarkdown(text, openFence);
  // Slack knows only ``` blocks, and only inside one message: a part that starts or ends inside one is wrapped to match.
  const head = openFence.startsWith("`") ? "```\n" : "";
  const tail = converted.openFence.startsWith("`") ? "\n```" : "";
  return `${head}${converted.text}${tail}`;
}

/** Room a split part needs for the ``` lines markdownToSlackMrkdwn may add around it. */
export const CODE_FENCE_ROOM = 8;

/** The fence still open after `text`, so the next part of a split brief continues inside it. */
export function openFenceAfter(text: string, openFence = ""): string {
  return convertMarkdown(text, openFence).openFence;
}

type RichInline =
  | { type: "text"; text: string; style?: { bold?: boolean; italic?: boolean; strike?: boolean; code?: boolean } }
  | { type: "link"; url: string; text?: string };

// Code spans, Markdown links, Slack links, bare https URLs, then ***bold italic***, ~~strike~~,
// **bold**, __bold__, *italic* and _italic_ (an underscore only at a word boundary, as in Markdown).
const RICH_INLINE = /`([^`\n]+)`|\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))+)\)|<(https:\/\/[^\s|>]+)(?:\|([^>\n]+))?>|(https:\/\/[^\s<>|`]+)|\*\*\*(?=\S)(.+?)(?<=\S)\*\*\*|~~(?=\S)(.+?)(?<=\S)~~|\*\*(?=\S)(.+?)(?<=\S)\*\*|__(?=\S)(.+?)(?<=\S)__|(?<!\*)\*(?!\*)(?=\S)([^*\n]+?)(?<=\S)\*(?!\*)|(?<![\w])_(?=\S)([^_\n]+?)(?<=\S)_(?![\w])/g;

/** One already-redacted list item or table cell as rich text elements. Rich text is never
 *  parsed for mentions or links, so plain text needs no escaping; a link element is emitted
 *  only for a URL that passes the same checks as a mrkdwn link. */
function richInline(text: string): RichInline[] {
  const out: RichInline[] = [];
  const plain = (t: string) => {
    const last = out.at(-1);
    if (last?.type === "text" && !last.style) last.text += t;
    else if (t) out.push({ type: "text", text: t });
  };
  const styled = (inner: string, style: { bold?: boolean; italic?: boolean; strike?: boolean }) => {
    for (const el of richInline(inner)) out.push(el.type === "text" ? { ...el, style: { ...el.style, ...style } } : el);
  };
  const re = new RegExp(RICH_INLINE.source, "g");
  let at = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    plain(text.slice(at, m.index));
    const [all, code, mdLabel, mdUrl, slackUrl, slackLabel, bare, both, strike, b1, b2, italicStar, italicUnderscore] = m;
    const url = mdUrl ?? slackUrl;
    const label = mdLabel ?? slackLabel;
    const bold = b1 ?? b2;
    const italic = italicStar ?? italicUnderscore;
    at = m.index + all.length;
    if (code !== undefined) out.push({ type: "text", text: code, style: { code: true } });
    else if (bare !== undefined) {
      const [target] = trimBareUrl(bare);
      if (isSafeHttpsUrl(target)) out.push({ type: "link", url: target });
      else plain(target);
      // What follows the URL (closing markers included) is parsed again.
      at = re.lastIndex = m.index + target.length;
    // Styled content is parsed again, so a link inside stays a link and the text around it is styled.
    } else if (both !== undefined) styled(both, { bold: true, italic: true });
    else if (strike !== undefined) styled(strike, { strike: true });
    else if (bold !== undefined) styled(bold, { bold: true });
    else if (italic !== undefined) styled(italic, { italic: true });
    else if (url !== undefined && isSafeHttpsUrl(url) && !/[<>|]/.test(url)) out.push(label ? { type: "link", url, text: label } : { type: "link", url });
    else plain(all);
  }
  plain(text.slice(at));
  return out.length ? out : [{ type: "text", text: " " }];
}

const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
// ponytail: Slack documents no indent maximum; 4 covers real briefs and keeps clear of invalid_blocks.
const MAX_LIST_INDENT = 4;
// A task-list item: the checkbox right after the list marker.
const TASK_ITEM = /^\[([ xX])\]\s+(.*)$/;
// A Markdown ATX heading line, as convertMarkdown reads it.
const HEADING_LINE = /^#{1,6}\s+(.*?)(?:\s+#+)?\s*$/;
// Slack caps a header block's plain text at 150 characters.
const MAX_HEADER_TEXT = 150;
// A Markdown horizontal rule: three or more of the same character, spaces allowed between.
const DIVIDER_LINE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;

const TABLE_DELIMITER_CELL = /^:?-+:?$/;
// Slack's table block limits: 100 rows including the header, 20 columns, 10,000 characters in the cells of all tables in one message.
const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 20;
const MAX_TABLE_CELL_CHARS = 10_000;
// Slack does not wrap a column unless asked; a column holding a cell longer than this is wrapped.
const TABLE_WRAP_WIDTH = 40;
// A `:name:` emoji shortcode; Slack renders it in rich text, not in a raw_text table cell.
const TABLE_EMOJI_SHORTCODE = /:[a-z0-9_+-]{2,}:/i;

/** Split one Markdown pipe-table row into trimmed cells. A `|` escaped as `\|` or inside a
 *  backtick code span does not split a cell; one optional outer leading and trailing pipe is
 *  dropped. Null for a line with no pipe at all, so ordinary prose is never a row. */
function splitTableRow(line: string): string[] | null {
  const s = line.trim();
  if (!s.includes("|")) return null;
  const cells: string[] = [];
  let cell = "";
  let tick = 0;
  let endedOnPipe = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    if (ch === "\\" && s[i + 1] === "|") {
      cell += "|";
      i++;
      endedOnPipe = false;
    } else if (ch === "`") {
      let run = 1;
      while (s[i + run] === "`") run++;
      tick = tick === 0 ? run : tick === run ? 0 : tick;
      cell += "`".repeat(run);
      i += run - 1;
      endedOnPipe = false;
    } else if (ch === "|" && !tick) {
      cells.push(cell);
      cell = "";
      endedOnPipe = true;
    } else {
      cell += ch;
      endedOnPipe = false;
    }
  }
  cells.push(cell);
  if (s.startsWith("|")) cells.shift();
  if (endedOnPipe) cells.pop();
  return cells.map((c) => c.trim());
}

type TableCell = { type: "raw_text"; text: string } | { type: "rich_text"; elements: unknown[] };

/** A Markdown pipe table starting at lines[start] rendered as a Slack `table` block, with the
 *  index after its last row and the characters its cells count toward the message's shared
 *  table budget. The header is the first row and the delimiter row carries per-column alignment
 *  (`:--`, `:-:`, `--:`). Null when the lines are not a well-formed table Slack will accept
 *  (no delimiter row, a column-count change, more than 20 columns or 100 rows, or over budget),
 *  and the caller then renders them as ordinary text rather than refusing the message. */
function parsePipeTable(lines: string[], start: number, charsLeft: number): { block: unknown; next: number; chars: number } | null {
  const header = splitTableRow(lines[start] ?? "");
  if (!header || header.length === 0 || header.length > MAX_TABLE_COLUMNS) return null;
  const delimiter = splitTableRow(lines[start + 1] ?? "");
  if (!delimiter || delimiter.length !== header.length || !delimiter.every((c) => TABLE_DELIMITER_CELL.test(c))) return null;
  const rows: string[][] = [header];
  let i = start + 2;
  while (i < lines.length && !FENCE_PATTERN.test(lines[i]!)) {
    const cells = splitTableRow(lines[i]!);
    if (!cells || cells.length !== header.length) break;
    rows.push(cells);
    i++;
  }
  if (rows.length > MAX_TABLE_ROWS) return null;
  const chars = rows.reduce((n, row) => n + row.reduce((m, c) => m + Math.max(c.length, 1), 0), 0);
  if (chars > charsLeft) return null;
  type Align = "left" | "center" | "right";
  const align: Align[] = delimiter.map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : "left"));
  const wrapped = header.map((_, c) => rows.some((row) => (row[c] ?? "").length > TABLE_WRAP_WIDTH));
  const column_settings = header.map((_, c) => ({
    ...(align[c] !== "left" ? { align: align[c] } : {}),
    ...(wrapped[c] ? { is_wrapped: true } : {}),
  }));
  // A cell of plain text is raw text; one with code, bold, a safe https link or an emoji
  // shortcode becomes rich text, the same inline parsing a list item gets (never parsed for
  // mentions). Slack decodes `:name:` shortcodes in rich text but not in a raw_text cell.
  // Slack requires at least one character in a raw_text cell, so an empty one holds a space.
  const cell = (text: string): TableCell => {
    const elements = richInline(text);
    if (elements.every((e) => e.type === "text" && !e.style)) {
      const plain = elements.map((e) => (e.type === "text" ? e.text : "")).join("").trim();
      if (!TABLE_EMOJI_SHORTCODE.test(plain)) return { type: "raw_text", text: plain || " " };
    }
    return { type: "rich_text", elements: [{ type: "rich_text_section", elements }] };
  };
  return { block: { type: "table", column_settings, rows: rows.map((row) => row.map(cell)) }, next: i, chars };
}

/** The body as blocks: runs of list items (outside code fences) become one native `rich_text`
 *  list block each, Markdown pipe tables one `table` block each, headings a `header` block and
 *  rules a `divider` block; everything else stays mrkdwn sections. Nesting is two spaces per level. */
export function buildBodyBlocks(text: string, openFence = ""): unknown[] {
  type List = { type: "rich_text_list"; style: "bullet" | "ordered"; indent: number; offset?: number; elements: unknown[] };
  const blocks: unknown[] = [];
  let fence = openFence;
  let runFence = openFence;
  let run: string[] = [];
  let lists: List[] = [];
  let tableChars = MAX_TABLE_CELL_CHARS;
  const flushText = () => {
    const source = run.join("\n");
    run = [];
    if (!source.trim()) return;
    const converted = markdownToSlackMrkdwn(source, runFence);
    if (converted.trim()) blocks.push({ type: "section", text: { type: "mrkdwn", text: bounded(converted, SLACK_SECTION_CAP, "body") } });
  };
  const flushLists = () => {
    if (lists.length) blocks.push({ type: "rich_text", elements: lists });
    lists = [];
  };
  const lines = redactSecrets(text).split("\n");
  for (let i = 0; i < lines.length; ) {
    const line = lines[i]!;
    const table = fence ? null : parsePipeTable(lines, i, tableChars);
    if (table) {
      flushText();
      flushLists();
      blocks.push(table.block);
      tableChars -= table.chars;
      i = table.next;
      continue;
    }
    const heading = fence ? null : HEADING_LINE.exec(line);
    if (heading) {
      // A header block takes plain text only, so inline markup is reduced to its words.
      const plain = richInline(heading[1] ?? "").map((e) => (e.type === "text" ? e.text : e.text ?? e.url)).join("").trim();
      // An empty heading renders nothing, as in the mrkdwn path; one over Slack's 150-character
      // header cap falls through to a bold mrkdwn line.
      if (!plain || plain.length <= MAX_HEADER_TEXT) {
        if (plain) {
          flushText();
          flushLists();
          blocks.push({ type: "header", text: { type: "plain_text", text: plain, emoji: true } });
        }
        i++;
        continue;
      }
    }
    if (!fence && DIVIDER_LINE.test(line)) {
      flushText();
      flushLists();
      blocks.push({ type: "divider" });
      i++;
      continue;
    }
    const item = fence ? null : LIST_ITEM.exec(line);
    if (item) {
      flushText();
      const [, lead = "", bullet, number, rest = ""] = item;
      const style = bullet ? "bullet" : "ordered";
      const indent = Math.min(MAX_LIST_INDENT, Math.floor(lead.replaceAll("\t", "  ").length / 2));
      // A task item's checkbox becomes ☐ or ☑, since a rich text list has no checkbox element.
      const task = TASK_ITEM.exec(rest);
      const section = { type: "rich_text_section", elements: richInline(task ? `${task[1]?.trim() ? "☑" : "☐"} ${task[2] ?? ""}` : rest) };
      const last = lists.at(-1);
      if (last && last.style === style && last.indent === indent) last.elements.push(section);
      // An ordered run keeps its own numbering (a list starting at 5, or resuming after a nested list or a split).
      else if (number && Number(number) > 1) lists.push({ type: "rich_text_list", style, indent, offset: Number(number) - 1, elements: [section] });
      else lists.push({ type: "rich_text_list", style, indent, elements: [section] });
      i++;
      continue;
    }
    flushLists();
    if (!run.length) runFence = fence;
    run.push(line);
    fence = openFenceAfter(line, fence);
    i++;
  }
  flushText();
  flushLists();
  return blocks;
}

function isSafeHttpsUrl(url: string): boolean {
  if (!/^https:\/\/\S+$/.test(url) || containsSecret(url)) return false;
  try {
    const parsed = new URL(url);
    return !parsed.username && !parsed.password;
  } catch {
    return false;
  }
}

/** Render an HTTPS evidence reference as a link. The URL arrives
 *  pre-filtered as `^https://\S+$` from the delivery
 *  layer; item-7 hygiene still applies (a secret-bearing URL is refused, never
 *  forwarded), and a URL carrying mrkdwn-breaking `<`, `>`, `|` degrades to escaped
 *  plain text rather than a link. Returns null when there is nothing safe to render. */
function buildEvidenceLink(url: string | null | undefined): { text: string; compactText: string; block: unknown } | null {
  const ref = typeof url === "string" ? url.trim() : "";
  if (!ref || !isSafeHttpsUrl(ref)) return null;
  const escapedRef = inert(ref);
  const text = `Evidence: ${escapedRef}`;
  const labels = /[<>|]/.test(ref) ? [text] : [
    `Evidence: <${escapedRef}|evidence>`,
    `<${escapedRef}|evidence>`,
    `<${escapedRef}>`,
  ];
  // Slack auto-links bare URLs in mrkdwn. Keep the complete escaped URL even when its label can't fit.
  const context = labels.find(label => label.length <= SLACK_SECTION_CAP)
    ?? bounded(escapedRef, SLACK_SECTION_CAP, "evidence context");
  const block = { type: "context", elements: [{ type: "mrkdwn", text: context }] };
  return { text, compactText: escapedRef, block };
}

/** S10 fix-r3 (R2 exactly-once) — the STRUCTURAL reconciliation identity: a bounded,
 *  decision-scoped token. decisionId is daemon-minted per decision (never settable through
 *  queue rows) and stable across retries of the same decision, so ONLY the target posted
 *  message carries this exact delimited token — ordinary prose quoting a qitem id (or even a
 *  lookalike built from the qitem id) cannot reproduce it. ONE producer function; the
 *  reconcile scanner matches exactly this function's output — producer and scanner share
 *  identity bytes by construction. Parentheses/colon only: no &,<,> so the token is
 *  escape-stable and never parses as Slack control syntax. */
export function reconcileToken(decisionId: string): string {
  return `(or-mark:${escapeSlackText(String(decisionId))})`;
}

export interface SlackMessagePayload {
  text: string; // notification fallback (always set)
  blocks: unknown[]; // Block Kit (T1076-extensible)
}

export class HumanMessageShapeError extends Error {
  readonly code = "human_message_unrenderable";
}

/** #897 — split text into pieces that each fit `budgetFor(index)` once escaped, so a brief
 *  over one message's limit is posted as several messages instead of refused. Secrets are
 *  redacted before any cut, so a cut can never separate a secret from the pattern that finds
 *  it. A cut prefers a blank line, then a line end, then a space, in the second half of the
 *  room; it never falls inside a surrogate pair. The pieces join back to the redacted text
 *  without its trailing whitespace. */
export function splitForSlack(text: string, budgetFor: (index: number) => number): string[] {
  const pieces: string[] = [];
  let rest = redactSecrets(text).trimEnd();
  while (rest) {
    const budget = budgetFor(pieces.length);
    let end = 0;
    let width = 0;
    while (end < rest.length) {
      const code = rest.charCodeAt(end);
      const step = code >= 0xd800 && code <= 0xdbff && end + 1 < rest.length ? 2 : 1;
      const add = escapeSlackText(rest.slice(end, end + step)).length;
      if (width + add > budget) break;
      width += add;
      end += step;
    }
    if (end === rest.length) {
      pieces.push(rest);
      break;
    }
    if (end === 0) throw new HumanMessageShapeError(`Message part ${pieces.length + 1} has no room for brief text. Shorten the subject.`);
    const room = rest.slice(0, end);
    const boundaries = [room.lastIndexOf("\n\n") + 2, room.lastIndexOf("\n") + 1, room.lastIndexOf(" ") + 1];
    const cut = boundaries.find((at) => at > end / 2) ?? end;
    pieces.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  return pieces;
}

function bounded(text: string, max: number, field: string): string {
  // Count the escaped wire string in UTF-16 units, conservatively. Never slice
  // an entity or surrogate pair; reject the whole request before any post.
  if (text.length > max) {
    throw new HumanMessageShapeError(`${field} is ${text.length} units after escaping (maximum ${max}). Shorten the human brief; put only supplemental context in --human-detail-file. Keep the action and options in the primary body.`);
  }
  return text;
}

/** Longest tag value the gate context line shows, in characters, ellipsis included. */
export const GATE_CONTEXT_VALUE_CAP = 80;

/** Shorten a redacted tag value to GATE_CONTEXT_VALUE_CAP characters: its start and end around
 * `…`, then the first 12 hex characters of the SHA-256 of the whole value. Labels that differ at
 * the start or end stay visibly distinct; for labels that differ only in the cut middle, the
 * digest makes a collision unlikely but doesn't rule it out. Counts code points, so no surrogate
 * pair is split, and keeps a redaction marker whole or leaves it out, never cut. */
function shortenGateValue(value: string): string {
  const tokens: string[] = [];
  value.split(REDACTED_SECRET).forEach((part, index) => {
    if (index > 0) tokens.push(REDACTED_SECRET);
    tokens.push(...Array.from(part));
  });
  const width = (token: string) => (token === REDACTED_SECRET ? REDACTED_SECRET.length : 1);
  if (tokens.reduce((sum, token) => sum + width(token), 0) <= GATE_CONTEXT_VALUE_CAP) return value;
  const hash = ` #${createHash("sha256").update(value).digest("hex").slice(0, 12)}`;
  const room = GATE_CONTEXT_VALUE_CAP - hash.length - 1;
  const take = (from: string[], budget: number): string[] => {
    const kept: string[] = [];
    let used = 0;
    for (const token of from) {
      if (used + width(token) > budget) break;
      kept.push(token);
      used += width(token);
    }
    return kept;
  };
  const head = take(tokens, Math.floor(room / 2));
  const tail = take([...tokens.slice(head.length)].reverse(), room - Math.floor(room / 2)).reverse();
  return `${head.join("")}…${tail.join("")}${hash}`;
}

/** PR #1143 review — the one-line workflow/instance context for a rendered human gate,
 * built from the row's own `workflow:` / `instance:` / `step:` tags. The step rides along
 * only when tagged. Missing tags render as `?` so the line never names the wrong workflow.
 * A hand-made row can carry a tag of any length, so each value is redacted, then shortened
 * (shortenGateValue), and only then is the line escaped, so no escape is split.
 * `instanceOnly` gives the shorter line that still tells two instances apart. */
export function buildGateContextLine(tags: readonly string[], instanceOnly = false): string {
  const tagValue = (prefix: string): string => {
    const raw = tags.find((t) => t.startsWith(`${prefix}:`))?.slice(prefix.length + 1);
    return raw ? shortenGateValue(redactSecrets(raw)) : "?";
  };
  if (instanceOnly) return escapeSlackText(`instance ${tagValue("instance")}`);
  const parts = [`Workflow ${tagValue("workflow")}`, `instance ${tagValue("instance")}`];
  const step = tagValue("step");
  if (step !== "?") parts.push(`step ${step}`);
  return escapeSlackText(parts.join(" · "));
}

/** Pure, deterministic rendering. Queue metadata stays in the durable request;
 * the human sees one sender attribution first, then one subject and the complete body.
 * Where many agents post to one channel, who is asking comes before the ask, in the
 * blocks and in the fallback text a notification shows. */
export function buildOutboundMessage(q: QitemLike, opts: OutboundMessageOpts): SlackMessagePayload {
  const summary = inert(String(q.summary || "(no summary)"));
  // #1013 — a gate parked on a human renders from the structured fields: the headline IS
  // the ask (gate.summary) and the evidenceRef rides the evidence link/media path. When
  // that path won't carry it (a local path, not an https ref), the body falls to a single
  // Evidence line — the raw agent packet (instance/step/Continuation lines for the seat
  // that resumes after sign-off) never does. Without a plain-language summary there is
  // nothing to show the person instead, so the packet stays as the fallback.
  const humanGate = isHumanGatePacket(q) && String(q.summary ?? "").trim() !== "";
  // PR #1143 review — two instances of the same workflow parked at the same gate otherwise
  // render byte-identical messages. One short line from the row's own tags tells the person
  // which workflow instance is asking (never the agent packet).
  const gateContext = humanGate ? buildGateContextLine(q.tags ?? []) : null;
  const gateEvidence = String(q.evidenceRef ?? "").trim();
  // The Evidence path drops out only when the render already carries that same reference —
  // an https ref riding as the evidence link, or a media attachment whose URL IS the ref.
  // An image of a DIFFERENT artifact (the common screenshot case) keeps the Evidence line:
  // without it the human cannot find the referenced document.
  const gateEvidenceCarried = Boolean(opts.evidenceLink)
    || (opts.mediaRefs ?? []).some((m) => m.imageUrl === gateEvidence);
  const closed = q.closedNotice ?? null;
  const reminder = closed ? null : q.reminder ?? null;
  // A closed notice names who closed it and the recorded resolution; a reminder says it's the same question again. The
  // sender's resolution isn't written for Slack, so it's shown within what the status line has left once escaped (at most
  // 1,000 units), cut at a word where it can and never inside an entity or a surrogate pair: a long or `&`-heavy one is
  // shortened, never a reason the notice can't post.
  const closedStatus = (c: NonNullable<QitemLike["closedNotice"]>) => {
    const head = `Closed by ${inert(c.by)} at ${inert(c.at)}`, tail = " · No answer is needed.";
    const said = c.resolution?.replace(/\s+/g, " ").trim();
    if (!said) return bounded(head + tail, SLACK_SECTION_CAP, "status");
    const room = Math.min(1000, SLACK_SECTION_CAP - head.length - tail.length - " · Resolution: …".length);
    const [shown, ...cut] = splitForSlack(said, () => room);
    return bounded(`${head} · Resolution: ${escapeSlackText(shown!)}${cut.length ? "…" : ""}${tail}`, SLACK_SECTION_CAP, "status");
  };
  const statusNote = closed
    ? closedStatus(closed)
    : reminder
      ? bounded(`Reminder: still waiting on this question, asked again at ${inert(reminder.askedAt)}. Answer below or reply in this thread.`, SLACK_SECTION_CAP, "status")
      : null;
  const body = reminder ? "" : humanGate
    ? (!gateEvidence || gateEvidenceCarried
      ? ""
      : bounded(`Evidence: ${inert(gateEvidence)}`, SLACK_SECTION_CAP, "body"))
    : bounded(markdownToSlackMrkdwn(String(q.body || ""), q.bodyOpenFence ?? ""), SLACK_SECTION_CAP, "body");
  const mention = opts.mentionUserId ? `<@${opts.mentionUserId}> :rotating_light: ` : "";
  const headline = bounded(`${mention}*${summary}*`, SLACK_SECTION_CAP, "subject");
  const sender = `From ${inert(opts.attribution?.session || opts.sourceLabel)}`;
  const machineSeg = (value: string | undefined) =>
    opts.attribution && !opts.attribution.host && value ? ` on ${inert(value)}` : "";
  const imageBlocks = buildImageBlocks(opts.mediaRefs);
  const attachmentText = imageBlocks.map((b) => `Image: ${(b as { alt_text: string }).alt_text}`).join("\n");
  const evidence = buildEvidenceLink(opts.evidenceLink);
  const resolvedDecision = q.ownerNotificationKind === "human-decision-resolved";
  if (opts.extraBlocks?.length) {
    throw new HumanMessageShapeError("Extra blocks have no complete accessible fallback. Use mediaRefs for images or author supplemental human detail.");
  }
  // compose also says what it left out or shortened to fit, so a render with thens can be checked against one without.
  const compose = (questionParts: { blocks: unknown[]; text: string } | null): { message: SlackMessagePayload; fitted: string } => {
    const replyHint = q.ownerNotificationKind === "human-required" && !closed
      ? HUMAN_REQUIRED_REPLY_HINT : null;
    // The tail is computed per machine label: the sender line, the supplementary
    // context/repeat decisions that depend on it, and the complete fallback. A
    // configured display name must never refuse a delivery (reviewer on #3265):
    // when the complete fallback overflows the text cap even though the sender
    // line fits, the tail is recomputed once with the durable host ID, keeping
    // the chosen label whenever it fits.
    const computeTail = (machineValue: string | undefined) => {
      let machine = machineSeg(machineValue);
      if (sender.length + machine.length > 2000 && machine && opts.machineFallback) machine = machineSeg(opts.machineFallback);
      const attrFor = bounded(`${sender}${machine}`, 2000, "sender");
      const render = (context: string | null, repeat: string | null, evidenceText?: string) =>
        [attrFor, headline, statusNote, repeat, context, body, questionParts?.text, replyHint, evidenceText, attachmentText, opts.reconcileMarker]
          .filter(Boolean).join("\n");
      const fallback = (context: string | null, repeat: string | null = null) => {
        const text = render(context, repeat, evidence?.text);
        return evidence && text.length > SLACK_TEXT_CAP ? render(context, repeat, evidence.compactText) : text;
      };
      // The gate context line is supplementary: when it alone would push the complete fallback over
      // budget, the instance part alone is tried, and the line is left out only when even that
      // doesn't fit, rather than refusing the gate.
      let shownContext = gateContext;
      if (gateContext && fallback(gateContext).length > SLACK_TEXT_CAP && fallback(null).length <= SLACK_TEXT_CAP) {
        const instanceLine = buildGateContextLine(q.tags ?? [], true);
        shownContext = fallback(instanceLine).length <= SLACK_TEXT_CAP ? instanceLine : null;
      }
      // The repeat, state, quiet-hours and evidence notes are supplementary too: left out rather than refusing a message they would push
      // over a limit.
      const notes = [opts.possibleRepeat ? POSSIBLE_REPEAT_NOTE : null, opts.stateUnconfirmed ? STATE_UNCONFIRMED_NOTE : null,
        opts.quietUnreadable ? QUIET_UNREADABLE_NOTE : null, opts.evidenceNotAttached ? EVIDENCE_NOT_ATTACHED_NOTE : null].filter(Boolean).join(" ");
      const shownRepeat = notes && fallback(shownContext, notes).length <= SLACK_TEXT_CAP ? notes : null;
      const compactEvidence = !!evidence && render(shownContext, shownRepeat, evidence.text).length > SLACK_TEXT_CAP;
      return { attr: attrFor, shownContext, shownRepeat, compactEvidence, text: fallback(shownContext, shownRepeat) };
    };
    // A configured display name that fits the sender line can still push the
    // COMPLETE fallback over the text cap: the durable host ID is tried before
    // anything refuses, and the chosen label stays whenever it fits.
    let tail = computeTail(opts.machine);
    if (tail.text.length > SLACK_TEXT_CAP && opts.machineFallback) tail = computeTail(opts.machineFallback);
    const { attr, shownContext, shownRepeat, compactEvidence } = tail;
    const text = bounded(tail.text, SLACK_TEXT_CAP, "complete fallback");
    const blocks: unknown[] = [{ type: "context", elements: [{ type: "mrkdwn", text: attr }] }, { type: "section", text: { type: "mrkdwn", text: headline } }];
    if (statusNote) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: statusNote }] });
    const repeatBlock = shownRepeat ? { type: "context", elements: [{ type: "mrkdwn", text: shownRepeat }] } : null;
    if (repeatBlock) blocks.push(repeatBlock);
    if (shownContext) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: shownContext }] });
    const bodySection = { type: "section", text: { type: "mrkdwn", text: body } };
    const bodyBlocks = !body.trim() ? [] : humanGate ? [bodySection] : buildBodyBlocks(String(q.body || ""), q.bodyOpenFence ?? "");
    const bodyAt = blocks.length;
    blocks.push(...bodyBlocks);
    if (questionParts) blocks.push(...questionParts.blocks);
    if (replyHint) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: replyHint }] });
    blocks.push(...imageBlocks);
    if (evidence) blocks.push(evidence.block);
    // A body split into many list and text runs falls back to one mrkdwn section rather than refusing the message.
    const bodyFolded = blocks.length > 50 && bodyBlocks.length > 1;
    if (bodyFolded) blocks.splice(bodyAt, bodyBlocks.length, bodySection);
    const repeatDropped = !!repeatBlock && blocks.length > 50;
    if (repeatDropped) blocks.splice(blocks.indexOf(repeatBlock), 1);
    if (blocks.length > 50) throw new HumanMessageShapeError("Message exceeds 50 Slack blocks. Reduce attachments before sending.");
    return { message: { text, blocks }, fitted: JSON.stringify([attr, shownContext, shownRepeat, compactEvidence, bodyFolded, repeatDropped]) };
  };
  const questions = (withThen: boolean) => q.humanQuestions?.length
    ? buildQuestionBlocks(q.humanQuestions, !q.sharedChannel, resolvedDecision || !!closed, withThen) : null;
  // An option's then is supplementary, and it gives way to everything else: the message is sent with its thens only when
  // it then fits Slack's limits with nothing left out or shortened that the labels-only message keeps (OpenRig's notes,
  // the gate context, the display name, the full evidence link, the brief's own blocks). Otherwise it is sent as it would
  // be without them, rather than refused.
  if (!q.humanQuestions?.some((question) => question.options.some((o) => o.then))) return compose(questions(true)).message;
  const labelsOnly = compose(questions(false));
  try {
    const withThens = compose(questions(true));
    if (withThens.fitted === labelsOnly.fitted) return withThens.message;
  } catch (e) {
    if (!(e instanceof HumanMessageShapeError)) throw e;
  }
  return labelsOnly.message;
}
