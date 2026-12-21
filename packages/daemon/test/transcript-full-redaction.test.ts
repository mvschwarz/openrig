import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { TranscriptStore } from "../src/domain/transcript-store.js";
import { TRANSCRIPT_SECRET_PATTERNS, hasTranscriptSecret, redactTranscriptContent } from "../src/domain/transcript-redaction.js";
import * as surface from "../src/transcript-redaction-surface.js";

// The full-transcript route keeps the identifiers an agent needs (full commits, 64-hex hashes, long paths, ids)
// while masking explicit credential shapes. These cells run the production createApp, not a hand-built router.

const commit = "a".repeat(40);
const hash = "b".repeat(64);
const longPath = "/Users/example/code/rigs/lab/seats/security";
const hyphenatedPath = "/Users/example/code/rigs/lab/seats/security-reviewer/notes";
const row = "qitem-root-three-retraces-20261123T0823";
const shortSha = "e3b3d90c5";
// Synthetic credentials, assembled at run time so no source line holds a token-shaped literal. NOT real.
const apiKey = "sk-" + "Fake".repeat(5);
const bearer = "Bearer " + "Fake".repeat(8);
const privateKey = "-----BEGIN " + "PRIVATE KEY-----\n" + "MIIEv".repeat(13) + "\n-----END " + "PRIVATE KEY-----";
const encryptedKey = "-----BEGIN RSA " + "PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-256-CBC," + "0A1B".repeat(8)
  + "\n\n" + "QUJDRA".repeat(13) + "\n-----END RSA " + "PRIVATE KEY-----";
const awsCliSecret = "wJalr" + "Z".repeat(35);
const urlPassword = "s3cr3t".repeat(8);
const jwt = "eyJ" + "hbGciOiJIUzI1NiJ9" + ".eyJ" + "zdWIiOiIxMjM0In0" + "." + "s".repeat(20);

