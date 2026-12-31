// @ts-check
// The Conversation's fold: OpenRig's notices, its checks on stuck work and guidance updates, and the lead's turns that only answer them,
// folded into one quiet line each (index.mjs foldEntries' readers draw it). Its own module so the Agents board's card line (locations.mjs
// saysOf) skips the same upkeep without importing the whole place.
/** A notice from OpenRig the conversation may fold: OpenRig's own maintenance shapes only (skill changes, the skill list, identity context,
 *  compaction, held messages; the host's NOTICES, server/host.mjs). Never by the sender label alone: the host labels every daemon@kernel
 *  envelope "OpenRig", which is also how the hub delivers a network member's request. */
const OPENRIG_NOTICE = [/^\s*OpenRig: your [^\n]{1,80} skill has just changed\./,
  // After an upgrade, the daemon's one-line re-read notice to the kernel operator ("OpenRig: your guidance has just
  // changed. Re-read …"). It folds with OpenRig's guidance notices; the operator's answer (the Press statement, say) is for the person and shows.
  /^\s*OpenRig: your guidance has just changed\./,
  // The installer's new-skill notice ("OpenRig: a skill, <name>, is now installed for you at <path>. Read it
  // now…"), from OpenRig (no seat), folds with OpenRig's other notices.
  /^\s*OpenRig: a skill, [^\n,]{1,80}, is now installed for you\b/,
  // Core's watchdog nudge to a parked seat ("You are parked (arbitrated: …) while holding N open obligations…") folds too.
  /^\s*You are parked \(arbitrated: [^)\n]{1,80}\) while holding \d+ open obligations?\b/,
  /^\s*OpenRig: this seat's skills\./, /^\s*OpenRig-generated identity context\b/,
  /^\s*OpenRig post-compaction turn boundary\./, /^\s*OpenRig (?:automatic compaction preparation|manual compaction)\b/, /^\s*\d+ held messages? (?:was|were) kept for this seat\b/,
  /^\s*OpenRig: new session, with a recap of the earlier one$/];
/** Core's wake notices (a resolved blocker, one or several rows; a fired wake timer), as the host's CORE_WAKE (server/host.mjs) reads
 *  them: the WHOLE text, end to end, so words after Core's own ("… update the row. The deploy failed.") are the seat's and show. The host
 *  already reads a delivered wake whole and sends an exact one as its quiet line (event); any other delivery reaches the page as its first
 *  line with what was sent kept as its original, so a message with an original is never read as a wake here: its text isn't all of it. */
