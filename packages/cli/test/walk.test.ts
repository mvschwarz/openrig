// Slice-03 Atom 6 (rig walk) — the pacing primitive. Drives the CLI command with
// an injected client (records /api/transport/send posts) + an injected sleep
// (records inter-piece delays), so the paced push-sequence is asserted without a
// real pane or real time.

import { describe, it, expect, vi } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { walkCommand, parsePaceMs, type WalkDeps } from "../src/commands/walk.js";
import { STATE_FILE, type LifecycleDeps, type DaemonState } from "../src/daemon-lifecycle.js";

function mockLifecycleDeps(): LifecycleDeps {
  return {
    spawn: vi.fn(() => ({ pid: 1, unref: vi.fn() }) as never),
    fetch: vi.fn(async () => ({ ok: true })),
    kill: vi.fn(() => true),
    readFile: vi.fn((p: string) =>
      p === STATE_FILE
        ? JSON.stringify({ pid: 123, port: 7777, db: "test.sqlite", startedAt: "2026-05-04T00:00:00Z" } as DaemonState)
        : null),
    writeFile: vi.fn(),
    removeFile: vi.fn(),
    exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(),
    openForAppend: vi.fn(() => 3),
    isProcessAlive: vi.fn(() => true),
  };
}

interface RecordedSend { path: string; body: Record<string, unknown> }

function testDeps(sends: RecordedSend[], sleeps: number[], sendStatus = 200): WalkDeps {
  return {
    lifecycleDeps: mockLifecycleDeps(),
    clientFactory: () => ({
      post: async (path: string, body: unknown) => {
        sends.push({ path, body: body as Record<string, unknown> });
        return { status: sendStatus, data: sendStatus >= 400 ? { error: "Session not found" } : { verified: true } };
      },
    }) as never,
    sleep: async (ms: number) => { sleeps.push(ms); },
  };
}

function makeCmd(deps: WalkDeps): Command {
  const prog = new Command();
  prog.exitOverride();
  prog.addCommand(walkCommand(deps));
  return prog;
}

