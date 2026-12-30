import { CODEX_TURN_STATUS_PATTERN, codexBoxTop } from "../codex-pane-patterns.js";
import {
  AGENT_ACTIVITY_FRESHNESS_MS,
  type AgentActivityStore,
} from "../agent-activity-store.js";
import type { SeatActivityService } from "../seat-activity-service.js";

/**
 * Codex usage-limit banner detector (#763).
 *
 * The reactive tap only accepts a typed `at_limit` hook row, and no hook
 * producer emits one for Codex — the limit surfaces solely as a pane banner.
 * This module matches that banner and records it, so `rig provider signals`
 * and seat status report what the seat itself shows.
 */
export interface CodexLimitBanner {
  /** The "try again at …" text exactly as observed, or null when absent. */
  resetText: string | null;
  /** The banner line, truncated — audit trail for the verdict. */
  evidence: string;
}

// Codex prints a typographic apostrophe (U+2019); older builds use the straight one.
const BANNER_LINE_RE = /^\s*■ You['’]ve hit your usage limit\b/u;
const RESET_RE = /try again at ([^.!\n]+)/i;
const RESET_COMPLETE_RE = /try again at [^.!\n]+[.!]/i;

// Per-token date/time validation (no cross-token regex backtracking). Matches wrapped reset phrases such as
// "4:14 AM", "Dec 10th, 2026 9:14 AM", or "Mon, Dec 10, 2026 9:14 AM UTC" while rejecting prose, short replies
// ("OK."), and incomplete fragments ("May.", "Monday.", "2026.", "Dec 10th, 2026.").
const RESET_TIMEZONE_RE = /^(?:UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|CET|CEST|BST|IST|JST|AEST|AEDT|NZST|NZDT|PT|ET|CT|MT)$/;
const RESET_MONTH_RE = /^(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)$/i;
const RESET_WEEKDAY_RE = /^(?:mon(?:day)?|tue(?:s(?:day)?)?|wed(?:nesday)?|thu(?:rs(?:day)?)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?)$/i;
const RESET_ISO_DATE_RE = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const RESET_DAY_RE = /^(?:[1-9]|[12]\d|3[01])(?:st|nd|rd|th)?$/i;
const RESET_YEAR_RE = /^2\d{3}$/;
const RESET_COLON_TIME_RE = /^(\d{1,2}):([0-5]\d)(?::([0-5]\d))?$/;
const RESET_COMPACT_TIME_RE = /^(?:([1-9]|1[0-2])(?::([0-5]\d)(?::([0-5]\d))?)?)(?:am|pm|a\.m\.|p\.m\.)$/i;
const RESET_MERIDIEM_RE = /^(?:am|pm|a\.m\.|p\.m\.)$/i;
const RESET_HOUR12_RE = /^(?:[1-9]|1[0-2])$/;
const RESET_PRE_PHRASE_RE = /(?:https?:\/\/|settings\/usage|\bupgrade\b|\bpurchase\b|\bcredits?\b|\bvisit\b|\btry\s+again\b)/i;

function stripTrailingComma(raw: string): string {
  return raw.endsWith(",") ? raw.slice(0, -1) : raw;
}

function isResetDateTimeToken(raw: string): boolean {
  const token = stripTrailingComma(raw);
  if (!token) return false;
  return RESET_DAY_RE.test(token)
    || RESET_YEAR_RE.test(token)
    || RESET_ISO_DATE_RE.test(token)
    || RESET_COLON_TIME_RE.test(token)
    || RESET_COMPACT_TIME_RE.test(token)
    || RESET_MERIDIEM_RE.test(token)
    || RESET_MONTH_RE.test(token)
    || RESET_WEEKDAY_RE.test(token)
    || RESET_TIMEZONE_RE.test(token)
    || /^at$/i.test(token);
}

function isResetContinuationLine(line: string): boolean {
  const trimmed = line.trim().replace(/[.!]$/, "").trimEnd();
  if (!trimmed) return false;
  return trimmed.split(/\s+/).every(isResetDateTimeToken);
}

/**
 * True only when `resetText` (the substring captured after `try again at `) forms a complete
 * `[DatePrefix] ClockTime [Timezone]` phrase. Incomplete fragments like "May", "Monday", "2026",
 * or "Dec 10th, 2026" return false so they are never consumed as a finished banner.
 */
function isCompleteResetPhrase(resetText: string): boolean {
  const trimmed = resetText.trim();
  if (!trimmed) return false;
  const tokens = trimmed.split(/\s+/);
  if (tokens.length > 8) return false;

  let pos = 0;
  // Optional date prefix: ISO date, or [Weekday] [Month Day [Year]].
  if (RESET_ISO_DATE_RE.test(stripTrailingComma(tokens[pos]!))) {
    pos += 1;
  } else {
    if (pos < tokens.length && RESET_WEEKDAY_RE.test(stripTrailingComma(tokens[pos]!))) {
      pos += 1;
    }
    if (pos < tokens.length && RESET_MONTH_RE.test(tokens[pos]!)) {
      if (pos + 1 >= tokens.length || !RESET_DAY_RE.test(stripTrailingComma(tokens[pos + 1]!))) {
        return false;
      }
      pos += 2;
      if (pos < tokens.length && RESET_YEAR_RE.test(stripTrailingComma(tokens[pos]!))) {
        pos += 1;
      }
    }
  }

  // Optional "at" connector between a date prefix and clock time (e.g. "Monday at 5 PM").
  if (pos > 0 && pos < tokens.length && /^at$/i.test(tokens[pos]!)) {
    pos += 1;
  }

  // Required clock time: HH:MM[:SS] [AM/PM], H AM/PM, or compact 5PM / 4:14AM.
  if (pos >= tokens.length) return false;
  const timeToken = tokens[pos]!;
  const colonMatch = RESET_COLON_TIME_RE.exec(timeToken);
  if (colonMatch) {
    const hour = Number(colonMatch[1]);
    if (pos + 1 < tokens.length && RESET_MERIDIEM_RE.test(tokens[pos + 1]!)) {
      if (hour < 1 || hour > 12) return false;
      pos += 2;
    } else {
      if (hour < 0 || hour > 23) return false;
      pos += 1;
    }
  } else if (RESET_HOUR12_RE.test(timeToken) && pos + 1 < tokens.length && RESET_MERIDIEM_RE.test(tokens[pos + 1]!)) {
    pos += 2;
  } else if (RESET_COMPACT_TIME_RE.test(timeToken)) {
    pos += 1;
  } else {
    return false;
  }

  // Optional single timezone abbreviation.
  if (pos < tokens.length && RESET_TIMEZONE_RE.test(tokens[pos]!)) {
    pos += 1;
  }

  return pos === tokens.length;
}

function isPreResetBannerContinuation(previousJoined: string, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (RESET_PRE_PHRASE_RE.test(trimmed)) return true;
  if (/\btry$/i.test(previousJoined)) {
    if (/^again(?:\s+at)?$/i.test(trimmed)) return true;
    if (/^again\s+at\s+\S/i.test(trimmed)) {
      return isResetContinuationLine(trimmed.replace(/^again\s+at\s+/i, ""));
    }
    return false;
  }
  if (/\btry\s+again$/i.test(previousJoined)) {
    if (/^at$/i.test(trimmed)) return true;
    if (/^at\s+\S/i.test(trimmed)) {
      return isResetContinuationLine(trimmed.replace(/^at\s+/i, ""));
    }
    return false;
  }
  if (/\btry\s+again\s+at$/i.test(previousJoined)) {
    return isResetContinuationLine(trimmed);
  }
  if (/^try$/i.test(trimmed)) return true;
  if (!/[.!?]$/.test(previousJoined)
      && trimmed.split(/\s+/).every((token) => /^(?:to|pro|plus|more|or|try)$/i.test(token))) {
    return true;
  }
  return false;
}

// Fenced code blocks: banner-shaped text an agent printed is quoted content,
// not the seat's own state.
const FENCE_RE = /^\s*```/;

// A prompt can be a draft composer or a submitted message; its suffix decides.
const INPUT_LINE_RE = /^\s*›(?:\s|$)/;

/**
 * Match the banner's own line form: the ■ marker must lead (after indent).
 * An agent quoting the sentence, or an error line merely containing the
 * words without the marker, never matches. A match inside a fenced code
 * block is quoted agent output, not seat state. And the banner must still be
 * the most recent content: anything below it other than the composer
 * or footer (a user message, a reply, further output) means a recovered seat
 * whose old banner merely scrolled into view — Codex prints a new banner at
 * the bottom when the limit hits again, so that is still detected.
 */
export function detectCodexLimitBanner(paneContent: string): CodexLimitBanner | null {
  const lines = paneContent.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!BANNER_LINE_RE.test(line)) continue;
    if (isFenced(lines, i)) continue;
    // Once a banner is established, its following user blocks cannot supply
    // output or alter quote boundaries. Keep initial banner recognition intact.
    const after = withoutPromptContinuations(lines.slice(i + 1));
    lines.splice(i + 1, after.length, ...after);
    // The reset phrase can wrap onto the following lines in a capture — but
    // only when the banner line doesn't carry it yet. A one-line banner with
    // its reset text ends here: the next line is newer output, not a
    // continuation, and is judged on its own below.
    let blockEnd = i;
    if (!RESET_COMPLETE_RE.test(line)) {
      for (let j = i + 1; j <= Math.min(i + 3, lines.length - 1); j++) {
        const candidate = lines[j]!;
        if (/^\s*$/.test(candidate) || INPUT_LINE_RE.test(candidate) || /^\s*❯(?:\s|$)/.test(candidate)
            || FENCE_RE.test(candidate) || BANNER_LINE_RE.test(candidate)
            || CODEX_TURN_STATUS_PATTERN.test(candidate.trimStart())) break;
        const previousJoined = lines.slice(i, j).map((l) => l.trim()).join(" ");
        if (RESET_RE.test(previousJoined)) {
          if (!isResetContinuationLine(candidate)) break;
        } else if (!isPreResetBannerContinuation(previousJoined, candidate)) {
          break;
        }
        const joined = lines.slice(i, j + 1).map((l) => l.trim()).join(" ");
        const joinedReset = RESET_RE.exec(joined);
        const completeReset = joinedReset !== null && isCompleteResetPhrase(joinedReset[1]!);
        if (RESET_COMPLETE_RE.test(joined)) {
          if (completeReset) blockEnd = j;
          break;
        }
        if (completeReset) {
          blockEnd = j;
        }
      }
    }
    const window = lines.slice(i, blockEnd + 1).map((l) => l.trim()).join(" ");
    const reset = RESET_RE.exec(window);
    if (!isMostRecent(lines, blockEnd)) continue;
    return {
      resetText: reset ? reset[1]!.trim() : null,
      evidence: line.trim().slice(0, 200),
    };
  }
  return null;
}

function withoutPromptContinuations(lines: string[]): string[] {
  // Codex renders draft continuations in a two-column gutter. Preserve the
  // outer prompt as their boundary; nested markers, banners and fences are
  // user text. Conservatively keep any deeper indentation inside that block.
  let promptIndent: number | null = null;
  let fenced = false;
  return lines.map((line) => {
    const indent = line.search(/\S/);
    if (indent < 0) return line;
    if (promptIndent !== null && indent > promptIndent) return "";
    if (FENCE_RE.test(line)) fenced = !fenced;
    promptIndent = !fenced && INPUT_LINE_RE.test(line) ? indent : null;
    return line;
  });
}

function isFenced(lines: string[], index: number): boolean {
  let fenced = false;
  for (let i = 0; i < index; i++) {
    if (FENCE_RE.test(lines[i]!)) fenced = !fenced;
  }
  return fenced;
}

function isMostRecent(lines: string[], index: number): boolean {
  // Before the last possible composer, only blanks may follow the banner.
  // A live turn-status row after that prompt proves it was submitted history,
  // not an input boundary. Keep indented draft continuations as user text.
  const after = lines.slice(index + 1);
  let inputAt = after.length - 1;
  while (inputAt >= 0 && !INPUT_LINE_RE.test(after[inputAt]!)) inputAt--;
  if (inputAt >= 0) {
    const indent = after[inputAt]!.search(/\S/);
    if (after.slice(inputAt + 1).some((line, offset) => {
      const text = line.trimStart();
      return line.length - text.length <= indent && CODEX_TURN_STATUS_PATTERN.test(text) &&
        !isFenced(after, inputAt + 1 + offset);
    })) return false;
  }
  const tail = inputAt < 0 ? after : after.slice(0, codexBoxTop(after, inputAt));
  return tail.every((line) => /^\s*$/.test(line));
}

/**
 * Record a banner observation as a typed `at_limit` hook row. See
 * `clearRecordedBanner` for how the same-banner memory is reset.
 */
/**
 * The reset text of the banner last recorded per session. A newer hook row
 * clears the signal by superseding it; if the same banner is still visible
 * afterwards, it is the same limit episode, not a new one — record again
 * only when a new banner (different reset text) appears. Bounded so idle
 * daemons cannot grow it without limit.
 */
const lastRecordedBySession = new Map<string, string | null>();
const LAST_RECORDED_CAP = 1000;

/**
 * Forget a session's recorded banner. The poller calls this when a Codex
 * seat shows no current banner: the episode is over, so a banner that
 * appears later is new even if its reset text matches the old one.
 */
export function clearRecordedBanner(sessionName: string): void {
  lastRecordedBySession.delete(sessionName);
}

type BannerStore = Pick<AgentActivityStore, "getLatestForNode" | "recordHookEvent">
  & Partial<Pick<AgentActivityStore, "heldUsageLimitForSession">>;

/** The stored limit this occupant still holds by its records (the reader a restart uses), reaching past a neutral
 *  notification to it; null when none is held or none can be shown to be this occupant's. Without that reader (a store
 *  that doesn't have it), only the newest record says. */
function storedHeldLimit(store: BannerStore, sessionName: string, latest: ReturnType<BannerStore["getLatestForNode"]>) {
  if (!store.heldUsageLimitForSession) return latest?.rawEvent === "at_limit" ? latest : null;
  try { return store.heldUsageLimitForSession(sessionName, "codex"); } catch { return null; }
}

export function recordCodexLimitBanner(deps: {
  store: BannerStore;
  resolveGeneration: (sessionName: string) => string | null;
  sessionName: string;
  banner: CodexLimitBanner | null;
  now?: () => Date;
}): boolean {
  const nowFn = deps.now ?? (() => new Date());
  const nowMs = nowFn().getTime();
  const latest = deps.store.getLatestForNode({ sessionName: deps.sessionName });
  if (!deps.banner) {
    clearRecordedBanner(deps.sessionName);
    const generation = deps.resolveGeneration(deps.sessionName);
    // Only a newer, same-occupant capture can end the stored episode. A
    // neutral notification supersedes the limit without inventing idle/work, and
    // doesn't end it: the limit behind it is the one a restart would read back.
    // The ordinary structural and motion evidence still decides the state.
    const limit = latest?.rawEvent === "at_limit" ? latest : storedHeldLimit(deps.store, deps.sessionName, latest);
    if (limit?.rawEvent !== "at_limit" || limit.generation !== generation ||
        !(nowMs > Date.parse(limit.eventAt ?? ""))) return false;
    return deps.store.recordHookEvent({
      runtime: "codex", sessionName: deps.sessionName,
      hookEvent: "Notification", subtype: "usage_limit_cleared",
      occurredAt: new Date(nowMs).toISOString(), generation,
    }).ok;
  }
  if (latest?.rawEvent === "at_limit") {
    // Still the reported episode: refresh only once the report ages out, so
    // a night at the limit is a handful of rows, not thousands.
    const eventMs = latest.eventAt ? Date.parse(latest.eventAt) : Number.NaN;
    if (Number.isFinite(eventMs) && nowMs - eventMs < AGENT_ACTIVITY_FRESHNESS_MS) return false;
  } else if (latest) {
    // The same banner while the recorded episode is still held (a newer row that ended nothing, such as a neutral
    // notification) is that same limit. Once a newer turn or a clear ended it, a banner is a new episode, even with the
    // same reset text.
    if (lastRecordedBySession.get(deps.sessionName) === deps.banner.resetText
        && (!deps.store.heldUsageLimitForSession || storedHeldLimit(deps.store, deps.sessionName, latest) !== null)) return false;
  }
  deps.store.recordHookEvent({
    runtime: "codex",
    sessionName: deps.sessionName,
    hookEvent: "at_limit",
    subtype: deps.banner.resetText,
    generation: deps.resolveGeneration(deps.sessionName),
  });
  lastRecordedBySession.set(deps.sessionName, deps.banner.resetText);
  if (lastRecordedBySession.size > LAST_RECORDED_CAP) {
    const oldest = lastRecordedBySession.keys().next();
    if (!oldest.done) lastRecordedBySession.delete(oldest.value);
  }
  return true;
}

/**
 * One sweep's banner reading: recorded as above, and held by the activity oracle too, so the seat reads unknown with its
 * usage limit while the banner shows rather than idle, and a newer capture without it ends the limit. The banner is read
 * from the pane, so the sampling rung holds it. It states no reset OpenRig can read, so resetsAt is null.
 */
export function observeCodexLimitBanner(deps: {
  store: BannerStore;
  resolveGeneration: (sessionName: string) => string | null;
  oracle: Pick<SeatActivityService, "holdUsageLimit" | "releaseUsageLimit">;
  sessionName: string;
  banner: CodexLimitBanner | null;
  observedAt: Date;
}): void {
  recordCodexLimitBanner({ store: deps.store, resolveGeneration: deps.resolveGeneration, sessionName: deps.sessionName,
    banner: deps.banner, now: () => deps.observedAt });
  const at = deps.observedAt.toISOString();
  if (deps.banner) deps.oracle.holdUsageLimit(deps.sessionName, { rung: "window-sampling", observedAt: at, resetsAt: null });
  else deps.oracle.releaseUsageLimit(deps.sessionName, at);
}
