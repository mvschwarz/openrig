// A secret's value never shows. The one source for the secret shapes and redact(): Studio's library session view
// (server/places/library.mjs) and the session intake script carry this same file byte for byte. Standalone on
// purpose: no imports, pure functions, so a copy runs anywhere Node does.
//
// Every pattern is linear in its input: each quantifier is bounded, and nothing nests, so a message of megabytes can't stall the reader.
// A caller still clips a message to its limit plus a margin before calling redact(), then clips it to its limit, so a secret that straddles
// the limit is redacted before it's cut.

/** Secret shapes: [pattern, how it's replaced]. A replacement that keeps a name (a key, an Authorization header, a URL's user) keeps only
 *  the name; the value is always "[redacted]". */
export const SECRETS = Object.freeze([
  // A private key block, to its end line (or to the end of the text when the end line is missing).
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----(?:[\s\S]{0,20000}?-----END [A-Z ]{0,40}PRIVATE KEY-----|[\s\S]*$)/g, "[redacted]"],
  // Provider tokens by their own prefixes.
  [/\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,500}/g, "[redacted]"],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{8,500}/g, "[redacted]"],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,500}/g, "[redacted]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,500}/g, "[redacted]"],
  [/\bglpat-[A-Za-z0-9_-]{20,500}/g, "[redacted]"],
  [/\bnpm_[A-Za-z0-9]{30,500}/g, "[redacted]"],
  [/\bhf_[A-Za-z0-9]{30,500}/g, "[redacted]"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,500}/g, "[redacted]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[redacted]"],
  [/\bAIza[0-9A-Za-z_-]{30,500}/g, "[redacted]"],
  [/\beyJ[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,2000}\.[A-Za-z0-9_-]{10,2000}/g, "[redacted]"],
  // A network join code (ec3.enc<26 base32>.<43 base64url>), as a "Connect a computer" setup line carries it, and an installation code
  // (ec1.<base64url body>.<43-character signature>).
  [/\bec3\.enc[a-z2-7]{26}\.[A-Za-z0-9_-]{43}/g, "[redacted]"],
  [/\bec1\.[A-Za-z0-9_-]{16,4000}\.[A-Za-z0-9_-]{43}/g, "[redacted]"],
  // Any other value said as a network, join, enrollment or invite code ("network code: …", "the invite code is …"), when it carries a
  // digit, so "the network code is on the page" stays words. The whole value is read once and checked for a digit, then replaced whole:
  // a long one leaves no tail and a late digit still counts (CodeRabbit on #5777). One run of one class: linear.
  [/\b((?:network|join|enrol(?:l)?ment|invite)[ \t]{1,4}code(?:[ \t]{0,4}[:=]|[ \t]{1,4}(?:is|was))[ \t]{0,4})([^\s"',;]{4,})/gi,
    (/** @type {string} */ m, /** @type {string} */ label, /** @type {string} */ value) => (/\d/.test(value) ? `${label}[redacted]` : m)],
  // An Authorization header's credentials, whatever their scheme (Basic, Bearer, Token, Digest).
  [/\b(Authorization)(["']?[ \t]{0,4}[:=][ \t]{0,4}["']?[ \t]{0,4})(?:(?:Basic|Bearer|Token|Digest)[ \t]{1,4})?[^\s"',;]{4,2000}/gi, "$1$2[redacted]"],
  // A Bearer token anywhere else, short ones too (it carries a digit, so "Bearer instrument" stays words).
  [/\bBearer[ \t]{1,4}(?=[A-Za-z._~+/=-]{0,500}\d)[A-Za-z0-9._~+/=-]{6,2000}/g, "Bearer [redacted]"],
  // A password inside a URL (the part between the user's ':' and the '@' after the scheme).
  [/\b([a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{1,200}:)[^\s@/]{1,500}@/gi, "$1[redacted]@"],
  // A named secret: KEY=value, KEY: value, "key": "value", 'key': 'value', export KEY="a value with spaces". The name ends in, or holds,
  // one of the secret words; a quoted value runs to its closing quote, an unquoted one to the next space, quote, comma or brace.
  // PASS alone counts only as a whole name or after an underscore (DB_PASS, PASS), so "compass: north" stays words.
  [/\b((?:[A-Za-z0-9_]{0,40}?(?:SECRET|TOKEN|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY)[A-Za-z0-9_]{0,40}?)|(?:[A-Za-z0-9]{0,40}_)?PASS)(["']?[ \t]{0,4}[:=][ \t]{0,4})(?:"[^"\n]{1,2000}"?|'[^'\n]{1,2000}'?|[^\s"',;}]{6,2000})/gi,
    "$1$2[redacted]"],
  // A secret said in plain words: "my api secret is plum-tower7", "the password was hunter2", "our PIN: 4821". The value is the one word
  // after "is", "was", ":" or "="; it's taken only when it looks like a secret (a digit or one of - _ . / in it, or 12 characters or more),
  // so "the secret is out" and "the token is valid" stay words. This catches the common ways people say one, not every way.
  [/\b((?:my|our|your|their|his|her|the|a|an|this|that|its)[ \t]{1,4}(?:[A-Za-z]{1,20}[ \t]{1,4}){0,2}(?:secret|password|passwd|passcode|passphrase|pin|token|api[ \t-]?key|access[ \t-]?key|secret[ \t-]?key|private[ \t-]?key|credentials?)[ \t]{0,4}(?:is|was|=|:)[ \t]{1,4}["'`]?)(?=[^\s"'`,;]{0,200}[\d_./-]|[^\s"'`,;]{12})[^\s"'`,;]{4,200}/gi,
    "$1[redacted]"],
]);

/** The text with every secret's value replaced by "[redacted]". @param {unknown} text @returns {string} */
export function redact(text) {
  let t = String(text ?? "");
  for (const [re, to] of SECRETS) t = t.replace(re, to);
  return t;
}