const CORE_WAKE = /^(?:(?:Blocker [^\s;]{1,200} resolved; parked qitem qitem-[A-Za-z0-9-]{8,80} is pending|Wake timer fired for parked qitem qitem-[A-Za-z0-9-]{8,80})\. Resume the recorded continuation and update the row\.|Blocker [^\s;]{1,200} resolved; \d{1,3} parked qitems are pending:(?:\n- qitem-[A-Za-z0-9-]{8,80}){1,100}\nResume each row's recorded continuation and update the row\.)\s*$/;
const isCoreWake = (/** @type {any} */ m) => m.original == null && CORE_WAKE.test(String(m.text ?? "").replace(/\r\n/g, "\n").trim());
/** OpenRig's own checks on stuck work, handed to the agent: Core's stuck sweep and wake escalations.
 *  They're the agent's real input, so they stay in the conversation, folded: "OpenRig checked on the team's work · Show".
 *  Core's exact titles only (queue-stuck-sweep.ts findingTitle, backlogTitle and the custody headlines, through 0.7.21;
 *  queue-wake-ladder.ts escalation), never a word prefix, so a person's own "Watchdog camera: …" or "Checked on the printer: …" stays:
 *    "Stuck sweep: <kind> on <id> …" (before 0.7.21)        "Checked on <qitem id>: <reason> …"
 *    "Checked on <seat>'s work…: <n> items nobody has…"      "Custody not checked: no successor of <id> …" / "… on host <h> for <id> …"
 *    "Wake escalation: <who or count> — <reason>"           "Waiting on the person: <reason>" (a seat at a permission prompt)
 *  The fold's words say only that OpenRig checked on the team's work: a seat waiting on the person isn't stuck. "Waiting on the person: "
 *  is ordinary wording a teammate may use too, so that title folds only from OpenRig itself (the ladder sends it as daemon@kernel, which
 *  the host reads as sender "OpenRig"). The other titles fold from any sender: a stuck-sweep finding carries the seat as its source. */
export const STUCK_WORK = /^\s*(?:Stuck sweep: [a-z-]+ on \S|Checked on (?:qitem-[\w-]+: |\S+'s work\b)|Custody not checked(?:: no successor of | on host )|Wake escalation: )/;
export const PERSON_WAIT = /^\s*Waiting on the person: /;
export const isStuckWorkCheck = (m) => !!m && m.from === "other" && m.handoff === true
  && (STUCK_WORK.test(String(m.text ?? "")) || (m.sender === "OpenRig" && PERSON_WAIT.test(String(m.text ?? ""))));
export const stuckWorkWords = (n) => `OpenRig checked on the team's work${n > 1 ? ` ${n} times` : ""} · Show`;
/** OpenRig's staff tell an agent its guidance changed in the shape of OpenRig's own skill notice, from their seat
 *  ("From <seat> · OpenRig: your <name> skill has just changed. …"). In the owner's conversation that's a run of interventions, so a run from
 *  ONE seat folds into one closed line naming that seat: "<seat> updated <agent>'s guidance". Never "from OpenRig": the sender a seat sends
 *  as is always the one shown, so no seat can pass its words off as OpenRig's, and opened, each reads as before. */
const GUIDANCE = /^\s*OpenRig: your [^\n]{1,80} skill has just changed\./;
export const isGuidanceNotice = (m) => !!m && m.from === "other" && !m.handoff && typeof m.sender === "string" && !!m.sender && m.sender !== "OpenRig" && GUIDANCE.test(String(m.text ?? ""));
// One quiet line, never a count: how often a team updated its own agent is housekeeping, not news for the person.
export const guidanceWords = (sender, agent) => `${sender} updated ${agent}'s guidance`;
/** OpenRig's own guidance notices, from the installer (no seat): a skill changed, or a new one installed. They are the installer's two fixed
 *  first lines, kept word for word. They read as one line, "OpenRig updated <agent>'s guidance", whether
 *  the skill was new or changed. */
const NEW_SKILL = /^\s*OpenRig: a skill, [^\n,]{1,80}, is now installed for you\b/;
/** A lead's answer to a guidance notice is short: an acknowledgement or a "couldn't load it". Longer turns carry real content for the person. */
const ANSWER_MAX = 400;
/** A turn with a link (a result: Markdown, a web address, a Studio path) or a question is for the person, whatever it names (e.g.
 *  "Done: today's front page is up … [Front page](/home/…)" and "…which deposit rule do you want?" must show). */
const FOR_THE_PERSON = /\?|\]\(|https?:\/\/|(?:^|[\s(])\/(?:apps|home|files|needs|work|press)\b/;
/** A link (a result) is always for the person, even in an answer that only re-asks. */
const A_LINK = /\]\(|https?:\/\/|(?:^|[\s(])\/(?:apps|home|files|needs|work|press)\b/;
/** An answer that opens by saying it read the notice's skill or guide ("I've read the digests skill. …", "I've read the arrival and setup
 *  guide."), however the skill is named. */
const READ_IT = /^\s*I(?:'ve| have)? (?:just )?(?:read|re-?read|reviewed|loaded) (?:the|your|my) (?:new |updated |changed )?[^.\n?]{0,60}\b(?:skill|guide)\b/i;
/** A lead that answers every guidance notice in the person's conversation re-asks its open question each time and says the skill changes
 *  nothing ("I've read the digests skill. It covers the daily Press post, and nothing in it applies to your request. … Is the page's main
 *  goal class bookings, online sales, or foot traffic?"). Such an answer folds with the notice only when EVERY sentence after its opener is
 *  either a question it already asked or a plain "this changes nothing", and none carries news. Anything else (a new question, news, an
 *  offer, a reason) shows. */
const sentences = (/** @type {string} */ t) => String(t).split(/(?<=[.?!])\s+/).map((x) => x.trim()).filter(Boolean);
/** An ask, with or without its "?": "…?", "I'd need to know whether …", "tell me which …". */
const ASKS = /\?$|\b(?:need|like|want) to know\b|\b(?:tell|let) me (?:know )?(?:whether|if|which|what)\b/i;
/** The words that make a question: the part after its last colon ("One answer would sharpen it: is the page's main goal …?"). */
const askWords = (/** @type {string} */ q) => longWords(q.includes(":") ? q.slice(q.lastIndexOf(":") + 1) : q);
const longWords = (/** @type {string} */ s) => new Set(String(s).toLowerCase().match(/[a-z]{4,}/g) ?? []);
/** A question repeats an earlier one when at least this share of its words are in ONE earlier question. */
const REPEAT_SHARE = 0.8;
/** "This changes nothing" in the plain ways a lead says it, or what the skill covers. */
const NO_EFFECT = [/\b(?:doesn't|does not|didn't|did not|won't|will not) change\b/i, /\b(?:nothing|none)(?: in it| of it)? appl(?:y|ies)\b/i,
  /\b(?:took|take|needs?|needed) no action\b/i, /\bI haven't (?:built|saved|opened|started|changed)\b/i, /\balready (?:has|have|is in|are in)\b/i,
  /\b(?:is|are|stays?)(?: already)? (?:in|as written in) my (?:first|earlier|last|previous) (?:reply|message|answer)\b/i, /\bstill waiting\b/i,
  /^It (?:covers|is about|explains|describes)\b/];
/** News is never folded: a failure, something blocked, money, a secret, a deadline, or a number. */
export const NEWS = /\b(?:fail(?:ed|s|ing)?|error|broke(?:n)?|expired?|blocked|can't|cannot|couldn't|urgent|deadline|today|password|token|rotate|charged?|deleted|lost|down)\b|\d/i;
/** The lead's earlier asks, for onlyRepeats. @param {string} before the lead's earlier turns */
export const earlierAsks = (before) => sentences(before).filter((x) => ASKS.test(x)).map(askWords);
/** The opener said, every other sentence is an ask it made before or a plain "this changes nothing", and at least one is that ask. */
export function onlyRepeats(/** @type {string} */ t, /** @type {string} */ before) {
  const [, ...rest] = sentences(t), asked = earlierAsks(before);
  if (!rest.length || !asked.length) return false;
  let repeats = 0;
  for (const x of rest) {
    if (NEWS.test(x)) return false;
    if (ASKS.test(x)) {
      const w = [...askWords(x)];
      if (!w.length || !asked.some((e) => w.filter((y) => e.has(y)).length / w.length >= REPEAT_SHARE)) return false;
      repeats++;
    } else if (!NO_EFFECT.some((r) => r.test(x)) || x.length > 160) return false;
  }
  return repeats > 0;
}
/** The skill a guidance notice names, from its fixed first line. */
export const skillOf = (m) => { const t = String(m?.text ?? ""); return (t.match(/^\s*OpenRig: your ([^\n]{1,80}) skill has just changed\./) ?? t.match(NEW_SKILL_NAME))?.[1] ?? null; };
const NEW_SKILL_NAME = /^\s*OpenRig: a skill, ([^\n,]{1,80}), is now installed for you\b/;
const REREAD = /^\s*OpenRig: your guidance has just changed\./;
/** The operator's own turns about that notice (e.g. "I'll inspect the guidance-change row, then read the exact file …";
 *  "I read the updated operator guidance and closed the queue item."): short, no link or question, and about its guidance, the
 *  row or the notice. They fold with it. What changed for the person ("OpenRig was updated. One change for you: your team now
 *  writes the Press …") names none of these, so it shows. */
// Only words tied to the notice itself. A bare "guidance" or "the item" would fold an owner-facing result ("I have
// updated the guidance for the team: the Press starts tonight", "Done: I finished the item you asked about …").
const REREAD_TALK = /\b(?:guidance[- ](?:change|file)|(?:updated|changed|new) (?:operator )?guidance|re-?read|role\.md|queue item|(?:the|that|this) (?:row|notice))\b/i;
/** The re-read notice reaches the operator through the queue's own wake (a direct nudge at startup sent nothing), so it
 *  lands as a hand-off from OpenRig ("[from daemon@kernel …] Queue handoff: <id> - check your queue. Summary: OpenRig: your guidance has just
 *  changed."), its Summary as the text. Only this one line folds as a hand-off; any other hand-off stays the agent's input. */
const isOpenRigReread = (/** @type {any} */ m) => !!m && m.from === "other" && m.sender === "OpenRig" && REREAD.test(String(m.text ?? ""));
export const isOpenRigGuidance = (m) => isOpenRigReread(m) || (isOpenRigNotice(m) && (GUIDANCE.test(String(m.text ?? "")) || NEW_SKILL.test(String(m.text ?? ""))));
/** When Studio's saved address was taken at a start (Core's noticeStudioMoved), it moves once,
 *  and OpenRig hands the operator the same queue envelope as the re-read notice, Summary exactly "OpenRig: Studio has moved.". The operator
 *  is told to TELL the person the new address once, so only OpenRig's hand-off and the operator's own short turns about it fold, into
 *  "1 notice from OpenRig"; the operator's line to the person carries the address (a link), so it always shows. */
const MOVED = /^\s*OpenRig: Studio has moved\./;
/** Core's roster notice to a team's seats when its seats and edges are recorded (roster-ready-notice.ts: Summary "Team seats and edges
 *  recorded (information only)"), handed to the lead through the queue like the re-read notice. Before the person said
 *  anything, the lead's answer to it ("I'm ada-lead@hosted, the orchestrator seat … My queue has one row, qitem-roster-ready-… It's an
 *  information-only notice … I'm idle and waiting for the owner's first request.") showed as the conversation's opening line. OpenRig's own
 *  notices get no answers in the person's conversation, so the notice and the lead's turns about it fold into "1 notice from OpenRig". */
const ROSTER = /^\s*Team seats and edges recorded \(information only\)\.?\s*$/;
const isOpenRigRoster = (/** @type {any} */ m) => !!m && m.from === "other" && m.sender === "OpenRig" && ROSTER.test(String(m.text ?? ""));
/** The lead's turn about that notice: it names the notice's row, calls it information-only, or says "roster notice". Never the bare word
 *  "roster" ("Your team roster is set: …" is a welcome), and never a turn with a link, an ask or news. */
const ROSTER_TALK = /\bqitem-roster-ready-[0-9a-f]{8,40}\b|\binformation[- ]only\b|\broster notice\b/i;
/** Queue ids don't count as news: the turn is read without them. */
const QITEM_ID = /\bqitem-[\w-]+/g;
const ROSTER_MAX = 1200;
/** Only known maintenance sentences belong inside the roster fold. Looking just for an ask or bad news misses ordinary
 *  results ("the page is ready") and instructions without a question mark ("please approve the import"). Keep any sentence
 *  we cannot identify as roster bookkeeping visible, rather than guessing that the whole turn only answers the notice. */
const ROSTER_ONLY = [
  /^I(?:'m| am) [\w.-]+@[\w.-]+(?:, (?:the|an?) (?:orchestrator|lead|builder|reviewer|developer|assistant)(?: seat)?(?: in (?:the )?["“][^"”]{1,80}["”] pod)?(?: of the [\w -]{1,80} rig)?)?\.?$/i,
  /^The only other seat is [\w.-]+@[\w.-]+\.?$/i,
  /^My queue has (?:one|a|1) (?:row|item)[,:]?\s*\.?$/i,
  /^(?:It(?:'s| is)|This is|That is|The row is) an? information[- ]only notice(?:, so I (?:left the row open and claimed nothing|took no action))?\.?$/i,
  /^I(?:'ve| have)? (?:noted|read|acknowledged|recorded) (?:the|that|this) (?:(?:information[- ]only|roster) )*notice\.?$/i,
  /^(?:The|This|That) (?:(?:information[- ]only|roster) )*notice (?:is|was) (?:recorded|noted|read|acknowledged)\.?$/i,
  /^I(?:'m| am) idle(?: and)? waiting for (?:the )?(?:owner|person)'?s? (?:first|next) request\.?$/i,
  /^(?:Acknowledged|Noted|Recorded|Understood)\.?$/i,
];
const isOpenRigMoved = (/** @type {any} */ m) => !!m && m.from === "other" && m.sender === "OpenRig" && MOVED.test(String(m.text ?? ""));
/** The operator's turns about that notice: tied to the notice or its row only, never the move itself (that's the person's news). */
const MOVED_TALK = /\b(?:queue item|(?:the|that|this) (?:row|notice|hand-?off))\b/i;
/** The move is the person's news, however it's worded. A turn that names an address (with or without http://) or the
 *  move itself never folds: "Studio has moved to 127.0.0.1:9451 …", "Studio is now at 127.0.0.1:9451 …". */
const MOVED_NEWS = /\b(?:\d{1,3}(?:\.\d{1,3}){3}|localhost|\[[0-9a-f:]+\])(?::\d{2,5})?\b|\bmoved\b|\bnow at\b/i;
/** OpenRig's notices TO the agent, known by their row (the host's markNotices: from daemon@kernel with Core's openrig-notice tag or id, never
 *  by wording): notice "instructions" (its standing instructions, a guidance change, the organize-work kit) or "notice" (the roster notice).
 *  Text written for an agent isn't the person's conversation: they fold, never drop, so each is one click away. */
const isMarkedNotice = (/** @type {any} */ m) => !!m && m.from === "other" && m.sender === "OpenRig" && (m.notice === "instructions" || m.notice === "notice");
const isMarkedInstructions = (/** @type {any} */ m) => isMarkedNotice(m) && m.notice === "instructions";
/** The one muted line for OpenRig's instruction notices and the agent's turns about them */
export const instructionsWords = (/** @type {string} */ agent) => `OpenRig updated ${agent}'s instructions.`;
/** The agent's turns that only answer such a notice fold with it, and only when EVERY sentence (split at . ! ? and ;) is a known bookkeeping
 *  sentence, as the roster fold's ROSTER_ONLY does: a loose "mentions the notice" rule folded the person's own news and asks along with it
 *  ("Marked it done. Your pottery site is ready; please approve the import"). Any sentence it can't place keeps the whole turn shown. */
/** A bare acknowledgement: bookkeeping after a notice only when no person's turn is waiting (it may be the answer to the person). */
const BARE_ACK = /^(?:Done|OK|Okay|Noted|Acknowledged|Understood|Got it|Thanks)[.!]?$/i;
/** A status answer that could be the answer to the person ("Nothing needs your attention."): bookkeeping only when no one is waiting, as a
 *  bare acknowledgement is. */
const BARE_STATUS = /^Nothing (?:new )?(?:here )?needs your attention[.!]?$/i;
const NOTICE_ONLY = [
  /^(?:I(?:'ve| have)? )?(?:marked|marking|closed|closing|will mark|'ll mark) (?:it|this|that|the (?:row|notice|item|queue item|hand-?off))(?: as)?(?: done| read)?(?: once read)?[.!]?$/i,
  /^(?:(?:It(?:'s| is)|This is|That(?:'s| is)) )?(?:an? )?informational(?: only)?(?: notice| row)?[.!]?$/i,
  /^(?:I(?:'ve| have)? )?(?:re-?read|read|reviewed|noted|loaded)(?: again)? (?:my|the|its|your) (?:updated |new |changed )?(?:instructions|notice|row|standing instructions|guidance|CLAUDE\.md)(?: again)?[.!]?$/i,
  /^(?:No|Nothing) (?:further )?(?:action (?:is )?(?:needed|required)|(?:for me )?to do)(?: (?:from me|on my part|here))?[.!]?$/i,
  /^No action (?:is )?(?:needed|required), so I(?:'ve| have)? (?:marked|closed) it(?: as)? (?:done|read)[.!]?$/i,
  /^(?:The|This|That) (?:row|notice)(?:'s own text)? says to mark it done once read(?:, so I (?:closed|marked) it(?: done)?)?[.!]?$/i,
  /^No sessions of the person's own were found(?: \(only OpenRig's own \d+, which are skipped\))?[.!]?$/i,
  /^(?:The|My) (?:standing )?(?:instructions|guidance) (?:are|is) unchanged(?: from what I(?:'ve| have)? already read)?(?:, so I(?:'m| am) (?:closing|marking) (?:the|this|that) (?:notice|row)(?: as)?(?: done| read)?)?[.!]?$/i,
  /^I(?:'m| am) (?:closing|marking) (?:the|this|that) (?:notice|row)(?: as)?(?: done| read)?[.!]?$/i,
  /^I(?:'ve| have) (?:closed|marked) (?:the|this|that) (?:notice|row)(?: as)?(?: done| read)?[.!]?$/i,
];
const noticeSentences = (/** @type {string} */ t) => String(t).split(/(?<=[.?!;])\s+/).map((x) => x.trim().replace(/;$/, ".")).filter(Boolean);
/** The agent's turns from k that only answer a marked notice: short, no link, and every sentence a known bookkeeping one (a queue id isn't
 *  a word that counts). The first turn that isn't stops the fold, so anything for the person shows. waiting: the person's own turn came
 *  last before the notice, so a bare "Done." may be the answer to the person; then only the notice's own sentences fold. */
const noticeAnswers = (/** @type {any[]} */ messages, /** @type {number} */ k, waiting = false) => {
  const out = [], rules = waiting ? NOTICE_ONLY : [BARE_ACK, BARE_STATUS, ...NOTICE_ONLY];
  for (let x = k; x < messages.length; x++) {
    const m = messages[x], t = String(m?.from === "agent" ? m.text ?? "" : "");
    if (!t || t.length > ANSWER_MAX * 2 || FOR_THE_PERSON.test(t)) break;
    const said = noticeSentences(t.replace(QITEM_ID, "it").replace(/[\u2018\u2019]/g, "'"));
    if (!said.length || !said.every((y) => rules.some((r) => r.test(y)))) break;
    out.push(m);
  }
  return out;
};
/** The conversation's rows and folds, in order, keyed like the rows (a fold by its first notice, so a growing run updates in place and keeps
 *  its open state).
 *  - OpenRig's checks on stuck work fold into their own line.
 *  - Guidance updates fold into "<who> updated <agent>'s guidance": a run from ONE seat names that seat, and OpenRig's own run names OpenRig.
 *    The lead's turns that ANSWER the run fold into the same line (e.g. "…isn't installed here, so I couldn't
 *    load it" read as a failure in the owner's conversation). A turn answers it only when it comes straight after the run (or after another
 *    answering turn), names a skill the run named as a whole word, is short (ANSWER_MAX), and has no link or question (FOR_THE_PERSON). The
 *    first turn that doesn't stops the fold. A result, a question, progress or a longer uptake meant for the person always shows
 *    (never hide real owner-facing messages).
 *  - Any other run of OpenRig's notices folds into "<n> notices from OpenRig".
 *  @param {any[]} messages @param {string[]} keys */
export function foldEntries(messages, keys) {
  const entries = [];
  /** The lead's turns from k that answer notices naming `skills` (or, after the operator's re-read notice, that talk about it: REREAD_TALK). */
  // A skill named in a reply by its short name too ("the notes skill" for hosted-notes).
  const names = (/** @type {string[]} */ skills) => [...new Set(skills.flatMap((n) => [n, n.replace(/^(?:hosted|openrig)-/, "")]))];
  /** The lead's earlier words, for a repeated question (onlyRepeats). */
  const said = (/** @type {number} */ k) => messages.slice(0, k).filter((m) => m?.from === "agent").map((m) => String(m.text ?? "")).join("\n");
  const answers = (/** @type {number} */ k, /** @type {string[]} */ skills, /** @type {RegExp | null} */ talk = null, /** @type {RegExp | null} */ news = null) => {
    const out = [], ns = names(skills);
    for (let x = k; x < messages.length; x++) {
      const m = messages[x], t = String(m?.from === "agent" ? m.text ?? "" : "");
      const names1 = (/** @type {string} */ y) => ns.some((n) => new RegExp(`(?<![\\w-])${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(y));
      const named = names1(t) || (talk?.test(t) ?? false);
      // The lead read the notice and only re-asks what it already asked: still its answer to the notice (a guidance run only: skills given).
      const reread = skills.length > 0 && x === k && READ_IT.test(t) && t.length <= ANSWER_MAX * 2 && !A_LINK.test(t) && onlyRepeats(t, said(k));
      // The plain answer: short, names the skill, no link and no ask (with or without its "?": "I'd still like to know whether …").
      // News (NEWS) never folds, unless it's about the skill itself ("…isn't installed here, so I couldn't load it").
      const plain = t.length <= ANSWER_MAX && !FOR_THE_PERSON.test(t) && !sentences(t).some((y) => ASKS.test(y) || (NEWS.test(y) && !names1(y))) && named;
      if (!t || (news?.test(t) ?? false) || !(reread || plain)) break;
      out.push(m);
    }
    return out;
  };
  // The lead's turns that only answer the roster notice (ROSTER_TALK): their own rule, since such an answer is longer than a guidance
  // acknowledgement and names the row's id (digits, which NEWS would keep).
  const rosterAnswers = (/** @type {number} */ k) => {
    const out = [];
    for (let x = k; x < messages.length; x++) {
      const m = messages[x], t = String(m?.from === "agent" ? m.text ?? "" : "");
      if (!t || t.length > ROSTER_MAX || FOR_THE_PERSON.test(t) || !ROSTER_TALK.test(t)) break;
      // An ask or news in any sentence (a lost sign-in, "tell me what you'd like first") is for the person: it shows.
      if (sentences(t.replace(QITEM_ID, "")).some((y) => ASKS.test(y) || NEWS.test(y))) break;
      if (!sentences(t.replace(QITEM_ID, "").replace(/[‘’]/g, "'")).every((y) => ROSTER_ONLY.some((r) => r.test(y)))) break;
      out.push(m);
    }
    return out;
  };
  /** Whether the person's own turn is the last message before index i that isn't one of OpenRig's notices: their ask is still waiting. */
  const personWaiting = (/** @type {number} */ i) => {
    // An agent's reply that only answers an earlier notice (every sentence the notice's own words) doesn't answer the person either: skipped.
    const onlyNotice = (/** @type {any} */ m) => m?.from === "agent" && ((t) => !!t.length && t.every((y) => NOTICE_ONLY.some((r) => r.test(y))))(noticeSentences(String(m.text ?? "").replace(QITEM_ID, "it").replace(/[\u2018\u2019]/g, "'")));
    for (let x = i - 1; x >= 0; x--) { const m = messages[x]; if (isOpenRigNotice(m) || isMarkedInstructions(m) || onlyNotice(m)) continue; return m?.from === "me"; }
    return false;
  };
  for (let i = 0; i < messages.length; i++) {
    // A run of OpenRig's checks on stuck work folds into its own line, keyed like a notice run.
    if (isStuckWorkCheck(messages[i])) {
      let j = i; while (j + 1 < messages.length && isStuckWorkCheck(messages[j + 1])) j++;
      entries.push({ key: `stuck:${keys[i]}`, stuck: messages.slice(i, j + 1) }); i = j; continue;
    }
    // OpenRig's instruction notices (marked by their row) and the agent's turns about them: one muted line, "OpenRig updated <agent>'s instructions."
    if (isMarkedInstructions(messages[i])) {
      let j = i; while (j + 1 < messages.length && isMarkedInstructions(messages[j + 1])) j++;
      const run = messages.slice(i, j + 1), replies = noticeAnswers(messages, j + 1, personWaiting(i));
      entries.push({ key: `instructions:${keys[i]}`, guidance: run, by: "OpenRig", instructions: true, ...(replies.length ? { replies, order: messages.slice(i, j + 1 + replies.length) } : {}) });
      i = j + replies.length; continue;
    }
    const seat = isGuidanceNotice(messages[i]), ours = !seat && isOpenRigGuidance(messages[i]);
    if (seat || ours) {
      const same = (/** @type {any} */ m) => (seat ? isGuidanceNotice(m) && m.sender === messages[i].sender : isOpenRigGuidance(m));
      // A run, its answers, and the next run from the same sender straight after them, while each is answered: one quiet line ("updated
      // <agent>'s guidance", no count), never a notice and an answer each time.
      const run = [], replies = [];
      let at = i;
      for (;;) {
        let j = at; while (j + 1 < messages.length && same(messages[j + 1])) j++;
        const part = messages.slice(at, j + 1), rs = answers(j + 1, part.map(skillOf).filter(Boolean), part.some((n) => REREAD.test(String(n?.text ?? ""))) ? REREAD_TALK : null);
        run.push(...part); replies.push(...rs);
        at = j + 1 + rs.length;
        if (!rs.length || at >= messages.length || !same(messages[at])) break;
      }
      // order: the notices and answers as they came, for the opened fold.
      entries.push({ key: `guidance:${keys[i]}`, guidance: run, by: seat ? messages[i].sender : "OpenRig", ...(replies.length ? { replies, order: messages.slice(i, at) } : {}) });
      i = at - 1; continue;
    }
    if (!isOpenRigNotice(messages[i])) { entries.push({ key: keys[i], m: messages[i] }); continue; }
    let j = i; while (j + 1 < messages.length && isOpenRigNotice(messages[j + 1]) && !isOpenRigGuidance(messages[j + 1]) && !isMarkedInstructions(messages[j + 1])) j++;
    const run = messages.slice(i, j + 1), replies = run.some(isOpenRigMoved) ? answers(j + 1, [], MOVED_TALK, MOVED_NEWS)
      : run.some(isOpenRigRoster) ? rosterAnswers(j + 1) : run.some(isMarkedNotice) ? noticeAnswers(messages, j + 1, personWaiting(i)) : [];
    entries.push({ key: `notices:${keys[i]}`, run, ...(replies.length ? { replies } : {}) }); i = j + replies.length;
  }
  return entries;
}
export const isOpenRigNotice = (m) => isMarkedNotice(m) || isOpenRigMoved(m) || isOpenRigRoster(m) || (!!m && m.from === "other" && m.sender === "OpenRig" && !m.handoff && (OPENRIG_NOTICE.some((r) => r.test(String(m.text ?? ""))) || isCoreWake(m)));