function tmpFile(name: string, content: string): string {
  const dir = mkdtempSync(join(tmpdir(), "walk-piece-"));
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

function captureLogs(fn: () => Promise<void>): Promise<{ logs: string[]; errLogs: string[]; exitCode: number | undefined }> {
  return new Promise(async (resolve) => {
    const logs: string[] = []; const errLogs: string[] = [];
    const origLog = console.log; const origErr = console.error; const origExit = process.exitCode;
    console.log = (...a: unknown[]) => { logs.push(a.map(String).join(" ")); };
    console.error = (...a: unknown[]) => { errLogs.push(a.map(String).join(" ")); };
    process.exitCode = undefined;
    try { await fn(); } catch { /* commander exitOverride */ }
    const exitCode = process.exitCode;
    console.log = origLog; console.error = origErr; process.exitCode = origExit;
    resolve({ logs, errLogs, exitCode });
  });
}

describe("parsePaceMs", () => {
  it("parses explicit s / ms and the default, but refuses unitless durations", () => {
    expect(parsePaceMs(undefined)).toBe(10_000);
    expect(parsePaceMs("10s")).toBe(10_000);
    expect(parsePaceMs("500ms")).toBe(500);
    expect(parsePaceMs("2")).toBeNull();
    expect(parsePaceMs("bogus")).toBeNull();
    expect(parsePaceMs("-1")).toBeNull();
  });
});

describe("rig walk — paced push-delivery (Atom 6)", () => {

  it.each([false, true])("two-piece walk reports recorded nondelivery honestly (recorded=%s)", async recorded => {
    const sends: RecordedSend[] = [];
    const deps = testDeps(sends, []);
    deps.clientFactory = () => ({
      get: async () => ({ status: 404, data: { error: "No generation record" } }),
      post: async (url: string, body: unknown) => {
        sends.push({ path: url, body: body as Record<string, unknown> });
        return { status: 200, data: recorded
          ? { outcome: "recorded", sent: false, persisted: true, outboxIds: ["outbox-walk"] }
          : { outcome: "delivered", sent: true } };
      },
    }) as never;
    const a = tmpFile("a.md", "AAA"); const b = tmpFile("b.md", "BBB");
    const result = await captureLogs(() => makeCmd(deps).parseAsync([
      "node", "rig", "walk", "dev@rig", "--through", a, b, "--pace", "0s",
    ]).then(() => {}));
    expect(sends).toHaveLength(recorded ? 1 : 2);
    expect(result.exitCode ?? 0).toBe(recorded ? 1 : 0);
    if (recorded) {
      expect(result.errLogs.join("\n")).toMatch(/recorded.*not delivered/i);
      expect(result.errLogs.join("\n")).toContain("outbox-walk");
      expect(result.logs.join("\n")).not.toMatch(/sent|Walked/);
    } else expect(result.logs.join("\n")).toContain("Walked dev@rig through 2 piece(s)");
  });

  for (const flag of ["--pace", "--consume-timeout", "--consume-poll", "--turn-timeout"] as const) {
    it(`S4b RED: ${flag} refuses a bare number and names the required unit suffix`, async () => {
      const sends: RecordedSend[] = [];
      const sleeps: number[] = [];
      const piece = tmpFile("duration.md", "duration check");
      const args = ["node", "rig", "walk", "dev@rig", "--through", piece, "--pace", "0s"];
      if (flag === "--pace") args.splice(-2, 2);
      args.push(flag, "1500");
      const { errLogs, exitCode } = await captureLogs(async () => {
        await makeCmd(testDeps(sends, sleeps)).parseAsync(args);
      });
      expect(exitCode).toBe(1);
      expect(errLogs.join("\n")).toContain(flag);
      expect(errLogs.join("\n")).toMatch(/ms|seconds|unit suffix/i);
      expect(sends).toHaveLength(0);
    });
  }

  it("walks a seat through a local file list in order, one send per piece", async () => {
    const sends: RecordedSend[] = []; const sleeps: number[] = [];
    const a = tmpFile("a.md", "AAA"); const b = tmpFile("b.md", "BBB"); const c = tmpFile("c.md", "CCC");
    const { exitCode } = await captureLogs(async () => {
      await makeCmd(testDeps(sends, sleeps)).parseAsync(["node", "rig", "walk", "dev@rig", "--through", a, b, c, "--pace", "10s"]);
    });
    expect(exitCode).toBeUndefined();
    expect(sends).toHaveLength(3);
    expect(sends.every((s) => s.path === "/api/transport/send")).toBe(true);
    expect(sends.every((s) => s.body["session"] === "dev@rig")).toBe(true);
    expect(sends.map((s) => s.body["text"])).toEqual(["AAA", "BBB", "CCC"]);
  });

  it("paces BETWEEN pieces only (N-1 delays for N pieces, at the parsed interval)", async () => {
    const sends: RecordedSend[] = []; const sleeps: number[] = [];
    const a = tmpFile("a.md", "AAA"); const b = tmpFile("b.md", "BBB"); const c = tmpFile("c.md", "CCC");
    await captureLogs(async () => {
      await makeCmd(testDeps(sends, sleeps)).parseAsync(["node", "rig", "walk", "dev@rig", "--through", a, b, c, "--pace", "500ms"]);
    });
    // 3 pieces → 2 inter-piece pauses; never a trailing pause after the last.
    expect(sleeps).toEqual([500, 500]);
  });

  it("aborts the walk when a piece fails to send (does not keep pacing into a broken pane)", async () => {
    const sends: RecordedSend[] = []; const sleeps: number[] = [];
    const a = tmpFile("a.md", "AAA"); const b = tmpFile("b.md", "BBB");
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(testDeps(sends, sleeps, 502)).parseAsync(["node", "rig", "walk", "dev@rig", "--through", a, b, "--pace", "10s"]);
    });
    expect(exitCode).toBe(1);
    expect(sends).toHaveLength(1); // stopped after the first failure
    expect(sleeps).toEqual([]); // no pacing past the failure
    expect(errLogs.join("\n")).toMatch(/Session not found|failed/i);
  });

  it("rejects a malformed --pace before sending anything", async () => {
    const sends: RecordedSend[] = []; const sleeps: number[] = [];
    const a = tmpFile("a.md", "AAA");
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(testDeps(sends, sleeps)).parseAsync(["node", "rig", "walk", "dev@rig", "--through", a, "--pace", "soon"]);
    });
    expect(exitCode).toBe(1);
    expect(sends).toEqual([]);
    expect(errLogs.join("\n")).toMatch(/pace/i);
  });

  it("walks a seat through a REF's ordered pieces (resolved via the daemon by-ref/pieces route)", async () => {
    const sends: RecordedSend[] = []; const sleeps: number[] = []; const gets: string[] = [];
    const deps: WalkDeps = {
      lifecycleDeps: mockLifecycleDeps(),
      // A non-file --through arg is a context ref → resolved via the daemon.
      fileExists: () => false,
      clientFactory: () => ({
        get: async (path: string) => {
          gets.push(path);
          return { status: 200, data: { ref: "packs/onboarding", pieces: [
            { path: "intro.md", content: "INTRO" },
            { path: "steps.md", content: "STEPS" },
          ] } };
        },
        post: async (path: string, body: unknown) => { sends.push({ path, body: body as Record<string, unknown> }); return { status: 200, data: {} }; },
      }) as never,
      sleep: async (ms: number) => { sleeps.push(ms); },
    };
    const { exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "walk", "dev@rig", "--through", "packs/onboarding", "--pace", "10s"]);
    });
    expect(exitCode).toBeUndefined();
    expect(gets.some((g) => g.includes("/api/context-packs/library/by-ref/pieces?ref=") && g.includes(encodeURIComponent("packs/onboarding")))).toBe(true);
    expect(sends.map((s) => s.body["text"])).toEqual(["INTRO", "STEPS"]);
    expect(sleeps).toEqual([10_000]);
  });

  it("aborts a ref walk BEFORE any send when the pack has a missing/unreadable member (twin of the local-file abort contract)", async () => {
    const sends: RecordedSend[] = []; const sleeps: number[] = [];
    const deps: WalkDeps = {
      lifecycleDeps: mockLifecycleDeps(),
      fileExists: () => false,
      clientFactory: () => ({
        get: async () => ({ status: 200, data: {
          ref: "packs/broken",
          pieces: [{ path: "present.md", content: "PRESENT" }],
          missingFiles: [{ path: "gone.md", role: "proof" }],
        } }),
        post: async (path: string, body: unknown) => { sends.push({ path, body: body as Record<string, unknown> }); return { status: 200, data: {} }; },
      }) as never,
      sleep: async (ms: number) => { sleeps.push(ms); },
    };
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(["node", "rig", "walk", "dev@rig", "--through", "packs/broken", "--pace", "10s"]);
    });
    expect(exitCode).toBe(1);
    expect(sends).toEqual([]); // ZERO pieces sent — no partial walk
    expect(sleeps).toEqual([]);
    expect(errLogs.join("\n")).toMatch(/gone\.md/); // names the missing member
    expect(errLogs.join("\n")).toMatch(/missing|incomplete|partial/i);
  });
});

