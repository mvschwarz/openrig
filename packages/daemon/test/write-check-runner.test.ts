import { afterEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  WRITE_CHECK_ENV_ALLOWLIST, WRITE_CHECK_MAX_INPUT_BYTES, WRITE_CHECK_REFUSE_EXIT, WRITE_CHECK_RUN_ENV,
  buildWriteCheckInput, endWriteCheckRun, forwardedWriteCheckMarker, newerTransitionsAllowed, parseWriteCheckArgv,
  parseWriteCheckMarker, recordNestedWrite, runWriteCheck, sanitizeWriteCheckText, startWriteCheckRun, verifiedWriteCheckRun,
  writeCheckArgvProblem, writeCheckEnvironment, type WriteCheckEnvelope,
} from "../src/domain/write-check.js";

// The optional write check's runner and its pure parts (domain/write-check.ts). Each checker here is this test's own Node,
// by absolute path, with a script, as the seat pool dispatch guard's tests run theirs.

const checker = (script: string): string[] => [process.execPath, "-e", script];
const env = (extra: Record<string, string> = {}) => ({ ...writeCheckEnvironment("host-a:-:0"), ...extra });

function envelope(fields: Record<string, unknown>, extra: Partial<WriteCheckEnvelope> = {}): WriteCheckEnvelope {
  return { op: "queue.create", host: "host-a", route: "/api/queue/create",
    actor: { session: "alpha@example-rig", signed: true, provenance: "transport:v1" },
    target: { destinationSession: "beta@example-rig" }, fields, nested: null, forwardedFrom: null, ...extra };
}

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe("write check runner (test 2)", () => {
  it("exit 0 allows, and the checker reads the whole input on stdin", async () => {
    const input = JSON.stringify({ v: 1, op: "queue.create", fields: { body: "x".repeat(70_000) } });
    const script = `let d='';process.stdin.on('data',c=>d+=c).on('end',()=>process.exit(d===${JSON.stringify(input)}?0:3))`;
    const outcome = await runWriteCheck(checker(script), input, { env: env() });
    expect(outcome.verdict).toEqual({ verdict: "allow" });
    expect(outcome.exitCode).toBe(0);
  });

  it("exit 75 refuses, with the first stdout line as the reason", async () => {
    expect(WRITE_CHECK_REFUSE_EXIT).toBe(75);
    const outcome = await runWriteCheck(checker("console.log('\\n  not on a weekend  \\nsecond line'); process.exit(75)"), "{}", { env: env() });
    expect(outcome.verdict).toEqual({ verdict: "refuse", reason: "not on a weekend" });
  });

  it.each([
    ["exits 3", "console.error('policy file missing'); process.exit(3)", "exited 3: policy file missing"],
    ["is killed by a signal", "process.kill(process.pid, 'SIGTERM'); setTimeout(() => {}, 5000)", "killed by SIGTERM"],
  ])("a checker that %s fails open with a diagnostic", async (_title, script, message) => {
    const outcome = await runWriteCheck(checker(script), "{}", { env: env() });
    expect(outcome.verdict).toEqual({ verdict: "fail-open", message });
  });

  it("a checker that times out fails open, and its whole process group is killed", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "write-check-"));
    try {
      const file = path.join(dir, "pids.json");
      const script = `const c=require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},20000)'],{stdio:'ignore'});`
        + `require('fs').writeFileSync(${JSON.stringify(file)},JSON.stringify([process.pid,c.pid]));setTimeout(()=>{},20000)`;
      const started = Date.now();
      const outcome = await runWriteCheck(checker(script), "{}", { env: env(), timeoutMs: 2_000 });
      expect(outcome.verdict).toEqual({ verdict: "fail-open", message: "timed out after 2000 ms" });
      expect(Date.now() - started).toBeLessThan(5_000);
      const pids = JSON.parse(fs.readFileSync(file, "utf8")) as number[];
      for (let i = 0; i < 40 && pids.some(alive); i++) await new Promise((r) => setTimeout(r, 50));
      expect(pids.filter(alive)).toEqual([]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  }, 15_000);

  it("a checker that can't be started (ENOENT) fails open", async () => {
    const outcome = await runWriteCheck(["/nonexistent/write-check-binary"], "{}", { env: env() });
    expect(outcome.verdict.verdict).toBe("fail-open");
    expect((outcome.verdict as { message: string }).message).toMatch(/^could not start: .*ENOENT/);
  });

  it("a checker that never reads stdin is still judged by its exit code", async () => {
    const big = "y".repeat(WRITE_CHECK_MAX_INPUT_BYTES);
    expect((await runWriteCheck(checker("process.exit(0)"), big, { env: env() })).verdict).toEqual({ verdict: "allow" });
    expect((await runWriteCheck(checker("console.log('no'); process.exit(75)"), big, { env: env() })).verdict)
      .toEqual({ verdict: "refuse", reason: "no" });
  });

  it("calls onExit once the checker is gone", async () => {
    let exits = 0;
    await runWriteCheck(checker("process.exit(0)"), "{}", { env: env(), onExit: () => { exits++; } });
    expect(exits).toBe(1);
  });
});

