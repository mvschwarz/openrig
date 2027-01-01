// transcript-redaction.ts — the one credential-redaction rule for transcript text.
//
// GET /api/transcripts/:session/full applies it before serialization, and the CLI's restore packets
// apply it through the `@openrig/daemon/transcript-redaction` surface, so the two can't drift apart.
//
// It masks explicit credential shapes only. Full commits, 64-hex hashes, paths and ids are identifiers
// a restored seat or a reading agent needs, so no pattern here matches a bare run of hex or a path.
// An earlier rule masked any 40-character base64-shaped run, which erased exactly those.

/** Explicit credential shapes, each a known token or key format rather than a length rule. A pattern's first
 *  capture group, when it has one, is the visible context kept in front of `[REDACTED]`. Every pattern runs in
 *  linear time on transcript-sized text: classes that meet at a repeat don't overlap, the one lazy repeat (a JWT's
 *  label) is tried once per run of token characters, a JWT's run-start lookbehind checks a single character, and each
 *  further field it takes is decided by looking back at most two fields and ahead at most one. */
export const TRANSCRIPT_SECRET_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}\b/g, // OpenAI and Anthropic API keys
  /\b[sr]k_(?:live|test)_[A-Za-z0-9]{10,}\b/g, // Stripe secret and restricted keys (underscore form)
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/g, // GitHub tokens
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, // GitHub fine-grained tokens
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi, // bearer tokens (the scheme is case-insensitive, so "bearer" matches too)
  /\bglpat-[A-Za-z0-9_-]{20,}/g, // GitLab personal access tokens
  /\bnpm_[A-Za-z0-9]{36}\b/g, // npm tokens
  /\bxoxe\.xox[bp]-[A-Za-z0-9-]{10,}/g, // Slack rotation tokens
  /\bxox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack bot, user and refresh tokens
  /\bxapp-[A-Za-z0-9-]{10,}/g, // Slack app-level tokens
  /\bhttps:\/\/hooks\.slack\.com\/services\/[A-Za-z0-9/_-]+/g, // Slack incoming webhook URLs
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, // AWS access key ids
  /(\b(?:aws_secret_access_key|SecretAccessKey)["']?\s*[=:]\s*["']?)[A-Za-z0-9/+=]{40}/gi, // AWS secret keys, where named (config, env, CLI JSON)
  /(\b(?:aws_session_token|SessionToken)["']?\s*[=:]\s*["']?)[A-Za-z0-9/+=]{16,}/gi, // AWS session tokens, where named
  /(\b(?:AccountKey|SharedAccessKey)\s*=\s*)[A-Za-z0-9+/=]{20,}/gi, // Azure connection-string keys
  /(\bAuthorization["']?\s*[=:]\s*["']?Basic\s+)[A-Za-z0-9+/=]{8,}/gi, // HTTP Basic credentials
  /\bAIza[0-9A-Za-z_-]{35}/g, // Google API keys
  // JSON Web Tokens, also right after a "-" or "_" (a label or a leading minus), which stays in front of `[REDACTED]`.
  // A header ends where its run of token characters ends, so every start inside one run has the same end. The match
  // starts only at a run's start and checks that end once; starting after each "-" would rescan the run from each one,
  // which is quadratic on a long run with no dot. Then the match takes every dot-joined field that belongs to any three
  // fields shaped like a JWT (a header start, a field starting "eyJ", a field of 8 or more) together with the field
  // before it: JWTs joined by "-" or "_", and a signature that only ends like a header, can't hide a field, whichever
  // way the bytes are read. A dot inside such a span is masked with it; between two that share no such fields it stays.
  /(?<![A-Za-z0-9_-])(?=[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})((?:[A-Za-z0-9]*[-_])*?)eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:(?<=(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,})\.[A-Za-z0-9_-]{8,}|(?<=(?<![A-Za-z0-9])eyJ[A-Za-z0-9_-]{8,})\.eyJ[A-Za-z0-9_-]{8,}(?=\.[A-Za-z0-9_-]{8,}))*/g,
  // Private keys: the BEGIN line, the body and the END line when it's there (a body cut off before its END line still
  // goes). The body is runs of base64, or an encrypted key's Proc-Type and DEK-Info lines, each after whitespace or an
  // escaped line break, so a key inside a JSON string goes too. No run can match the characters that end it, which
  // keeps the scan linear, and a base64 run can't match "-", so a match stops at the END line or another key.
  // A compact traditional key keeps its two named encryption headers; its IV scan is bounded.
  /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:Proc-Type:[ \t]*4,ENCRYPTED|DEK-Info:[ \t]*[A-Za-z0-9-]+,[A-Fa-f0-9]{1,32}|[A-Za-z0-9+/=]|\\\/)*(?:(?:\s|\\[rn])+(?:(?:Proc-Type|DEK-Info):[ \t]*[^\s\\]+|(?:[A-Za-z0-9+/=]|\\\/)+))*(?:(?:\s|\\[rn])*-----END [A-Z ]{0,40}PRIVATE KEY-----)?/g,
  /(\b[a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/?#:]*:[^\s/?#]+(?=@[^\s/?#@]*(?:[/?#]|\s|$))/gi, // a password in a URL of any scheme (http, postgres, mongodb+srv, redis, ...), with or without a user; the user and the password may each hold an unencoded "@": the user runs to the ":" and the password to the LAST "@" inside the authority (which ends at the first /, ?, # or whitespace), so the whole credential is masked; scheme length is bounded so a long dotted run stays linear
];

/**
 * Replace each credential match with the literal `[REDACTED]`, keeping everything around it, and the pattern's
 * first capture group when it has one. Pure function; no side effects.
 */
export function redactTranscriptContent(text: string): string {
  let out = text;
  for (const pattern of TRANSCRIPT_SECRET_PATTERNS) {
    out = out.replace(pattern, (_match, kept: unknown) => `${typeof kept === "string" ? kept : ""}[REDACTED]`);
  }
  return redactTruncatedPrivateKeys(out);
}

const PRIVATE_KEY_END = /-----END [A-Z ]{0,40}PRIVATE KEY-----/g;
// One whole line of a key's body: base64 (a JSON-escaped "/" included), or an encrypted key's Proc-Type or DEK-Info header.
// Each is tested on one line's text, anchored at both ends, so a test is linear in that line.
const PRIVATE_KEY_BODY_LINE = /^[ \t]*(?:[A-Za-z0-9+/=]|\\\/)+[ \t]*$/;
const PRIVATE_KEY_HEADER_LINE = /^[ \t]*(?:Proc-Type|DEK-Info):[ \t]*[^\s\\]+[ \t]*$/;

/** The length of the line break that ends just before `i`: an actual one (\n, \r\n, \r), or an escaped one (the two
 *  characters "\\n" or "\\r", or "\\r\\n"), as a key inside a JSON string carries them. 0 when there's none. */
function lineBreakBefore(t: string, i: number): number {
  const c = t[i - 1];
  if (c === "\n") return t[i - 2] === "\r" ? 2 : 1;
  if (c === "\r") return 1;
  if ((c === "n" || c === "r") && t[i - 2] === "\\") return c === "n" && t[i - 3] === "r" && t[i - 4] === "\\" ? 4 : 2;
  return 0;
}

/** Where the line holding `i` starts, at or after `floor`: just after the nearest line break before it. */
function lineStart(t: string, i: number, floor: number): number {
  let k = i;
  while (k > floor && lineBreakBefore(t, k) === 0) k--;
  return k;
}

const isBodyChar = (c: string | undefined) => c !== undefined && /[A-Za-z0-9+/=]/.test(c);
const isBlank = (c: string | undefined) => c === " " || c === "\t";
// A base64 run that shares its line with other text counts as key body only at this length: a key's lines are 64
// characters, and a word or a short label isn't one.
const PARTIAL_BODY_MIN = 16;

/** Where the run of base64 (a JSON-escaped "/" included) that ends at `i` starts, at or after `floor`. It stops at a line
 *  break, so the "n" of an escaped one is never read as base64. */
function bodyRunStart(t: string, i: number, floor: number): number {
  let k = i;
  while (k > floor && lineBreakBefore(t, k) === 0) {
    const escapedSlash = t[k - 1] === "/" && t[k - 2] === "\\";
    if (!escapedSlash && !isBodyChar(t[k - 1])) break;
    k -= escapedSlash ? 2 : 1;
  }
  return k;
}

/** Back over blanks from `i`, staying on its line. */
function blanksStart(t: string, i: number, floor: number): number {
  let k = i;
  while (k > floor && isBlank(t[k - 1]) && lineBreakBefore(t, k) === 0) k--;
  return k;
}

/**
 * Where a key's body starts when its END marker is at `end` and its BEGIN line isn't in the text, at or after `floor` (the
 * previous marker's end); `end` itself when no body is directly above it. The body is:
 *  - a base64 run right before the marker on its own line;
 *  - then, when nothing else is before the marker on that line, the whole key-body lines just above it, across actual or
 *    escaped line breaks (the last one, just above the marker, of any length; the ones above it PARTIAL_BODY_MIN or more);
 *  - and the base64 run that ends the first line above them that isn't all body (the key's first visible chunk after a
 *    JSON field's opening quote, say).
 * A run sharing its line with other text counts only at PARTIAL_BODY_MIN characters. One backward walk: each character is
 * read a bounded number of times, so the scan is linear in the text.
 */
function truncatedKeyStart(t: string, end: number, floor: number): number {
  const k = blanksStart(t, end, floor);
  const run = bodyRunStart(t, k, floor);
  const lineHead = blanksStart(t, run, floor);
  const alone = lineHead === floor || lineBreakBefore(t, lineHead) > 0;
  if (!alone) return k - run >= PARTIAL_BODY_MIN ? run : end;
  let start = run < k ? run : end;
  // A key's last body line, the one just above its marker, can be short; the lines above it are full ones.
  let lastLine = run === k;
  for (let at = lineHead; ;) {
    const brk = lineBreakBefore(t, at);
    if (brk === 0 || at - brk < floor) return start;
    const lineEnd = at - brk;
    const from = lineStart(t, lineEnd, floor);
    const line = t.slice(from, lineEnd);
    const wholeBody = PRIVATE_KEY_BODY_LINE.test(line) && (lastLine || line.trim().length >= PARTIAL_BODY_MIN);
    if (wholeBody || PRIVATE_KEY_HEADER_LINE.test(line)) { start = from; at = from; lastLine = false; continue; }
    // An encrypted traditional key has one blank line between its Proc-Type/DEK-Info headers and its body (RFC 1421). The walk
    // crosses it only into a header line above; a blank line above anything else ends the key, since base64 text never
    // holds one (RFC 7468).
    if (line.trim() === "" && start < end) {
      const upper = lineBreakBefore(t, from);
      if (upper > 0 && from - upper >= floor) {
        const headerEnd = from - upper;
        const headerFrom = lineStart(t, headerEnd, floor);
        if (PRIVATE_KEY_HEADER_LINE.test(t.slice(headerFrom, headerEnd))) { start = headerFrom; at = headerFrom; lastLine = false; continue; }
      }
    }
    const tail = blanksStart(t, lineEnd, from);
    const chunk = bodyRunStart(t, tail, from);
    return tail - chunk >= PARTIAL_BODY_MIN ? chunk : start;
  }
}

/**
 * A private key whose BEGIN line isn't in the text (a pane tail that starts below it, say): its END line and the key body just
 * above it are masked as one, whether its lines break with actual or escaped line breaks. The rule above needs the BEGIN line;
 * this pass recognizes the key from its closing marker. A body fragment with neither marker isn't recognized (a hash, a
 * commit or an id on its own stays as written), and a marker with no body directly above it stays as written.
 */
function redactTruncatedPrivateKeys(text: string): string {
  if (!text.includes("PRIVATE KEY-----")) return text;
  let out = "";
  let last = 0;
  for (const m of text.matchAll(PRIVATE_KEY_END)) {
    const end = m.index!;
    const start = truncatedKeyStart(text, end, last);
    out += start < end ? `${text.slice(last, start)}[REDACTED]` : text.slice(last, end + m[0].length);
    last = end + m[0].length;
  }
  return out + text.slice(last);
}

/** Whether any credential shape occurs in the text: the same ones redactTranscriptContent masks, a private key whose BEGIN
 *  line isn't in the text included. Builds fresh non-global probes, since the global patterns carry `lastIndex` between calls. */
export function hasTranscriptSecret(text: string): boolean {
  return TRANSCRIPT_SECRET_PATTERNS.some((pattern) => new RegExp(pattern.source, pattern.flags.replace("g", "")).test(text))
    || redactTruncatedPrivateKeys(text) !== text;
}
