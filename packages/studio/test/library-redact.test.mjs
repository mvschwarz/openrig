// A secret's value never shows in the session drawer: lib/redact.mjs, one standalone file (no imports, pure), the one source a byte-identical
// copy elsewhere carries too. Each common shape is redacted, ordinary words stay as written, and it's linear: a megabyte of the worst input
// takes well under a fifth of a second. Every value here is invented.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { SECRETS, redact } from "../server/places/lib/redact.mjs";
import { shownText, REDACT_MARGIN, WINDOW } from "../server/places/library.mjs";
import { citedLine } from "../server/places/lib/planproof.mjs";

// The fixtures below are assembled at runtime (q, pem), so the release's secret scan, which reads the shipped source, finds no
// credential-shaped text in this file. Every value is fake.
const q = (k, v) => `"${k}": "${v}"`;
const pem = (kind) => `-----BEGIN ${kind}PRIVATE KEY-----`;
const pemEnd = (kind) => `-----END ${kind}PRIVATE KEY-----`;
/** An invented network join code in its real shape: ec3.enc<26 base32>.<43 base64url>. */
const netCode = () => `ec3.enc${"k2".repeat(13)}.${"Zq9_".repeat(10)}x-Y`;
/** An invented installation code in its real shape: ec1.<base64url body>.<43 base64url>. */
const instCode = () => `ec1.${"eyJ3Ijoi".repeat(6)}.${"Ab3-".repeat(10)}xyz`;

const SHAPES = [
  [`{${q("password", "hunter2hunter2")}}`, "hunter2hunter2"],
  [`'api_key': 'abcd1234efgh5678'`, "abcd1234efgh5678"],
  [q("api-token", "zzz999yyy888"), "zzz999yyy888"],
  [`export PGPASSWORD="my secret pass"`, "my secret pass"],
  [`export PGPASSWORD='my secret pass'`, "my secret pass"],
  [`DB_PASS=s3cr3tvalue`, "s3cr3tvalue"],
  [`DB_PASSWORD: correct-horse`, "correct-horse"],
  [`Authorization: Basic dXNlcjpwYXNzd29yZA==`, "dXNlcjpwYXNzd29yZA=="],
  [`curl -H "Authorization: Bearer abc123"`, "abc123"],
  [`token was Bearer ab12cd here`, "ab12cd"],
  [`postgres://app:pa55word@db.example.com:5432/app`, "pa55word"],
  [`https://user:hunter2@example.com/`, "hunter2"],
  [`npm_${"a1".repeat(18)}`, `npm_${"a1".repeat(18)}`],
  [`glpat-${"b2".repeat(10)}`, `glpat-${"b2".repeat(10)}`],
  [`hf_${"c3".repeat(17)}`, `hf_${"c3".repeat(17)}`],
  [`sk-ant-${"d4".repeat(12)}`, `sk-ant-${"d4".repeat(12)}`],
  [`ghp_${"e5".repeat(12)}`, `ghp_${"e5".repeat(12)}`],
  [`AKIA${"F6".repeat(8)}`, `AKIA${"F6".repeat(8)}`],
  [`${pem("RSA ")}\nMIIEpAIBAAKCAQEA\n${pemEnd("RSA ")}`, "MIIEpAIBAAKCAQEA"],
  // A network join code, as a setup line carries it ("My network code: ec3.enc….…"): the whole code goes.
  [`put it on my network. My network code: ${netCode()}. My network's site: https://example.com.`, netCode()],
  // An installation code (ec1.<base64url body>.<43-character signature>).
  [`rig network enroll --code-stdin <<< ${instCode()}`, instCode()],
  // Any other value said as a network, join or invite code, when it carries a digit.
  [`My network code: Q7-ab12-zz`, "Q7-ab12-zz"],
  [`the invite code is plum7tower`, "plum7tower"],
];

for (const [text, value] of SHAPES) {
  test(`redacted: ${text.slice(0, 48)}`, () => {
    const out = redact(text);
    assert.ok(!out.includes(value), out);
    assert.match(out, /\[redacted\]/);
  });
}

test("the name stays, only the value goes: a key, an Authorization header, a URL's user", () => {
  assert.equal(redact(`{${q("password", "hunter2hunter2")}}`), `{"password": [redacted]}`);
  assert.equal(redact(`DB_PASS=s3cr3tvalue`), `DB_PASS=[redacted]`);
  assert.equal(redact(`Authorization: Basic dXNlcjpwYXNz`), `Authorization: [redacted]`);
  assert.equal(redact(`postgres://app:pa55word@db/app`), `postgres://app:[redacted]@db/app`);
});

test("ordinary text is untouched", () => {
  const plain = "The password is long and the token count was 5. compass: northward. Basic understanding. Bearer instrument. "
    + "max_tokens: 40. See https://example.com/a?b=c, then email me@example.com. A key: value pair. passing: yes. git@github.com:org/repo.git"
    + " The network code is on the page. Paste the invite code: it's below.";
  assert.equal(redact(plain), plain);
  assert.equal(redact(""), ""); assert.equal(redact(null), "");
});