describe("environment and diagnostics (test 16)", () => {
  const planted = { TMUX: "/tmp/tmux-planted,1,0", OPENRIG_AUTH_BEARER_TOKEN: "planted-secret", OPENRIG_SESSION_NAME: "alpha@example-rig",
    TMUX_PANE: "%9", RIGGED_SESSION_NAME: "alpha@example-rig", OPENRIG_TERMINAL_BEARER_TOKEN: "planted-terminal" };
  const before: Record<string, string | undefined> = {};
  afterEach(() => { for (const [k, v] of Object.entries(before)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

  it("the checker sees only the allow-listed variables and the run marker", async () => {
    for (const [k, v] of Object.entries(planted)) { before[k] = process.env[k]; process.env[k] = v; }
    const built = writeCheckEnvironment("host-a:0123456789abcdef0123:0");
    for (const key of Object.keys(built)) expect([...WRITE_CHECK_ENV_ALLOWLIST, WRITE_CHECK_RUN_ENV]).toContain(key);
    for (const key of Object.keys(planted)) expect(built).not.toHaveProperty(key);
    const script = `const keys=Object.keys(process.env).filter(k=>!['PATH','HOME','USER','LOGNAME','LANG','LC_ALL','TZ','TMPDIR','OPENRIG_HOME','OPENRIG_URL','OPENRIG_PORT','OPENRIG_HOST','${WRITE_CHECK_RUN_ENV}'].includes(k));`
      + `console.log(keys.join(','));process.exit(keys.length===0&&process.env.${WRITE_CHECK_RUN_ENV}==='host-a:0123456789abcdef0123:0'?0:75)`;
    expect((await runWriteCheck(checker(script), "{}", { env: built })).verdict).toEqual({ verdict: "allow" });
  });

  it("an ANSI/control-laden reason is cleaned and capped at 200 characters", () => {
    const dirty = `\u001b[31mred\u001b[0m\u0007 alert\u0000 ${"z".repeat(400)}\nsecond`;
    const clean = sanitizeWriteCheckText(dirty);
    expect(clean.startsWith("red alert ")).toBe(true);
    expect(clean).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(clean.length).toBe(200);
  });

  it("a refusal reason from the runner is already clean", async () => {
    const outcome = await runWriteCheck(checker(`process.stdout.write('\\u001b[1mbold\\u001b[0m reason '+'q'.repeat(300)+'\\n'); process.exit(75)`), "{}", { env: env() });
    expect(outcome.verdict.verdict).toBe("refuse");
    const reason = (outcome.verdict as { reason: string }).reason;
    expect(reason.startsWith("bold reason ")).toBe(true);
    expect(reason.length).toBe(200);
  });
});

describe("setting value", () => {
  it("accepts an absolute argv and off, and refuses a shell string, a relative command or a bad shape", () => {
    expect(writeCheckArgvProblem("")).toBeNull();
    expect(writeCheckArgvProblem('["/usr/local/bin/check-write","--strict"]')).toBeNull();
    expect(writeCheckArgvProblem("/usr/local/bin/check-write --strict")).toMatch(/JSON array/);
    expect(writeCheckArgvProblem('["check-write"]')).toMatch(/absolute path/);
    expect(writeCheckArgvProblem("[]")).toMatch(/non-empty/);
    expect(writeCheckArgvProblem('["/bin/x", ""]')).toMatch(/non-empty/);
    expect(parseWriteCheckArgv('["/usr/local/bin/check-write"]')).toEqual(["/usr/local/bin/check-write"]);
    expect(parseWriteCheckArgv('["relative"]')).toBeNull();
    expect(parseWriteCheckArgv("")).toBeNull();
    expect(parseWriteCheckArgv(42)).toBeNull();
  });
});

describe("the run marker (test 7, review condition 4)", () => {
  it("parses a live marker, and the forwarded form <hostId>:-:<depth> is VALID", () => {
    expect(parseWriteCheckMarker("host-a:0123456789abcdef0123:0")).toEqual({ hostId: "host-a", token: "0123456789abcdef0123", depth: 0 });
    expect(parseWriteCheckMarker("host-a:-:2")).toEqual({ hostId: "host-a", token: "-", depth: 2 });
    expect(parseWriteCheckMarker("host-a:-:3")).toEqual({ hostId: "host-a", token: "-", depth: 3 });
  });

  it.each([
    ["two fields", "host-a:2"],
    ["four fields", "host-a:-:1:extra"],
    ["a negative depth", "host-a:-:-1"],
    ["a non-integer depth", "host-a:-:1.5"],
    ["an empty host", ":-:1"],
    ["a token that is neither hex nor '-'", "host-a:not-a-token:1"],
    ["an oversize marker", `host-a:-:1${" ".repeat(300)}x`],
  ])("treats %s as malformed (absent)", (_title, raw) => {
    expect(parseWriteCheckMarker(raw)).toBeNull();
  });

  it("a daemon forward carries the inbound host and depth with the token always stripped", () => {
    expect(forwardedWriteCheckMarker("host-a:0123456789abcdef0123:1")).toBe("host-a:-:1");
    expect(forwardedWriteCheckMarker("host-a:-:2")).toBe("host-a:-:2");
    expect(forwardedWriteCheckMarker("garbage")).toBeUndefined();
    expect(forwardedWriteCheckMarker(undefined)).toBeUndefined();
  });

  it("only this daemon's own live token verifies, and it expires when the run ends (test 15)", () => {
    const run = startWriteCheckRun("host-a", 0, "qitem-example-1");
    const marker = parseWriteCheckMarker(`host-a:${run.token}:0`);
    expect(verifiedWriteCheckRun(marker, "host-a")).toBe(run);
    expect(verifiedWriteCheckRun(marker, "host-b")).toBeNull();
    expect(verifiedWriteCheckRun(parseWriteCheckMarker("host-a:-:0"), "host-a")).toBeNull();
    expect(verifiedWriteCheckRun(parseWriteCheckMarker("host-a:0123456789abcdef0123:0"), "host-a")).toBeNull();
    endWriteCheckRun(run);
    expect(verifiedWriteCheckRun(marker, "host-a")).toBeNull();
  });

  it("the ledger records only the outer row's note-only appends, and a non-note entry refuses", () => {
    const run = startWriteCheckRun("host-a", 0, "qitem-example-1");
    endWriteCheckRun(run);
    recordNestedWrite(run, "qitem-other", [{ transitionId: 7, noteOnly: false }]);
    expect(run.ledger).toEqual([]);
    expect(newerTransitionsAllowed([], run)).toBe(true);
    expect(newerTransitionsAllowed([5], run)).toBe(false);
    recordNestedWrite(run, "qitem-example-1", [{ transitionId: 5, noteOnly: true }]);
    expect(newerTransitionsAllowed([5], run)).toBe(true);
    expect(newerTransitionsAllowed([5, 6], run)).toBe(false);
    recordNestedWrite(run, "qitem-example-1", [{ transitionId: 8, noteOnly: false }]);
    expect(newerTransitionsAllowed([5, 8], run)).toBe(false);
    expect(newerTransitionsAllowed([1], null)).toBe(false);
  });
});

describe("input size (tests 18 and 21, review condition 1)", () => {
  it("a small input is sent whole with truncation null", () => {
    const built = buildWriteCheckInput(envelope({ body: "hello" }));
    expect(built.ok).toBe(true);
    expect(JSON.parse((built as { json: string }).json)).toMatchObject({ v: 1, fields: { body: "hello" }, truncation: null });
  });

  it("a multi-byte body over the limit is cut at a code-point boundary, the JSON parses, and both sizes are given", () => {
    const body = "é€😀".repeat(40_000); // 2 + 3 + 4 bytes each: 360000 bytes
    const built = buildWriteCheckInput(envelope({ body, summary: "short" }));
    expect(built.ok).toBe(true);
    const json = (built as { json: string }).json;
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(WRITE_CHECK_MAX_INPUT_BYTES);
    const parsed = JSON.parse(json) as { fields: { body: string; summary: string }; truncation: { limitBytes: number; fields: Record<string, { originalBytes: number; keptBytes: number }> } };
    expect(parsed.fields.summary).toBe("short");
    expect(body.startsWith(parsed.fields.body)).toBe(true);
    // No half of a surrogate pair is left at the cut.
    expect(/[\ud800-\udbff]$/.test(parsed.fields.body)).toBe(false);
    expect(parsed.truncation.limitBytes).toBe(WRITE_CHECK_MAX_INPUT_BYTES);
    expect(parsed.truncation.fields.body).toEqual({ originalBytes: Buffer.byteLength(body, "utf8"), keptBytes: Buffer.byteLength(parsed.fields.body, "utf8") });
    expect(parsed.truncation.fields).not.toHaveProperty("summary");
  });

  it("cuts body first, then transitionNote, summary and resolution, until it fits", () => {
    const big = "n".repeat(200_000);
    const built = buildWriteCheckInput(envelope({ body: "b".repeat(100_000), transitionNote: big, summary: big, resolution: "r" }));
    expect(built.ok).toBe(true);
    const parsed = JSON.parse((built as { json: string }).json) as { fields: Record<string, string>; truncation: { fields: Record<string, unknown> } };
    expect(parsed.fields.body).toBe("");
    // The body cut to nothing still leaves too much, so the note is cut next, just enough; the summary is kept whole.
    expect(Object.keys(parsed.truncation.fields)).toEqual(["body", "transitionNote"]);
    expect(parsed.fields.transitionNote.length).toBeGreaterThan(0);
    expect(parsed.fields.summary.length).toBe(200_000);
    expect(parsed.fields.resolution).toBe("r");
  });

  it("a send's exactText is cut before its text, so the text the daemon will type is kept as long as it can be", () => {
    const message = "m".repeat(300_000);
    const text = `From: alpha@example-rig\n---\n${message}\n---\nreply line`;
    const built = buildWriteCheckInput(envelope({ sender: "alpha@example-rig", session: "beta@example-rig", text, exactText: message },
      { op: "transport.send", route: "/api/transport/send" }));
    expect(built.ok).toBe(true);
    const json = (built as { json: string }).json;
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(WRITE_CHECK_MAX_INPUT_BYTES);
    const parsed = JSON.parse(json) as { fields: Record<string, string>; truncation: { fields: Record<string, { originalBytes: number; keptBytes: number }> } };
    expect(Object.keys(parsed.truncation.fields)).toEqual(["exactText", "text"]);
    expect(parsed.fields.exactText).toBe("");
    expect(parsed.truncation.fields.exactText).toEqual({ originalBytes: 300_000, keptBytes: 0 });
    expect(text.startsWith(parsed.fields.text)).toBe(true);
    expect(parsed.fields.text.startsWith("From: alpha@example-rig\n")).toBe(true);
    expect(parsed.truncation.fields.text!.keptBytes).toBeGreaterThan(200_000);
  });

  it("holds the limit when the truncation metadata itself is large", () => {
    // Many truncatable fields with long values: the metadata's own size counts toward the limit.
    const built = buildWriteCheckInput(envelope({ body: "a".repeat(300_000), text: "b".repeat(300_000), transitionNote: "c".repeat(300_000),
      summary: "d".repeat(300_000), resolution: "e".repeat(300_000) }));
    expect(built.ok).toBe(true);
    expect(Buffer.byteLength((built as { json: string }).json, "utf8")).toBeLessThanOrEqual(WRITE_CHECK_MAX_INPUT_BYTES);
  });

  it("holds the limit when non-text fields take most of it: the body is cut further", () => {
    const built = buildWriteCheckInput(envelope({ body: "b".repeat(100_000), tags: ["t".repeat(200_000)] }));
    expect(built.ok).toBe(true);
    const json = (built as { json: string }).json;
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(WRITE_CHECK_MAX_INPUT_BYTES);
    const parsed = JSON.parse(json) as { fields: { body: string; tags: string[] } };
    expect(parsed.fields.tags[0]!.length).toBe(200_000);
    expect(parsed.fields.body.length).toBeLessThan(100_000);
  });

  it("refuses (never fails open) when non-text fields alone are over the limit", () => {
    const built = buildWriteCheckInput(envelope({ body: "x".repeat(10_000), tags: ["t".repeat(WRITE_CHECK_MAX_INPUT_BYTES)] }));
    expect(built.ok).toBe(false);
    const target = buildWriteCheckInput(envelope({ body: "x" }, { target: { destinationSession: "d".repeat(WRITE_CHECK_MAX_INPUT_BYTES) } }));
    expect(target.ok).toBe(false);
  });

  it("escaped characters count at their serialized size", () => {
    const built = buildWriteCheckInput(envelope({ body: "\u0001".repeat(100_000) })); // 6 bytes each once escaped
    expect(built.ok).toBe(true);
    const json = (built as { json: string }).json;
    expect(Buffer.byteLength(json, "utf8")).toBeLessThanOrEqual(WRITE_CHECK_MAX_INPUT_BYTES);
    expect(JSON.parse(json).truncation.fields.body.originalBytes).toBe(100_000);
  });
});