describe("transcript redaction keeps identifiers", () => {
  it("leaves commits, hashes, paths and ids unchanged", () => {
    for (const identifier of [commit, hash, longPath, hyphenatedPath, row, shortSha]) {
      expect(redactTranscriptContent(identifier), identifier).toBe(identifier);
      expect(hasTranscriptSecret(identifier), identifier).toBe(false);
    }
  });

  it("runs in linear time on repeated key headers and long runs of spaces", () => {
    // A lazy scan from each BEGIN line to an END line that never comes is quadratic: about 2 s here.
    const started = performance.now();
    redactTranscriptContent("-----BEGIN " + "PRIVATE KEY-----" + ("-----BEGIN " + "PRIVATE KEY-----a").repeat(20_000));
    redactTranscriptContent("aws_secret_access_key" + " ".repeat(200_000) + "x");
    redactTranscriptContent("-----BEGIN " + "PRIVATE KEY-----" + "\t".repeat(200_000) + "!");
    redactTranscriptContent("-----BEGIN " + "PRIVATE KEY-----\nProc-Type:" + "\t".repeat(200_000) + "!");
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("keeps the named context in front of a masked value", () => {
    expect(redactTranscriptContent("aws_secret_access_key = " + "wJalr" + "X".repeat(35))).toBe("aws_secret_access_key = [REDACTED]");
    expect(redactTranscriptContent("https://deploy:" + "hunter2hunter2" + "@git.example.com/r.git")).toBe("https://[REDACTED]@git.example.com/r.git");
    expect(redactTranscriptContent(`a ${privateKey} b`)).toBe("a [REDACTED] b");
  });

  it("handles a long unmatched AWS-secret formatting gap in linear time", () => {
    const text = "aws_secret_access_key" + " ".repeat(100_000);
    const started = performance.now();
    expect(redactTranscriptContent(text)).toBe(text);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("masks named AWS secrets with wider formatting whitespace", () => {
    const value = "wJalr" + "X".repeat(35);
    for (const width of [0, 1, 8, 9, 32, 256]) {
      const context = `aws_secret_access_key${" ".repeat(width)}=${" ".repeat(width)}`;
      expect(redactTranscriptContent(context + value)).toBe(context + "[REDACTED]");
      expect(hasTranscriptSecret(context + value)).toBe(true);
    }
  });

  it("masks private keys inside JSON strings and encrypted keys, END line or not", () => {
    expect(redactTranscriptContent(JSON.stringify({ private_key: privateKey }))).toBe('{"private_key":"[REDACTED]"}');
    expect(redactTranscriptContent(JSON.stringify({ private_key: encryptedKey }))).toBe('{"private_key":"[REDACTED]"}');
    expect(redactTranscriptContent(`a ${encryptedKey} b`)).toBe("a [REDACTED] b");
    expect(redactTranscriptContent(encryptedKey.slice(0, encryptedKey.indexOf("\n-----END")))).toBe("[REDACTED]");
  });

  it("masks compact encrypted private keys without changing surrounding text", () => {
    const compact = encryptedKey.replaceAll("\n", "");
    expect(redactTranscriptContent(`left|${compact}|right`)).toBe("left|[REDACTED]|right");
    expect(redactTranscriptContent(compact.slice(0, compact.indexOf("-----END")))).toBe("[REDACTED]");
    expect(redactTranscriptContent(JSON.stringify({ private_key: compact }))).toBe('{"private_key":"[REDACTED]"}');
  });

  it("masks named credentials in AWS CLI output, Azure connection strings, Basic auth and password-only URLs", () => {
    const cases: Array<[string, string]> = [
      [`"SecretAccessKey": "${awsCliSecret}"`, '"SecretAccessKey": "[REDACTED]"'],
      [`"SessionToken": "${"FwoG" + "ZXIvYXdz".repeat(20)}"`, '"SessionToken": "[REDACTED]"'],
      [`aws_session_token = ${"IQoJ" + "b3JpZ2lu".repeat(10)}`, "aws_session_token = [REDACTED]"],
      [`AccountName=acct;AccountKey=${"Zm9vYmFy".repeat(11)}==;EndpointSuffix=core.windows.net`, "AccountName=acct;AccountKey=[REDACTED];EndpointSuffix=core.windows.net"],
      ["Authorization: Basic " + "ZGVwbG95" + "Omh1bnRlcjI=", "Authorization: Basic [REDACTED]"],
      [`https://:${urlPassword}@git.example.com/r.git`, "https://[REDACTED]@git.example.com/r.git"],
    ];
    for (const [text, masked] of cases) {
      expect(redactTranscriptContent(text), text).toBe(masked);
      expect(hasTranscriptSecret(text), text).toBe(true);
    }
    // A colon and "@" after the host aren't a password.
    expect(redactTranscriptContent("https://example.com?x=a:b@other#f")).toBe("https://example.com?x=a:b@other#f");
  });

  it("masks a JWT glued after a label's '-' or '_', or a leading minus, keeping what's in front", () => {
    const cases: Array<[string, string]> = [
      [jwt, "[REDACTED]"],
      [`token=${jwt}`, "token=[REDACTED]"],
      [`label-${jwt}`, "label-[REDACTED]"],
      [`-${jwt}`, "-[REDACTED]"],
      [`id_token_${jwt} next`, "id_token_[REDACTED] next"],
      [`x-a_b-${jwt}`, "x-a_b-[REDACTED]"],
      // JWTs joined by "-" or "_": every one goes, not only the first one's header.
      [`${jwt}-${jwt}`, "[REDACTED]"],
      [`${jwt}_${jwt}`, "[REDACTED]"],
      [`label-${jwt}_${jwt}-${jwt} next`, "label-[REDACTED] next"],
      // Joined by a dot, each is its own match, so the second one's signature goes too.
      [`${jwt}.${jwt}`, "[REDACTED].[REDACTED]"],
    ];
    for (const [text, masked] of cases) {
      expect(redactTranscriptContent(text), text).toBe(masked);
      expect(hasTranscriptSecret(text), text).toBe(true);
    }
    // After a letter or digit it's part of another word, as before.
    expect(redactTranscriptContent(`abc${jwt}`)).toBe(`abc${jwt}`);
  });

  it("masks every field of every JWT-shaped run, however its joined and dotted fields read", () => {
    const signed = (signature: string) => jwt.slice(0, jwt.lastIndexOf(".") + 1) + signature;
    const marker = "eyJ" + "abcdefghijk";
    // A signature that ends like a joined header also reads as a header, a payload and a signature with the next
    // dot-joined JWT, so that dot is masked with them; nothing of either JWT stays visible.
    for (const joiner of ["-", "_"]) {
      for (const separator of [".", "-", "_"]) {
        for (const label of ["", "label-"]) {
          const text = label + signed("x".repeat(43) + joiner + marker) + separator + signed("y".repeat(43));
          expect(redactTranscriptContent(text), `${joiner} ${separator} ${label}`).toBe(label + "[REDACTED]");
          expect(hasTranscriptSecret(text)).toBe(true);
        }
      }
    }
    // The same with one to three more dot-joined JWTs, whose payloads may also end like a header: no signature stays,
    // and a dot no JWT-shaped run crosses still separates two.
    const first = `${marker}.${marker}.${"x".repeat(43)}-${marker}`;
    for (const payload of [marker, `${marker}-${marker}`]) {
      for (const count of [1, 2, 3]) {
        const text = first + `.${marker}.${payload}.${"y".repeat(43)}`.repeat(count);
        expect(redactTranscriptContent(text), `${payload.length} ${count}`).toBe(Array(count).fill("[REDACTED]").join("."));
      }
    }
    // A chain whose middle signature starts with "eyJ" goes whole; a plain JWT, a dot, then a chain stays two.
    expect(redactTranscriptContent(`${jwt}-${signed("eyJ" + "q".repeat(20))}-${jwt}`)).toBe("[REDACTED]");
    expect(redactTranscriptContent(`${jwt}.${jwt}-${jwt}`)).toBe("[REDACTED].[REDACTED]");
  });

  it("runs in linear time on JWT-shaped runs that never finish", () => {
    // Starting a JWT after every "-" of a run is quadratic: about 5 s on the first text.
    for (const text of ["eyJ-".repeat(25_000), "eyJ" + "a".repeat(100_000), "a-eyJ".repeat(20_000), "a_eyJ".repeat(20_000) + ".eyJ",
      "a-".repeat(50_000) + "x." + jwt.slice(jwt.indexOf(".") + 1)]) {
      const started = performance.now();
      expect(redactTranscriptContent(text)).toBe(text);
      expect(hasTranscriptSecret(text)).toBe(false);
      expect(performance.now() - started).toBeLessThan(100);
    }
    // A long label in front of a real JWT is walked once, a long joined chain is one match, a payload that never
    // finishes after a JWT gives the one JWT back, and long dot-joined runs are each walked once.
    const endsLikeHeader = jwt.slice(0, jwt.lastIndexOf(".") + 1) + "x".repeat(43) + "-eyJ" + "abcdefghijk";
    const masked: Array<[string, string]> = [
      ["a-".repeat(50_000) + jwt, "a-".repeat(50_000) + "[REDACTED]"],
      [`${jwt}-`.repeat(5_000) + jwt, "[REDACTED]"],
      [jwt + ".eyJ" + "a".repeat(100_000), "[REDACTED].eyJ" + "a".repeat(100_000)],
      [jwt + "-eyJ".repeat(25_000) + ".x", "[REDACTED].x"],
      [`${endsLikeHeader}.`.repeat(5_000) + jwt, "[REDACTED]"],
      [`${jwt}.`.repeat(5_000) + jwt, "[REDACTED].".repeat(5_000) + "[REDACTED]"],
    ];
    for (const [text, expected] of masked) {
      const started = performance.now();
      expect(redactTranscriptContent(text)).toBe(expected);
      expect(performance.now() - started).toBeLessThan(100);
    }
  });

  it("is the rule the CLI's restore packets import", () => {
    expect(surface.TRANSCRIPT_SECRET_PATTERNS).toBe(TRANSCRIPT_SECRET_PATTERNS);
    expect(surface.redactTranscriptContent).toBe(redactTranscriptContent);
  });
});

describe("transcript redaction masks more credential shapes", () => {
  // Synthetic credentials assembled at run time; NOT real. Each shape leaked in plain text before this change.
  const stripeLive = "sk_live_" + "Ab3Kd9Pq2Rs7Tu1Vw5Xy";
  const stripeRestricted = "rk_live_" + "Mn4Op8Qr2St6Uv0Wx";
  const stripeTest = "sk_test_" + "Gh5Ij9Kl3Mn7Op1Qr";

  it("masks Stripe secret and restricted keys in the underscore form", () => {
    const cases: Array<[string, string]> = [
      [`STRIPE_SECRET_KEY=${stripeLive}`, "STRIPE_SECRET_KEY=[REDACTED]"],
      [`key: ${stripeRestricted}`, "key: [REDACTED]"],
      [`${stripeTest} trailing`, "[REDACTED] trailing"],
    ];
    for (const [text, masked] of cases) {
      expect(redactTranscriptContent(text), text).toBe(masked);
      expect(hasTranscriptSecret(text), text).toBe(true);
    }
    // The hyphen form (sk-...) is still covered by its own rule, and a bare id is still left alone.
    expect(hasTranscriptSecret("sk-" + "Fake".repeat(5))).toBe(true);
    expect(redactTranscriptContent("rk_only_" + "a".repeat(20))).toBe("rk_only_" + "a".repeat(20));
  });

  it("masks a bearer token whatever the case of the scheme word", () => {
    const token = "Fake".repeat(8);
    for (const scheme of ["Bearer", "bearer", "BEARER", "authorization: bearer"]) {
      const text = `${scheme} ${token}`;
      expect(redactTranscriptContent(text), scheme).toContain("[REDACTED]");
      expect(redactTranscriptContent(text), scheme).not.toContain(token);
      expect(hasTranscriptSecret(text), scheme).toBe(true);
    }
  });

  it("masks a password in a URL of any scheme, keeping the scheme visible", () => {
    const pw = "hunter2hunter2";
    const cases: Array<[string, string]> = [
      [`postgres://app:${pw}@db.internal:5432/main`, "postgres://[REDACTED]@db.internal:5432/main"],
      [`postgresql://app:${pw}@db/main`, "postgresql://[REDACTED]@db/main"],
      [`mongodb+srv://user:${pw}@cluster0.example.net`, "mongodb+srv://[REDACTED]@cluster0.example.net"],
      [`redis://:${pw}@cache.internal:6379/0`, "redis://[REDACTED]@cache.internal:6379/0"],
      [`https://deploy:${pw}@git.example.com/r.git`, "https://[REDACTED]@git.example.com/r.git"],
    ];
    for (const [text, masked] of cases) {
      expect(redactTranscriptContent(text), text).toBe(masked);
      expect(hasTranscriptSecret(text), text).toBe(true);
    }
    // #3837 behaviour stays: a bare path, a commit and a 64-hex hash are not URLs and are left as they are.
    for (const id of ["/Users/example/code/rigs/lab/seats/security", "a".repeat(40), "b".repeat(64)]) {
      expect(redactTranscriptContent(id), id).toBe(id);
      expect(hasTranscriptSecret(id), id).toBe(false);
    }
  });

  it("masks a URL password that holds an unencoded '@', through the last '@' in the authority", () => {
    // The password runs to the last '@' before the authority ends (first /, ?, # or whitespace).
    const masked: Array<[string, string]> = [
      ["postgres://app:p@ss@db/main", "postgres://[REDACTED]@db/main"],
      ["postgres://app:p@ss@db.internal:5432/main", "postgres://[REDACTED]@db.internal:5432/main"],
      ["redis://:p@w0rd@cache.internal:6379/0", "redis://[REDACTED]@cache.internal:6379/0"],
      ["mongodb+srv://u:a@b@c@cluster0.example.net", "mongodb+srv://[REDACTED]@cluster0.example.net"],
    ];
    for (const [text, out] of masked) {
      expect(redactTranscriptContent(text), text).toBe(out);
      expect(hasTranscriptSecret(text), text).toBe(true);
    }
    // Controls: an '@' after the authority (in the path, query or fragment) is not a credential, so nothing is masked.
    for (const id of ["https://example.com:8080/a@b", "https://example.com/path@v2", "https://example.com?x=a:b@other#f", "https://example.com:8080#a@b", "redis://cache.internal:6379/0"]) {
      expect(redactTranscriptContent(id), id).toBe(id);
      expect(hasTranscriptSecret(id), id).toBe(false);
    }
  });

  it("masks a URL password when the username holds an unencoded '@'", () => {
    // The username may itself contain an unencoded '@' (non-conformant, but seen in the wild). The
    // user part now runs to the ':', so the whole credential, username and password, is masked.
    const masked: Array<[string, string]> = [
      ["postgres://alice@example.com:hunter2@db:5432/main", "postgres://[REDACTED]@db:5432/main"],
      ["https://alice@corp.com:s3cret@host/db", "https://[REDACTED]@host/db"],
      ["redis://user@h:p@w0rd@cache.internal:6379/0", "redis://[REDACTED]@cache.internal:6379/0"],
      ["mongodb+srv://u@tenant:pw@cluster0.example.net/db", "mongodb+srv://[REDACTED]@cluster0.example.net/db"],
      ["postgres://a@b:c@d@host/main", "postgres://[REDACTED]@host/main"], // '@' in both the username and the password
    ];
    for (const [text, out] of masked) {
      expect(redactTranscriptContent(text), text).toBe(out);
      expect(hasTranscriptSecret(text), text).toBe(true);
    }
    // Controls: a URL with no password is not masked, even when the username holds an '@' or an '@' sits in the path.
    for (const id of ["https://u:p/x@host/path", "https://alice@example.com/path", "postgres://user@db:5432/main"]) {
      expect(redactTranscriptContent(id), id).toBe(id);
      expect(hasTranscriptSecret(id), id).toBe(false);
    }
  });

  it("stays linear on a long scheme-shaped run with no credential, and on a long authority with many '@'", () => {
    const noCred = "a".repeat(200_000) + "://" + "b".repeat(200_000);
    let started = performance.now();
    expect(redactTranscriptContent(noCred)).toBe(noCred);
    expect(performance.now() - started).toBeLessThan(100);
    // A long password full of '@' that never reaches a host-then-boundary still resolves quickly.
    const manyAt = "postgres://u:" + "a@".repeat(100_000) + "host/x";
    started = performance.now();
    const out = redactTranscriptContent(manyAt);
    expect(out).toBe("postgres://[REDACTED]@host/x");
    expect(performance.now() - started).toBeLessThan(200);
    // Worst case for the user class now that it accepts '@': a long '@'-filled authority with no ':'
    // forces the user class to consume the whole run and then fail; it must stay linear. The bound is
    // generous so a slow or loaded CI runner does not flag a non-fault.
    const longUser = "http://" + "a@".repeat(100_000) + "/x";
    started = performance.now();
    expect(redactTranscriptContent(longUser)).toBe(longUser);
    expect(performance.now() - started).toBeLessThan(1_000);
  });
});

describe("GET /api/transcripts/:session/full through createApp", () => {
  let db: Database.Database;
  let root: string;

  beforeEach(() => {
    db = createFullTestDb();
    root = mkdtempSync(join(tmpdir(), "transcript-full-redaction-"));
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("returns identifiers as they were and masks credentials", async () => {
    const store = new TranscriptStore({ transcriptsRoot: root, enabled: true });
    const { app, rigRepo, sessionRegistry } = createTestApp(db, { transcriptStore: store, appDeps: { transcriptStore: store } });
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, "dev-impl", { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@my-rig");
    sessionRegistry.updateStatus(session.id, "running");
    const awsSecret = "wJalr" + "Y".repeat(35);
    const awsContext = "aws_secret_access_key" + " ".repeat(12) + "=" + " ".repeat(12);
    store.ensureTranscriptDir("my-rig");
    writeFileSync(store.getTranscriptPath("my-rig", "dev-impl@my-rig"), [
      `merged ${commit} for ${row} (short ${shortSha})`,
      `tarball sha256 ${hash}`,
      `wrote ${longPath} and ${hyphenatedPath}`,
      `pasted ${apiKey} and ${bearer}`,
      privateKey,
      awsContext + awsSecret,
      `service account ${JSON.stringify({ private_key: privateKey })}`,
      encryptedKey,
      "compact encrypted " + encryptedKey.replaceAll("\n", ""),
      `{"Credentials": {"SecretAccessKey": "${awsCliSecret}"}}`,
      `cloned https://:${urlPassword}@git.example.com/r.git`,
      "trailing line",
    ].join("\n"));

    const res = await app.request("/api/transcripts/dev-impl@my-rig/full");
    expect(res.status).toBe(200);
    const body = await res.json() as { session: string; content: string };
    expect(body.session).toBe("dev-impl@my-rig");
    for (const identifier of [commit, hash, longPath, hyphenatedPath, row, shortSha]) {
      expect(body.content, identifier).toContain(identifier);
    }
    expect(body.content).not.toContain(awsSecret);
    expect(body.content).toContain(awsContext + "[REDACTED]");
    expect(body.content).not.toContain(apiKey);
    expect(body.content).not.toContain(bearer);
    expect(body.content).not.toContain("MIIEvMIIEv");
    expect(body.content).not.toContain("QUJDRAQUJDRA");
    expect(body.content).not.toContain(awsCliSecret);
    expect(body.content).toContain('"SecretAccessKey": "[REDACTED]"');
    expect(body.content).not.toContain(urlPassword);
    expect(body.content).toContain("https://[REDACTED]@git.example.com/r.git");
    expect(body.content).toContain("[REDACTED]");
    expect(body.content).toContain("trailing line");
  });
});