// Mechanics-gate fix (desk BLOCKING ruling qitem-20260825153441-d9b3989a): walk gains PER-PIECE
// CONSUMPTION VERIFICATION BY EFFECT — send success means TYPED, not CONSUMED. The effect source is
// the seat's current-generation record (GET /api/sessions/:session/generation-record); on
// staged-text-detected exactly ONE submit retry (a bare Enter via submitOnly), then fail loud naming
// the piece; a client timeout with server-side completion reconciles BY EFFECT, never a re-send.
describe("rig walk — per-piece consumption verification (RED-first, mechanics-gate fix)", () => {
  const userRec = (text: string) =>
    JSON.stringify({ type: "user", uuid: "input", message: { role: "user", content: [{ type: "text", text }] } });

  interface ScriptedWorld {
    /** mutable: what the generation record currently holds (suffix after piece sends). */
    record: { generationId: string; content: string };
    /** mutable: what a pane capture currently renders. */
    pane: string;
    sends: RecordedSend[];
    gets: string[];
    /** post behavior override per call index for /api/transport/send. */
    sendBehavior?: (body: Record<string, unknown>, sendIndex: number) => { status: number; data: Record<string, unknown> } | "throw";
  }

  function consumptionDeps(w: ScriptedWorld): WalkDeps {
    let sendIndex = 0;
    return {
      lifecycleDeps: mockLifecycleDeps(),
      fileExists: () => false,
      clientFactory: () => ({
        get: async (path: string) => {
          w.gets.push(path);
          if (path.includes("/generation-record")) {
            const m = /sinceBytes=(\d+)/.exec(path);
            const since = m ? Number(m[1]) : undefined;
            // BYTE-consistent like the real route (stat + readSync are both bytes): a char-sliced
            // suffix desyncs from totalBytes the moment the record carries multibyte characters.
            const buf = Buffer.from(w.record.content, "utf8");
            return { status: 200, data: {
              generationId: w.record.generationId,
              totalBytes: buf.length,
              ...(since === undefined ? {} : { suffix: buf.subarray(since).toString("utf8") }),
            } };
          }
          if (path.includes("/by-ref/pieces")) {
            return { status: 200, data: { ref: "packs/p", pieces: [
              { path: "one.md", content: "PIECE ONE body text that is distinctive" },
              { path: "two.md", content: "PIECE TWO body text equally distinctive" },
            ] } };
          }
          return { status: 404, data: {} };
        },
        post: async (path: string, body: unknown) => {
          const b = body as Record<string, unknown>;
          w.sends.push({ path, body: b });
          if (path === "/api/transport/capture") return { status: 200, data: { ok: true, content: w.pane } };
          if (path === "/api/transport/send") {
            const behavior = w.sendBehavior?.(b, sendIndex++);
            if (behavior === "throw") throw new Error("Request to daemon timed out after 5000ms");
            if (behavior) return behavior;
            return { status: 200, data: { ok: true } };
          }
          return { status: 404, data: {} };
        },
      }) as never,
      sleep: async () => {},
    };
  }

  const walkArgs = ["node", "rig", "walk", "dev@rig", "--through", "packs/p", "--pace", "1ms",
    "--consume-timeout", "60ms", "--consume-poll", "1ms"];
  const pacingArgs = [...walkArgs, "--turn-timeout", "80ms"];
  const closureRec = '{"type":"assistant","uuid":"answer","parentUuid":"input","message":{"role":"assistant"}}\n{"type":"system","subtype":"turn_duration","uuid":"close","parentUuid":"answer","isMeta":false}';

  const longPiece = "Shared heading for two different pieces. ".repeat(3) + "middle must survive\n".repeat(10) + "unique final paragraph";
  const linkedClaude = (text: string, parent = "answer") => [
    { type: "user", uuid: "input", message: { role: "user", content: text } },
    { type: "assistant", uuid: "answer", parentUuid: "input", message: { role: "assistant", content: "done" } },
    { type: "system", subtype: "turn_duration", uuid: "closed", parentUuid: parent },
  ].map(r => JSON.stringify(r)).join("\n") + "\n";
  const reverseRecords = (text: string) => text.trimEnd().split("\n").reverse().join("\n") + "\n";
  const codexTurn = (text: string, endId = "turn-1") => [
    { type: "event_msg", payload: { type: "task_started", turn_id: "turn-1" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
    { type: "turn_context", payload: { turn_id: "turn-1" } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: endId } },
  ].map(r => JSON.stringify(r)).join("\n") + "\n";

  it.each([
    ["complete Claude", linkedClaude(longPiece), true],
    ["Claude closure flushed before user", reverseRecords(linkedClaude(longPiece)), true],
    ["out-of-order unrelated Claude closure", reverseRecords(linkedClaude(longPiece, "other-answer")), false],
    ["out-of-order Claude head only", reverseRecords(linkedClaude(longPiece.slice(0, 115))), false],
    ["cyclic Claude ancestry", reverseRecords(linkedClaude(longPiece).replace('"parentUuid":"input"', '"parentUuid":"closed"')), false],
    ["Claude closure crosses a different user input", linkedClaude(longPiece).replace('"parentUuid":"input"', '"parentUuid":"other-input"')
      + JSON.stringify({ type: "user", uuid: "other-input", parentUuid: "input", message: { role: "user", content: "another piece" } }) + "\n", false],
    ["CRLF and outside whitespace", linkedClaude("\n" + longPiece.replace(/\n/g, "\r\n") + "\n"), true],
    ["head only", linkedClaude(longPiece.slice(0, 115)), false],
    ["middle loss", linkedClaude(longPiece.replace("middle must survive\n", "")), false],
    ["tail only", linkedClaude(longPiece.slice(-70)), false],
    ["different piece with same prefix", linkedClaude(longPiece.slice(0, 150) + "different ending"), false],
    ["internal whitespace lost", linkedClaude(longPiece.replace("must survive", "mustsurvive")), false],
    ["unrelated Claude closure", linkedClaude(longPiece, "other-answer"), false],
    ["Claude closure without linked assistant", userRec(longPiece) + '\n{"type":"system","subtype":"turn_duration","uuid":"close","parentUuid":"input"}\n', false],
    ["complete Codex", codexTurn(longPiece), true],
    ["wrong Codex turn", codexTurn(longPiece, "other-turn"), false],
    ["missing Codex completion", codexTurn(longPiece).split("\n").slice(0, -2).join("\n") + "\n", false],
    ["Codex completion from subsequent turn", codexTurn(longPiece).split("\n").slice(0, -2).join("\n") + '\n{"type":"event_msg","payload":{"type":"task_started","turn_id":"other-turn"}}\n{"type":"event_msg","payload":{"type":"task_complete","turn_id":"other-turn"}}\n', false],
    ["Codex queue event without conversation input", '{"type":"event_msg","payload":{"type":"task_started","turn_id":"turn-1"}}\n' + JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: longPiece } }) + '\n{"type":"event_msg","payload":{"type":"task_complete","turn_id":"turn-1"}}\n', false],
  ])("integrity: %s", async (_name, suffix, succeeds) => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = () => { w.record.content += suffix; return { status: 200, data: { ok: true } }; };
    const deps = consumptionDeps(w);
    deps.fileExists = () => true;
    deps.readFile = () => longPiece;
    const result = await captureLogs(() => makeCmd(deps).parseAsync([
      "node", "rig", "walk", "dev@rig", "--through", "piece.md", "--json", "--pace", "0ms",
      "--consume-timeout", "5ms", "--consume-poll", "1ms", "--turn-timeout", "5ms",
    ]));
    expect(result.exitCode).toBe(succeeds ? undefined : 1);
    expect(result.logs.some(l => l.includes('"consumptionVerified":true'))).toBe(succeeds);
  });

  it.each([false, true])("caps the polling sleep at the deadline (consumed=%s)", async consumed => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    if (consumed) w.sendBehavior = body => {
      w.record.content = userRec(String(body.text)) + "\n";
      return { status: 200, data: { ok: true } };
    };
    const deps = consumptionDeps(w);
    let elapsed = 0;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => elapsed);
    deps.sleep = async ms => { elapsed += ms; };
    try {
      const result = await captureLogs(() => makeCmd(deps).parseAsync([...walkArgs,
        "--consume-timeout", "5s", "--turn-timeout", "5s", "--consume-poll", "60s"]));
      expect(result.exitCode).toBe(1);
      expect(elapsed).toBe(5000);
    } finally { clock.mockRestore(); }
  });

  it("reports a lost guarded submit response as unconfirmed without retrying", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = (body) => {
      if (body["text"] !== undefined) {
        w.pane = `❯ ${String(body["text"])} `;
        return { status: 200, data: { ok: true } };
      }
      return "throw";
    };
    const { errLogs, exitCode } = await captureLogs(() => makeCmd(consumptionDeps(w)).parseAsync(walkArgs));
    expect(exitCode).toBe(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send" && s.body["submitOnly"] === true)).toHaveLength(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send" && s.body["text"] !== undefined)).toHaveLength(1);
    expect(errLogs.join("\n")).toContain("unconfirmed");
  });

  it.each(["during-send", "between-pieces"])("generation changes %s cannot produce a verified walk", async when => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = b => {
      w.record.content += linkedClaude(String(b.text));
      if (when === "during-send") w.record.generationId = "g2";
      return { status: 200, data: { ok: true } };
    };
    const deps = consumptionDeps(w);
    deps.sleep = async () => { if (when === "between-pieces") w.record.generationId = "g2"; };
    const result = await captureLogs(() => makeCmd(deps).parseAsync([...pacingArgs, "--json"]));
    expect(result.exitCode).toBe(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send")).toHaveLength(1);
    expect(result.logs.some(l => l.includes('"consumptionVerified":true'))).toBe(false);
    if (when === "during-send") expect(result.errLogs.join("\n")).toMatch(/delivery is unconfirmed/i);
  });

  it("PIN W1 — a typed-but-never-consumed piece FAILS LOUD naming the piece; the next piece is never sent [GREEN — consumption verification]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    // send reports ok but the generation record NEVER shows the piece (the coalesced-staged defect).
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(consumptionDeps(w)).parseAsync(walkArgs);
    });
    expect(exitCode).toBe(1);
    const pieceSends = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["text"] !== undefined);
    expect(pieceSends).toHaveLength(1);                       // piece 2 never sent
    expect(errLogs.join("\n")).toMatch(/piece 1\/2/);         // names the piece
    expect(errLogs.join("\n")).toMatch(/consum/i);            // names the failure class
  });

  it("keeps delivery unknown when the send times out and neither record nor pane proves its effect", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [], sendBehavior: () => "throw" };
    const { errLogs, exitCode } = await captureLogs(() => makeCmd(consumptionDeps(w)).parseAsync(walkArgs));
    expect(exitCode).toBe(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send")).toHaveLength(1);
    expect(errLogs.join("\n")).toMatch(/unconfirmed/i);
    expect(errLogs.join("\n")).not.toMatch(/delivery lost/i);
    expect(errLogs.join("\n")).toMatch(/before.*resend/i);
  });

  it("reports a generation change after the guarded Enter without claiming the piece was lost", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = body => {
      if (body["text"] !== undefined) w.pane = `❯ ${String(body["text"]).slice(0, 40)}`;
      else w.record.generationId = "g2";
      return { status: 200, data: { ok: true } };
    };
    const { errLogs, exitCode } = await captureLogs(() => makeCmd(consumptionDeps(w)).parseAsync(walkArgs));
    expect(exitCode).toBe(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send" && s.body["submitOnly"] === true)).toHaveLength(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send" && s.body["text"] !== undefined)).toHaveLength(1);
    expect(errLogs.join("\n")).toMatch(/generation rolled.*unconfirmed/i);
    expect(errLogs.join("\n")).not.toMatch(/never entered|delivery lost/i);
  });

  it("PIN W2 — staged text detected -> exactly ONE submit retry (bare Enter, never a piece re-send), then consumed -> walk proceeds [GREEN — the retry path]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) {
        // The paste stages but the TUI does not accept the Enter: pane shows the piece, record silent.
        w.pane = `❯ ${String(b["text"]).slice(0, 40)}\n  paste again to expand`;
        return { status: 200, data: { ok: true } };
      }
      // The bare-Enter retry (submitOnly): the TUI accepts it — the piece lands in the record.
      w.record.content += userRec(String(b["expectedStagedText"])) + "\n" + closureRec + "\n";
      w.pane = "❯ \n";
      return { status: 200, data: { ok: true, submitOnly: true } };
    };
    // Both pieces stage-then-consume via one retry each.
    const { exitCode } = await captureLogs(async () => {
      await makeCmd(consumptionDeps(w)).parseAsync(walkArgs);
    });
    expect(exitCode).toBeUndefined();
    const pieceSends = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["text"] !== undefined);
    const enterRetries = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["submitOnly"] === true);
    expect(pieceSends.map((s) => (s.body["text"] as string).slice(0, 9))).toEqual(["PIECE ONE", "PIECE TWO"]); // each piece sent ONCE
    expect(enterRetries).toHaveLength(2); // exactly one Enter per staged piece
  });

  // With a lone counted label on screen the daemon refuses the Enter, as for `+N lines`; the CLI must still ask once.
  it("requests one guarded Enter for Claude Code's singular [Pasted text #N +1 line] label and reports the daemon's refusal (#2429)", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) {
        w.pane = "❯ [Pasted text #1 +1 line]";
        return { status: 200, data: { ok: true } };
      }
      return { status: 409, data: { ok: false, reason: "staged_mismatch", inputPhase: "not_reached", sent: false, error: "changed" } };
    };
    const { errLogs, exitCode } = await captureLogs(() => makeCmd(consumptionDeps(w)).parseAsync(walkArgs));
    expect(exitCode).toBe(1);
    expect(w.sends.filter((s) => s.path === "/api/transport/send" && s.body["submitOnly"] === true)).toHaveLength(1);
    expect(errLogs.join("\n")).toMatch(/refused/i);
  });

  it.each([
    [{ reason: "submit_failed", inputPhase: "attempted", error: "reply lost" }, "unconfirmed"],
    [{ reason: "submit_failed", error: "old daemon" }, "unconfirmed"],
    [{ reason: "staged_mismatch", inputPhase: "not_reached", sent: false, error: "changed" }, "refused"],
  ] as const)("classifies a guarded submit error %j as %s", async (failure, wording) => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = (body) => {
      if (body["text"] !== undefined) {
        w.pane = `❯ ${String(body["text"])} `;
        return { status: 200, data: { ok: true } };
      }
      return { status: 500, data: { ok: false, ...failure } };
    };
    const { errLogs, exitCode } = await captureLogs(() => makeCmd(consumptionDeps(w)).parseAsync(walkArgs));
    expect(exitCode).toBe(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send" && s.body["submitOnly"] === true)).toHaveLength(1);
    expect(w.sends.filter(s => s.path === "/api/transport/send" && s.body["text"] !== undefined)).toHaveLength(1);
    expect(errLogs.join("\n")).toContain(wording);
    expect(errLogs.join("\n")).not.toMatch(/typed but not consumed/i);
    if (wording === "unconfirmed") expect(errLogs.join("\n")).not.toMatch(/was refused/i);
  });

  it("PIN W3 — a client timeout with server-side completion reconciles BY EFFECT: no re-send, walk proceeds [GREEN — reconcile-by-effect]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) {
        // Server completed the send+submit; the client never saw the response.
        w.record.content += userRec(String(b["text"])) + "\n" + closureRec + "\n";
        return "throw";
      }
      return { status: 200, data: { ok: true } };
    };
    const { exitCode } = await captureLogs(async () => {
      await makeCmd(consumptionDeps(w)).parseAsync(walkArgs);
    });
    expect(exitCode).toBeUndefined(); // both pieces reconciled by effect
    const pieceSends = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["text"] !== undefined);
    expect(pieceSends).toHaveLength(2); // one transport attempt per piece — never a blind re-send
  });

  it("PIN W4 — no generation record for the seat -> pieces still deliver, with a NAMED per-walk advisory that consumption is unverified [GREEN — the advisory]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    const deps = consumptionDeps(w);
    const inner = (deps.clientFactory as unknown as () => { get: (p: string) => Promise<unknown>; post: (p: string, b: unknown) => Promise<unknown> })();
    (deps as { clientFactory: unknown }).clientFactory = () => ({
      get: async (path: string) => path.includes("/generation-record")
        ? { status: 409, data: { error: "unsupported_runtime", message: "no generation record for this seat" } }
        : inner.get(path),
      post: async (path: string, body: unknown) => inner.post(path, body),
    });
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(deps).parseAsync(walkArgs);
    });
    expect(exitCode).toBeUndefined();
    const pieceSends = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["text"] !== undefined);
    expect(pieceSends).toHaveLength(2); // legacy delivery preserved
    expect(errLogs.join("\n")).toMatch(/consumption unverified/i); // named, never silent
  });

  // ROUND-2 (r2 R1 HIGH-2, row 66e74676, CLI half): on a token-configured daemon the verified
  // path must WORK — every walk transport/record call carries the terminal auth headers (the
  // same chokepoint `rig capture` uses), instead of silently degrading or 401ing.
  // TURN-PACING (desk BLOCKING row 2ff16fa1): a piece sent while the seat is still PROCESSING the
  // prior piece's turn gets QUEUED by the runtime (enqueue/attachment) and never becomes a distinct
  // user turn — consumption verification cannot save it. Walk must WAIT for the prior turn's
  // CLOSURE (the system/turn_duration record, the capture atom's boundary) before the next send.
  it("PACING-A — piece 2 is NEVER sent while piece 1's turn is open; closure-wait timeout fails loud naming the piece [GREEN — the turn gate]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    // Piece 1 consumes as a distinct user turn but the turn NEVER closes (no turn_duration).
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) { w.record.content += userRec(String(b["text"])) + "\n"; return { status: 200, data: { ok: true } }; }
      return { status: 200, data: { ok: true } };
    };
    const { errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(consumptionDeps(w)).parseAsync(pacingArgs);
    });
    expect(exitCode).toBe(1);
    const pieceSends = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["text"] !== undefined);
    expect(pieceSends).toHaveLength(1);                    // piece 2 never sent into an open turn
    expect(errLogs.join("\n")).toMatch(/piece 1\/2/);      // names the piece
    expect(errLogs.join("\n")).toMatch(/turn/i);           // names the failure class (closure wait)
  });

  it("PACING-B — piece 2 goes only AFTER piece 1's turn closure is visible in the record [GREEN — the turn gate]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    let closureServedBeforePiece2 = false;
    let piece1Consumed = false;
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) {
        if (!piece1Consumed) {
          piece1Consumed = true;
          w.record.content += userRec(String(b["text"])) + "\n";
          // The turn closes THREE reads later (assistant work then turn_duration) — the reader
          // below appends it lazily; here we only record the send.
        } else {
          closureServedBeforePiece2 = w.record.content.includes("turn_duration");
          w.record.content += userRec(String(b["text"])) + "\n" + closureRec + "\n";
        }
        return { status: 200, data: { ok: true } };
      }
      return { status: 200, data: { ok: true } };
    };
    // Lazy closure: after piece 1's user record exists, the next generation-record read appends
    // the assistant turn + closure (the seat finished reading the piece).
    const baseDeps = consumptionDeps(w);
    const inner = (baseDeps.clientFactory as unknown as () => { get: (p: string) => Promise<unknown>; post: (p: string, b: unknown) => Promise<unknown> })();
    (baseDeps as { clientFactory: unknown }).clientFactory = () => ({
      get: async (path: string) => {
        const out = await inner.get(path);
        if (piece1Consumed && !w.record.content.includes("turn_duration")) {
          w.record.content += closureRec + "\n";
        }
        return out;
      },
      post: async (path: string, body: unknown) => inner.post(path, body),
    });
    const { exitCode } = await captureLogs(async () => {
      await makeCmd(baseDeps).parseAsync(pacingArgs);
    });
    expect(exitCode).toBeUndefined();
    const pieceSends = w.sends.filter((s) => s.path === "/api/transport/send" && s.body["text"] !== undefined);
    expect(pieceSends).toHaveLength(2);
    expect(closureServedBeforePiece2).toBe(true); // the gate held: closure BEFORE the second send
  });

  // FINAL-PIECE CLOSURE (r2 turn-pacing NOT-CLEAR, row b268b89b): the gate must be N-of-N. The
  // last piece's open turn is exactly where rerun 4's seat-issued GET would be queued.
  it("PACING-C — the FINAL piece consumed but never closed fails loud naming it; no success summary [GREEN — N-of-N closure]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    let firstPiece = true;
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) {
        // piece 1: consumed AND closed; piece 2 (final): consumed, turn never closes.
        w.record.content += userRec(String(b["text"])) + "\n" + (firstPiece ? closureRec + "\n" : "");
        firstPiece = false;
        return { status: 200, data: { ok: true } };
      }
      return { status: 200, data: { ok: true } };
    };
    const { logs, errLogs, exitCode } = await captureLogs(async () => {
      await makeCmd(consumptionDeps(w)).parseAsync(pacingArgs);
    });
    expect(exitCode).toBe(1);
    expect(errLogs.join("\n")).toMatch(/piece 2\/2/);          // names the FINAL piece
    expect(errLogs.join("\n")).toMatch(/turn/i);
    expect(logs.join("\n")).not.toMatch(/Walked dev@rig/);      // no success summary
  });

  it("PACING-D — the final piece consumed and then closed succeeds (the N-of-N gate's positive)", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) { w.record.content += userRec(String(b["text"])) + "\n" + closureRec + "\n"; return { status: 200, data: { ok: true } }; }
      return { status: 200, data: { ok: true } };
    };
    const { exitCode } = await captureLogs(async () => {
      await makeCmd(consumptionDeps(w)).parseAsync(pacingArgs);
    });
    expect(exitCode).toBeUndefined();
  });

  it("R2 HIGH-2 CLI — every generation-record read and transport send/capture carries the terminal auth headers option [GREEN — walk passes terminalAuthHeaders]", async () => {
    const w: ScriptedWorld = { record: { generationId: "g1", content: "" }, pane: "", sends: [], gets: [] };
    const authedCalls: Array<{ kind: string; hasHeaders: boolean }> = [];
    const base = consumptionDeps(w);
    const inner = (base.clientFactory as unknown as () => { get: (p: string) => Promise<unknown>; post: (p: string, b: unknown) => Promise<unknown> })();
    (base as { clientFactory: unknown }).clientFactory = () => ({
      get: async (path: string, opts?: { headers?: Record<string, string> }) => {
        if (path.includes("/generation-record")) authedCalls.push({ kind: "record-get", hasHeaders: opts?.headers !== undefined });
        return inner.get(path);
      },
      post: async (path: string, body: unknown, opts?: { headers?: Record<string, string> }) => {
        if (path.startsWith("/api/transport/")) authedCalls.push({ kind: path.slice(15), hasHeaders: opts?.headers !== undefined });
        return inner.post(path, body);
      },
    });
    w.sendBehavior = (b) => {
      if (b["text"] !== undefined) { w.record.content += userRec(String(b["text"])) + "\n" + closureRec + "\n"; return { status: 200, data: { ok: true } }; }
      return { status: 200, data: { ok: true } };
    };
    await captureLogs(async () => {
      await makeCmd(base).parseAsync(walkArgs);
    });
    expect(authedCalls.length).toBeGreaterThan(0);
    const bare = authedCalls.filter((c) => !c.hasHeaders);
    expect(bare).toEqual([]); // every transport/record call goes through the auth chokepoint
  });
});