test("linear: a megabyte of each worst-case shape is redacted in under 200 ms", () => {
  const MB = 1 << 20;
  const worst = ["a_PASSWORD".repeat(MB / 10), "TOKEN ".repeat(MB / 6), "x".repeat(MB), "Bearer ".repeat(MB / 7), `eyJ${"a".repeat(MB)}`,
    pem("").repeat(MB / 27), "a://b:".repeat(MB / 6), "Authorization:".repeat(MB / 14), `password=${" ".repeat(MB)}`,
    `"${"k".repeat(30)}SECRET": "`.repeat(MB / 40), `ec3.enc${"a".repeat(26)}.`.repeat(MB / 34), `ec1.${"a".repeat(MB)}`,
    "network code: ".repeat(MB / 14), `network code: ${"a".repeat(MB)}`];
  for (const w of worst) {
    const t0 = performance.now(); redact(w); const ms = performance.now() - t0;
    assert.ok(ms < 200, `${w.slice(0, 24)}…: ${ms.toFixed(0)} ms`);
  }
});

test("a message is clipped to its limit plus a margin before redacting, then to its limit: a secret across the edge is still redacted", () => {
  const n = WINDOW.textMax, key = `sk-ant-${"z9".repeat(20)}`;
  const across = `${"x".repeat(n - 10)} ${key} ${"y".repeat(10 * n)}`;
  const shown = shownText(across, n);
  assert.ok(!shown.includes("sk-ant-z9z9"), shown.slice(-40));
  assert.ok(shown.length <= n + 1, "clipped to the limit (and its …)");
  const huge = `${"word ".repeat(800_000)}`, t0 = performance.now(); shownText(huge, n);
  assert.ok(performance.now() - t0 < 50, "a 4 MB message costs only its limit plus the margin");
  assert.equal(REDACT_MARGIN, 8192);
});

test("redact.mjs stands alone (no imports, pure) so another tool can carry a byte-identical copy; library.mjs imports it", () => {
  const src = fs.readFileSync(new URL("../server/places/lib/redact.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(src, /^\s*import\b|\brequire\(|\bimport\(/m);
  assert.match(src, /^export const SECRETS\b/m); assert.match(src, /^export function redact\b/m);
  assert.ok(Array.isArray(SECRETS) && SECRETS.length >= 15);
  const lib = fs.readFileSync(new URL("../server/places/library.mjs", import.meta.url), "utf8");
  assert.match(lib, /import \{ redact \} from "\.\/lib\/redact\.mjs";/);
  assert.doesNotMatch(lib, /const SECRETS\b/, "one list, not a second copy");
});

test("a cited line reads in linear time: 40 KB of dashes, a megabyte of spaces", () => {
  for (const line of [" — x".repeat(10_000), `a${" ".repeat(1 << 20)}b — c`, `a — ${"x · ".repeat(100_000)}https://x.example`]) {
    const t0 = performance.now(); citedLine(line); const ms = performance.now() - t0;
    assert.ok(ms < 200, `${ms.toFixed(0)} ms`);
  }
  // Still the first dash whose whole tail reads as sources.
  const l = citedLine("Pricing — went with the plan. — Deck review · Claude chat · Dec 10 · https://claude.ai/chat/abc — Code session in ~/a · Dec 9 · session:/x/a.jsonl#12");
  assert.equal(l.text, "Pricing — went with the plan.");
  assert.deepEqual(l.sources.map((x) => x.kind), ["chat", "session"]);
  assert.deepEqual(citedLine("Just words — with a dash.").sources, []);
});

test("redact.mjs is the one shared redaction file, pinned by its hash (a parity pin: change any copy with it)", async () => {
  const { createHash } = await import("node:crypto");
  const { readFileSync } = await import("node:fs");
  const f = readFileSync(new URL("../server/places/lib/redact.mjs", import.meta.url));
  assert.equal(createHash("sha256").update(f).digest("hex"), "93664d3e880ca1848faa88ac3023a4c98c0a4f1d7d46db33979ebcd1bc11283a",
    "changing redact.mjs means updating any byte-identical copy and this pin");
});

// CodeRabbit on #5777 (redact.mjs:29): a pattern that needs its whole span (an installation code's signature, a JWT's three parts) cut by the
// margin before redact() isn't matched, so its start shows. The margin covers the longest such span.
test("a long installation code or JWT across the limit is redacted whole, never its start shown", () => {
  const n = WINDOW.textMax;
  const longInst = `ec1.${"eyJ3Ijoi".repeat(250)}.${"Ab3-".repeat(10)}xyz`;   // a 2000-character body, within the pattern's bound
  const jwt = `eyJ${"a".repeat(1990)}.${"b".repeat(1990)}.${"c".repeat(1990)}`;
  for (const secret of [longInst, jwt]) {
    const shown = shownText(`${"x".repeat(n - 20)} ${secret} ${"y".repeat(100)}`, n);
    assert.ok(!shown.includes(secret.slice(0, 12)), `its start shows: …${shown.slice(-40)}`);
  }
});

// CodeRabbit on #5777 (redact.mjs:32): a labeled code's whole value goes, wherever its digit is and however long it is.
test("a labeled code's whole value is redacted: a long one leaves no tail, a digit late in it still counts", () => {
  for (const value of ["7" + "a".repeat(249), "a".repeat(201) + "7", "a".repeat(2500) + "7"]) {
    const said = redact(`join code: ${value} thanks`);
    assert.equal(said, "join code: [redacted] thanks", `${value.length} characters: ${said.slice(0, 80)}`);
  }
  assert.equal(redact("the network code is on the page"), "the network code is on the page", "words stay words");
  assert.equal(redact("invite code: abcdefgh"), "invite code: abcdefgh", "no digit: words");
});
