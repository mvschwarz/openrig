// #14: a typed message to a Claude seat could read sent while its Enter never reached Claude, leaving OpenRig's paste in the
// input box, where transport.draft_delivery refuse then took it for a person's draft and refused every later send. A send
// now counts as taken on Claude's own UserPromptSubmit report (#4096's watch); without one, OpenRig's own text still in
// the box gets the guarded Enter again, and the next send recognizes a leftover of its own and submits it first.
// A Codex seat gets the same (#14 on Codex): its box is read with Codex's reader, and its report is its openrig-core
// hooks' UserPromptSubmit when they run. Before, the next message was pasted onto the leftover and both reached Codex as
// one turn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, type SendOpts } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { DeliveryGuardError, SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";

const SEAT = "dev-impl@my-rig";
const UNSETTLED_WARNING = "OpenRig's earlier message to 'dev-impl@my-rig' may still be in its input box, unsubmitted (OpenRig couldn't confirm it was submitted, and the box couldn't be read): this message may have joined it.";
// Codex 0.171.0's footer in an 80-column pane with no client attached (captured on a TEST lane): the status line wraps.
const CODEX_0171_STATUS = "  gpt-5.1-codex default · ~/project · OpenRig-generated identity context (not a\n  project task): d…";
const CODEX_0171_HINT_EMPTY = "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view";
const CODEX_0171_HINT_TYPED = "                                                       ⚠ 1 warning · f2 to view";
// A seven-line message in OpenRig's envelope, as the #14 reports sent: Claude draws it as one collapsed label.
const ENVELOPE = ["From: dev-lead@my-rig", "To: dev-impl@my-rig", "---", "line one of the message", "line two", "line three",
  "Reply with the single word DELTA.", "---", "↩ Reply: rig send dev-lead@my-rig \"...\""].join("\n");
// Claude Code 2.1.316's permission dialog, drawn in place of the input box (as in claude-dialog-before-enter.test.ts).
const PERMISSION_PROMPT = (JSON.parse(readFileSync(new URL("./fixtures/claude-permission-auto-mode.json", import.meta.url), "utf8")) as
  Record<string, string>)["2.1.316"]!;
// A later send takes OpenRig's own leftover only from its text drawn in full, never from a collapsed label: Claude draws a
// one-line message in full, and Codex draws the envelope in full. The cells where the next send submits a leftover use these.
const SHORT = "Reply with the single word GAMMA.";
const drawnInFull = (runtime: string) => runtime === "codex" ? ENVELOPE : SHORT;

type Seat = {
  runtime?: string;
  /** How many of the next Enters tmux takes but Claude never gets (a lost Enter). */
  lost?: number;
  /** Claude reports UserPromptSubmit when it takes a prompt (OpenRig's activity hooks run). */
  reports?: boolean;
  /** Another of the seat's hooks arrives at each Enter, so its hooks are known to run. */
  otherHook?: boolean;
  /** A person's own text already in the input box. */
  draft?: string;
  /** When a writable tmux client was last active (epoch ms), or null when none is attached. */
  clientActivity?: () => number | null;
  /** How many of the next Enters fail as a killed tmux client's does (nothing submitted). */
  failedEnters?: number;
  /** The transport's clock, when a test needs to place a person's activity between its reads. */
  now?: () => Date;
};

describe("a typed message to a Claude seat counts as taken on Claude's own report (#14)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  function seat({ runtime = "claude-code", lost = 0, reports = true, otherHook = false, draft = "", clientActivity = () => null,
    failedEnters = 0, now }: Seat = {}) {
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime });
    const session = sessionRegistry.registerSession(node.id, SEAT);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: SEAT });
    const hook = (rawEvent: string) => eventBus.emit({ type: "agent.activity", rigId: rig.id, nodeId: node.id, sessionName: SEAT, runtime,
      activity: { state: "running", reason: rawEvent, evidenceSource: "runtime_hook", sampledAt: new Date().toISOString(), eventAt: new Date().toISOString(), rawEvent } } as never);
    const state = { composer: draft, lost, pastes: 0, label: "", failedEnters };
    const submitted: string[] = [];
    const calls: string[] = [];
    // What happens at the seat meanwhile: a caller giving up, or a person at its terminal.
    const at: { capture?: (lines: number | undefined) => void; enter?: () => void; adapterCheck?: () => Promise<void> } = {};
    // Claude 2.1.330 draws a multi-line paste as `[Pasted text #N +M lines]`, M the paste's newline count.
    const drawn = () => state.label || state.composer;
    // Codex draws the input itself, its first row after `› ` and later rows indented two columns, or its placeholder.
    const codexRows = () => state.composer ? state.composer.split("\n").map((row, i) => (i ? "  " : "› ") + row) : ["› Ask Codex to do anything"];
    const tmux = {
      hasSession: async () => true,
      probeSession: async () => ({ state: "present" as const }),
      listPanes: async () => [],
      getPaneCommand: async () => null,
      getPanePid: async () => null,
      isPaneInMode: async () => false,
      cancelPaneMode: async () => ({ ok: true as const }),
      lastClientActivity: async () => clientActivity(),
      sendText: vi.fn(async (_target: string, text: string) => {
        calls.push(`paste:${text.split("\n")[0]}`);
        state.composer += text;
        state.pastes++;
        state.label = runtime !== "codex" && text.includes("\n") && !draft ? `[Pasted text #${state.pastes} +${text.split("\n").length - 1} lines]` : "";
        return { ok: true as const };
      }),
      // As TmuxAdapter.sendKeys runs: its awaited checks (the pane read, a caller's beforeKeys, the guard's input read),
      // then the caller's synchronous beforeInput, then the write; a throw there writes nothing and comes back as a result.
      sendKeys: vi.fn(async (_target: string, keys: string[], beforeInput?: () => void) => {
        expect(keys).toEqual(["Enter"]);
        await at.adapterCheck?.();
        try { beforeInput?.(); } catch (error) { return { ok: false as const, code: (error as { code?: string }).code, message: String((error as Error).message) }; }
        if (state.failedEnters > 0) {
          state.failedEnters--;
          calls.push("enter-failed");
          return { ok: false as const, code: "unknown", message: "tmux did not answer within 30 s and its client was ended" };
        }
        calls.push("enter");
        at.enter?.();
        if (otherHook) hook("Notification");
        if (state.lost > 0) { state.lost--; return { ok: true as const }; }
        if (state.composer) {
          submitted.push(state.composer);
          state.composer = ""; state.label = "";
          if (reports) hook("UserPromptSubmit");
        }
        return { ok: true as const };
      }),
      // The box row is row 2, with the cursor after what it draws, as the draft reader reads a Claude frame. A Codex seat
      // draws Codex 0.171's frame in an 80-column pane: the input's rows, a blank row, and the default status line (model,
      // folder, thread name) wrapped onto two rows above the hint row, as an unattached seat's pane shows it.
      capturePaneContent: vi.fn(async (_target: string, lines?: number) => {
        at.capture?.(lines);
        if (runtime === "codex") return `• Previous turn\n\n${codexRows().join("\n")}\n\n${CODEX_0171_STATUS}\n${state.composer ? CODEX_0171_HINT_TYPED : CODEX_0171_HINT_EMPTY}\n`;
        return `● Previous turn\n${"─".repeat(40)}\n❯ ${drawn()}\n${"─".repeat(40)}\n  ⏵⏵ accept edits on (shift+tab to cycle)\n`;
      }),
      getPaneCursorPosition: async () => runtime === "codex"
        ? { x: 2 + (state.composer ? codexRows().at(-1)!.length - 2 : 0), y: 2 + codexRows().length - 1, width: 80, height: 24 }
        : { x: 2 + drawn().length, y: 2, width: 100000, height: 60 },
    } as unknown as TmuxAdapter;
    // One transport, as the daemon has: what it remembers of its own leftover lasts from one send to the next.
    const setting: { deliver?: boolean } = {};
    const slept: number[] = [];
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, eventBus, sleep: async (ms) => { slept.push(ms); },
      deliverOverDraft: () => setting.deliver ?? true, ...(now ? { now } : {}) });
    return { transport, setting, tmux, submitted, calls, state, hook, at, slept: () => slept.reduce((a, b) => a + b, 0) };
  }
  const send = (s: ReturnType<typeof seat>, text: string, opts?: SendOpts, deliverOverDraft?: () => boolean) => {
    s.setting.deliver = deliverOverDraft?.();
    return s.transport.send(SEAT, text, opts);
  };
  // This frame's footer reads idle, so a leftover is found by the input-box reader. Some frames read as a draft at the
  // prompt instead, the readiness check's own path for submitting a leftover first; this makes the next sends read so.
  const draftAtPrompt = (s: ReturnType<typeof seat>) => vi.spyOn(s.transport as never as { classifySendReadiness: () => Promise<unknown> },
    "classifySendReadiness").mockResolvedValue({ state: "needs_input", reason: "prompt_draft", evidenceSource: "pane_heuristic",
      sampledAt: new Date().toISOString(), evidence: "a draft at the prompt", fallback: true });

  it("a lost Enter on OpenRig's collapsed paste gets one more Enter, and Claude's report confirms it", async () => {
    const s = seat({ lost: 1 });
    const result = await send(s, ENVELOPE);
    expect(s.calls).toEqual(["paste:From: dev-lead@my-rig", "enter", "enter"]);
    expect(s.submitted).toEqual([ENVELOPE]);
    expect(result).toMatchObject({ ok: true, submission: "reported", verified: true, outcome: "delivered" });
    expect(result.warning).toContain("The first Enter didn't reach 'dev-impl@my-rig'; OpenRig pressed Enter again on its own message, and Claude reported taking it.");
  });

  it("a lost Enter on a short message drawn in full gets the same one more Enter", async () => {
    const s = seat({ lost: 1 });
    const result = await send(s, "hello there");
    expect(s.calls).toEqual(["paste:hello there", "enter", "enter"]);
    expect(s.submitted).toEqual(["hello there"]);
    expect(result).toMatchObject({ ok: true, submission: "reported" });
  });

  it("a message Claude takes at once is confirmed by its report alone: one Enter, and the box is never read for it", async () => {
    const s = seat();
    const result = await send(s, ENVELOPE);
    expect(s.calls).toEqual(["paste:From: dev-lead@my-rig", "enter"]);
    expect(result).toMatchObject({ ok: true, submission: "reported", verified: true, outcome: "delivered" });
    expect(result.warning ?? "").not.toContain("Enter");
    expect((s.tmux.capturePaneContent as ReturnType<typeof vi.fn>).mock.calls.filter(([, lines]) => lines === 200)).toHaveLength(0);
  });

  it("an Enter lost every time stops after two more, says the message is still in the box, and is never typed again", async () => {
    const s = seat({ lost: 99 });
    const result = await send(s, ENVELOPE);
    expect(s.calls).toEqual(["paste:From: dev-lead@my-rig", "enter", "enter", "enter"]);
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed" });
    expect(result.warning).toContain("OpenRig couldn't confirm 'dev-impl@my-rig' took this message: the message is still in its input box, unsent");
    // It shows only as its collapsed label, which a later send never takes for OpenRig's: no promise that one will submit it.
    expect(result.warning).toContain("It shows only as a collapsed paste label, which a later send can't tell from a person's own paste, so OpenRig won't submit it by itself: press Enter in that pane.");
    expect(result.warning).not.toContain("The next message OpenRig types to this seat submits it first");
  });

  it("under transport.draft_delivery refuse, the next send submits OpenRig's own leftover first, then delivers", async () => {
    const s = seat({ lost: 3 });
    const first = await send(s, SHORT, undefined, () => false);
    expect(first).toMatchObject({ submission: "unconfirmed" });
    expect(first.warning).toContain("The next message OpenRig types to this seat submits it first");
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(s.submitted).toEqual([SHORT, "Reply with the single word EPSILON."]);
    expect(s.calls.slice(4)).toEqual(["enter", "paste:Reply with the single word EPSILON.", "enter"]);
    expect(second).toMatchObject({ ok: true, ownPasteSubmitted: true, submission: "reported" });
    expect(second.warning).toContain("OpenRig first submitted its own earlier message");
  });

  it("in the default deliver mode, OpenRig's own leftover is submitted first rather than joined", async () => {
    const s = seat({ lost: 3 });
    await send(s, SHORT, undefined, () => true);
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([SHORT, "Reply with the single word EPSILON."]);
    expect(second).toMatchObject({ ok: true, ownPasteSubmitted: true });
    expect(second.warning ?? "").not.toContain("transport.draft_delivery is deliver");
  });

  // A seat's startup text left staged in the box is OpenRig's until a reading settles whether it's still there: a first
  // read of the box that fails doesn't drop it, so a later send still submits it on its own, never joined to the new message.
  it("startup text left staged stays OpenRig's through a box read that fails, and is submitted on its own", async () => {
    const s = seat();
    const STARTUP = "OpenRig startup text for this seat.";
    const nodeId = (db.prepare("SELECT node_id FROM sessions WHERE session_name = ?").get(SEAT) as { node_id: string }).node_id;
    s.state.composer = STARTUP;
    s.transport.noteStartupInput(nodeId, STARTUP, Date.now() - 1_000, true);
    let failed = false;
    s.at.capture = (lines) => { if (lines === 200 && !failed) { failed = true; throw new Error("the pane couldn't be read"); } };
    await send(s, SHORT, undefined, () => true);
    // A send the failed read ended before its paste may be tried again once; then both arrive, each on its own.
    if (!s.submitted.includes(SHORT)) await send(s, SHORT, undefined, () => true);
    expect(failed).toBe(true);
    expect(s.submitted).toEqual([STARTUP, SHORT]);
  });

  // A verified send compares the pane before and after its paste. OpenRig's own earlier text, submitted by the recovery
  // first, is in the pane after the baseline the send first read, so the baseline is read again before the paste.
  // After the late recovery submits OpenRig's own earlier text, the box is read again: a message whose Enter then fails is
  // recorded as OpenRig's leftover from that reading, so the next send submits it on its own rather than treating it as a draft.
  it("after the late recovery submits OpenRig's earlier text, a message whose Enter fails is still recorded as OpenRig's", async () => {
    const s = seat();
    const STARTUP = "OpenRig startup text for this seat.";
    const nodeId = (db.prepare("SELECT node_id FROM sessions WHERE session_name = ?").get(SEAT) as { node_id: string }).node_id;
    s.state.composer = STARTUP;
    s.transport.noteStartupInput(nodeId, STARTUP, Date.now() - 1_000, true);
    // The box reads unknown before the recovery (a frame the reader can't classify), then normally.
    const real = s.transport as never as { captureInputBox: (...a: unknown[]) => Promise<{ status: string; confidence: string }> };
    const original = real.captureInputBox.bind(real);
    let firstRead = true;
    vi.spyOn(real, "captureInputBox").mockImplementation(async (...args: unknown[]) => {
      if (firstRead) { firstRead = false; return { status: "unknown", confidence: "unknown", cursor: null, input: null, suggestion: null, evidence: [], hint: "" } as never; }
      return original(...args);
    });
    // The recovery's Enter lands; this message's Enter then fails (tmux doesn't answer it).
    s.at.enter = () => { s.state.failedEnters = 1; s.at.enter = undefined; };
    const first = await send(s, SHORT, undefined, () => true);
    expect(first.ok).toBe(false);
    expect(s.submitted).toEqual([STARTUP]);
    // The next send finds SHORT recorded as OpenRig's and submits it on its own, then its own message.
    await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([STARTUP, SHORT, "Reply with the single word EPSILON."]);
  });

  it("a verified send reads its baseline again after submitting OpenRig's own earlier text, before its paste", async () => {
    const s = seat({ lost: 3 });
    await send(s, SHORT, undefined, () => true);
    const order: string[] = [];
    s.at.capture = (lines) => { if (lines === 30) order.push("baseline"); };
    s.at.enter = () => order.push("enter");
    const pasted = s.tmux.sendText as unknown as { mock: { calls: unknown[] } };
    const before = pasted.mock.calls.length;
    vi.mocked(s.tmux.sendText).mockImplementationOnce(async (_t: string, text: string) => { order.push("paste"); s.state.composer += text; return { ok: true as const }; });
    await send(s, "Reply with the single word EPSILON.", { verify: true }, () => true);
    expect(pasted.mock.calls.length).toBeGreaterThan(before);
    const firstEnter = order.indexOf("enter"), paste = order.indexOf("paste");
    expect(firstEnter).toBeGreaterThanOrEqual(0);
    expect(order.slice(firstEnter, paste)).toContain("baseline");
  });

  it("a person's draft under refuse is still refused, with nothing typed, and the refusal says it may be OpenRig's message", async () => {
    const s = seat({ draft: "I am still typing a message" });
    const result = await send(s, "hello", undefined, () => false);
    expect(result).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(result.error).toContain("is at an interactive prompt (prompt_draft)");
    expect(result.error).toContain("If it's OpenRig's own earlier message");
    expect(result.error).toContain("rig capture dev-impl@my-rig");
    expect(s.calls).toEqual([]);
  });

  it("a message joined to a person's draft whose submission is unconfirmed calls only the joining normal, and points at the delivery result", async () => {
    const s = seat({ draft: "I am still typing a message", reports: false, otherHook: true });
    const result = await send(s, "hello", undefined, () => true);
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed" });
    expect(result.warning).toContain("OpenRig couldn't confirm");
    expect(result.warning).toContain("transport.draft_delivery is deliver");
    expect(result.warning).not.toContain("nothing needs fixing");
    expect(result.warning).not.toContain("both were sent together");
    expect(result.warning).toContain("the joining needs no fixing or follow-up");
    expect(result.warning).toContain("Check the delivery result");
  });

  it("a collapsed label with a terminal client active since the paste isn't taken for OpenRig's: no more Enter", async () => {
    const s = seat({ lost: 1, otherHook: true, clientActivity: () => Date.now() + 5_000 });
    const result = await send(s, ENVELOPE);
    expect(s.calls).toEqual(["paste:From: dev-lead@my-rig", "enter"]);
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed", outcome: "rendered-unconfirmed" });
    expect(result.warning).toContain("its input box shows something other than this message");
  });

  it("a seat whose hooks report nothing still gets one more Enter on its staged text, and an empty box reads as before", async () => {
    const lostOnce = seat({ lost: 1, reports: false });
    const retried = await send(lostOnce, "hello there");
    expect(lostOnce.calls).toEqual(["paste:hello there", "enter", "enter"]);
    expect(retried.submission).toBeUndefined();
    expect(retried.warning).toContain("its input box now reads empty");
  });

  it("an empty box on a hookless seat keeps today's result, after one short look and no wait for a report", async () => {
    const s = seat({ reports: false });
    const result = await send(s, "hello there");
    expect(s.calls).toEqual(["paste:hello there", "enter"]);
    expect(result).toMatchObject({ ok: true });
    expect(result.submission).toBeUndefined();
    expect(result.outcome).toBeUndefined();
    // The send's own 200 ms before Enter, then the 200 ms look: never the report waits.
    expect(s.slept()).toBeLessThanOrEqual(400);
  });

  it("a message Claude takes at once adds no wait to the send", async () => {
    const s = seat();
    await send(s, "hello there");
    expect(s.slept()).toBeLessThanOrEqual(200);
  });

  it("an empty box with no report from a seat whose hooks run reads unconfirmed, with nothing sent again", async () => {
    const s = seat({ reports: false, otherHook: true });
    const result = await send(s, "hello there");
    expect(s.calls).toEqual(["paste:hello there", "enter"]);
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed", submissionStaged: false, verified: false, outcome: "rendered-unconfirmed" });
    expect(result.warning).toContain("its input box reads empty, but Claude didn't report taking it");
  });

  it("a verified send (a queue wake) confirmed by the report after one more Enter reads verified", async () => {
    const s = seat({ lost: 1 });
    const result = await send(s, ENVELOPE, { verify: true });
    expect(s.calls.filter((call) => call === "enter")).toHaveLength(2);
    expect(result).toMatchObject({ ok: true, verified: true, outcome: "delivered", submission: "reported" });
  });

  // Before #14 on Codex: "a Codex seat is unchanged: one Enter, no confirmation". It now has the same confirmation.
  it("Codex: a lost Enter on OpenRig's message gets one more Enter, and Codex's report confirms it", async () => {
    const s = seat({ runtime: "codex", lost: 1 });
    const result = await send(s, ENVELOPE);
    expect(s.calls).toEqual(["paste:From: dev-lead@my-rig", "enter", "enter"]);
    expect(s.submitted).toEqual([ENVELOPE]);
    expect(result).toMatchObject({ ok: true, submission: "reported", verified: true, outcome: "delivered" });
  });

  it("Codex: under transport.draft_delivery refuse, the next send submits OpenRig's own leftover first, then delivers, as two turns", async () => {
    const s = seat({ runtime: "codex", lost: 3 });
    expect(await send(s, ENVELOPE, undefined, () => false)).toMatchObject({ submission: "unconfirmed" });
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(s.submitted).toEqual([ENVELOPE, "Reply with the single word EPSILON."]);
    expect(second).toMatchObject({ ok: true, ownPasteSubmitted: true, submission: "reported" });
    expect(second.warning).toContain("OpenRig first submitted its own earlier message");
  });

  it("Codex: in the default deliver mode, OpenRig's own leftover is submitted first rather than joined", async () => {
    const s = seat({ runtime: "codex", lost: 3 });
    await send(s, ENVELOPE, undefined, () => true);
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([ENVELOPE, "Reply with the single word EPSILON."]);
    expect(second).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it("Codex: a person's draft under refuse is still refused, with nothing typed", async () => {
    const s = seat({ runtime: "codex", draft: "I am still typing a message" });
    const result = await send(s, "hello", undefined, () => false);
    expect(result).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(s.calls).toEqual([]);
  });

  it("Codex: OpenRig's own text with a terminal client active since the paste isn't taken for OpenRig's: no more Enter", async () => {
    const s = seat({ runtime: "codex", lost: 1, reports: false, clientActivity: () => Date.now() + 5_000 });
    const result = await send(s, "hello there");
    expect(s.calls).toEqual(["paste:hello there", "enter"]);
    expect(s.submitted).toEqual([]);
    expect(result.submission).not.toBe("reported");
  });

  it("Codex: a report from an earlier queued message never confirms a message still in the box", async () => {
    // Codex reports UserPromptSubmit when it submits queued input, so an earlier message's report can arrive just as this
    // message's Enter is lost. Before, that report confirmed this message, and its leftover was forgotten.
    const s = seat({ runtime: "codex", lost: 3 });
    let earlier = true;
    s.at.enter = () => { if (earlier) { earlier = false; s.hook("UserPromptSubmit"); } };
    const result = await send(s, ENVELOPE);
    expect(s.calls).toEqual(["paste:From: dev-lead@my-rig", "enter", "enter", "enter"]);
    expect(s.submitted).toEqual([]);
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed", verified: false });
    expect(result.warning).toContain("the message is still in its input box, unsent");
    const second = await send(s, "Reply with the single word EPSILON.");
    expect(s.submitted).toEqual([ENVELOPE, "Reply with the single word EPSILON."]);
    expect(second).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it("Codex: a seat whose hooks report nothing still gets one more Enter on its staged text", async () => {
    const s = seat({ runtime: "codex", lost: 1, reports: false });
    await send(s, "hello there");
    expect(s.calls).toEqual(["paste:hello there", "enter", "enter"]);
    expect(s.submitted).toEqual(["hello there"]);
  });
  // A paste whose Enter failed (its tmux client ended at the deadline), or whose own write was unconfirmed and landed
  // anyway, is OpenRig's own text in the box: the next send submits it on its own first, never joined to the next ask.
  it.each([
    ["an Enter that failed", { failedEnters: 1 }],
  ] as const)("after %s, the next send submits OpenRig's earlier message on its own first", async (_label, failure) => {
    const s = seat(failure);
    const first = await send(s, "check 1: reply pong1v4");
    expect(first).toMatchObject({ ok: false });
    expect(s.submitted).toEqual([]);
    const second = await send(s, "check 2: reply pong2v4");
    expect(s.submitted).toEqual(["check 1: reply pong1v4", "check 2: reply pong2v4"]);
    expect(second).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it("a lost Enter while submitting OpenRig's leftover uses the same confirmation and bounded retries", async () => {
    const s = seat({ lost: 4 });
    expect(await send(s, SHORT, undefined, () => false)).toMatchObject({ submission: "unconfirmed" });
    const second = await send(s, "Reply with RECOVERY.", undefined, () => false);
    expect(second).toMatchObject({ ok: true, submission: "reported", ownPasteSubmitted: true });
    expect(s.submitted).toEqual([SHORT, "Reply with RECOVERY."]);
    expect(s.state.pastes).toBe(2);
  });

  it("an unconfirmed recovery keeps OpenRig's leftover attributed for the following send", async () => {
    const s = seat({ lost: 6 });
    await send(s, SHORT, undefined, () => false);
    expect(await send(s, "Not yet typed.", undefined, () => false)).toMatchObject({ ok: false, sent: false });
    expect(s.submitted).toEqual([]);
    const third = await send(s, "Reply with RECOVERED.", undefined, () => false);
    expect(third).toMatchObject({ ok: true, submission: "reported", ownPasteSubmitted: true });
    expect(s.submitted).toEqual([SHORT, "Reply with RECOVERED."]);
    expect(s.state.pastes).toBe(2);
  });

  it("a send that preserves the input box never submits OpenRig's leftover: it refuses before any key, as before, and the leftover stays OpenRig's", async () => {
    const s = seat({ lost: 3 });
    expect(await send(s, SHORT)).toMatchObject({ submission: "unconfirmed" });
    const readiness = draftAtPrompt(s);
    const held = await send(s, "Managed input.", { preserveInput: true });
    expect(s.calls.slice(4)).toEqual([]);
    expect(s.submitted).toEqual([]);
    expect(held).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(await send(s, "Reply with AFTER.")).toMatchObject({ ok: true, ownPasteSubmitted: true });
    expect(s.submitted).toEqual([SHORT, "Reply with AFTER."]);
    readiness.mockRestore();
  });

  for (const path of ["the input-box read", "the readiness check"] as const) {
    it(`a caller that cancels while OpenRig reads its leftover (${path}) gets no Enter on it: the send ends cancelled, and the leftover stays OpenRig's`, async () => {
      const s = seat({ lost: 3 });
      await send(s, SHORT);
      const readiness = path === "the readiness check" ? draftAtPrompt(s) : null;
      const caller = new AbortController();
      s.at.capture = (lines) => { if (lines === 200) caller.abort(); };
      const cancelled = await send(s, "Reply with LATER.", { signal: caller.signal });
      expect(s.calls.slice(4)).toEqual([]);
      expect(cancelled).toMatchObject({ ok: false, reason: "caller_cancelled", sent: false, inputPhase: "not_reached" });
      s.at.capture = undefined;
      readiness?.mockRestore();
      expect(await send(s, "Reply with AFTER.")).toMatchObject({ ok: true, ownPasteSubmitted: true });
      expect(s.submitted).toEqual([SHORT, "Reply with AFTER."]);
    });
  }

  it("a caller that cancels just after OpenRig's leftover went in is told so: this message isn't typed, and the result says the earlier one was submitted", async () => {
    const s = seat({ lost: 3 });
    await send(s, SHORT);
    const caller = new AbortController();
    s.at.enter = () => caller.abort();
    const cancelled = await send(s, "Reply with LATER.", { signal: caller.signal });
    expect(s.calls.slice(4)).toEqual(["enter"]);
    expect(s.submitted).toEqual([SHORT]);
    expect(cancelled).toMatchObject({ ok: false, reason: "caller_cancelled", sent: false, ownPasteSubmitted: true });
    expect(cancelled.error).toContain("OpenRig had already submitted its own earlier message");
    expect(cancelled.error).not.toContain("Nothing was typed");
  });

  it("a cancel that lands while the adapter still checks before the leftover's Enter writes nothing, and the leftover stays OpenRig's", async () => {
    const s = seat({ lost: 3 });
    await send(s, SHORT);
    const caller = new AbortController();
    // Past the transport's own read of the cancellation, inside the adapter's awaited checks: the caller cancels there.
    s.at.adapterCheck = async () => { caller.abort(); };
    const cancelled = await send(s, "Reply with LATER.", { signal: caller.signal });
    expect(s.calls.slice(4)).toEqual([]);
    expect(cancelled).toMatchObject({ ok: false, reason: "caller_cancelled", sent: false, inputPhase: "not_reached" });
    expect(cancelled.error).toContain("before any input started");
    s.at.adapterCheck = undefined;
    expect(await send(s, "Reply with AFTER.")).toMatchObject({ ok: true, ownPasteSubmitted: true });
    expect(s.submitted).toEqual([SHORT, "Reply with AFTER."]);
  });

  it("a cancel after the leftover's first Enter stops its retries, and the result says Enter was pressed without confirmation", async () => {
    const s = seat({ lost: 3 });
    await send(s, SHORT);
    s.state.lost = 1; // the leftover's own Enter is lost too
    const caller = new AbortController();
    s.at.enter = () => caller.abort();
    const cancelled = await send(s, "Reply with LATER.", { signal: caller.signal });
    expect(s.calls.slice(4)).toEqual(["enter"]);
    expect(s.submitted).toEqual([]);
    expect(cancelled).toMatchObject({ ok: false, reason: "caller_cancelled", sent: false });
    expect(cancelled.ownPasteSubmitted).toBeUndefined();
    expect(cancelled.error).toContain("OpenRig pressed Enter on its own earlier message, which was still in the seat's input box; whether the seat took it is unconfirmed");
    expect(cancelled.error).not.toContain("before any input started");
  });

  it("OpenRig's own text drawn in full, with a terminal client active since the paste, isn't taken for OpenRig's: no more Enter", async () => {
    const s = seat({ lost: 1, otherHook: true, clientActivity: () => Date.now() + 5_000 });
    const result = await send(s, "hello there");
    expect(s.calls).toEqual(["paste:hello there", "enter"]);
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed", outcome: "rendered-unconfirmed" });
    expect(result.warning).toContain("its input box shows something other than this message");
  });

  it("a person's edit that only changes spaces is never pressed for them, though it reads the same without spaces", async () => {
    let active: number | null = null;
    const s = seat({ lost: 1, otherHook: true, clientActivity: () => active });
    s.at.enter = () => {
      if (s.state.composer !== "Use account A B") return;
      s.state.composer = "Use account AB";
      active = Date.now() + 5_000;
    };
    const result = await send(s, "Use account A B");
    expect(s.calls).toEqual(["paste:Use account A B", "enter"]);
    expect(s.submitted).toEqual([]);
    expect(s.state.composer).toBe("Use account AB");
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed" });
  });


  it.each([
    ["unreadable", false], ["unreadable", true], ["unrecognized", false], ["unrecognized", true],
  ] as const)("Codex: an earlier prompt report cannot confirm a lost message with a %s composer, verify=%s", async (view, verify) => {
    const s = seat({ runtime: "codex", lost: 3 });
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    capture.mockImplementation(async (...args) => {
      if (s.state.pastes > 0 && view === "unreadable") throw new Error("capture unavailable after paste");
      const pane = await original(...args);
      return s.state.pastes > 0
        ? pane.replace(CODEX_0171_STATUS, CODEX_0171_STATUS + "\n  third status row\n  fourth status row")
        : pane;
    });
    let earlier = true;
    s.at.enter = () => { if (earlier) { earlier = false; s.hook("UserPromptSubmit"); } };
    const result = await send(s, ENVELOPE, { verify });
    expect(s.submitted).toEqual([]);
    expect(s.calls.filter(call => call === "enter")).toHaveLength(1);
    expect(result, JSON.stringify({ view, verify, actual: result })).toMatchObject({ ok: true, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed" });
    // Once the view recovers, the earlier paste is still attributed and can be submitted before the next message.
    capture.mockImplementation(original);
    s.state.lost = 0;
    const later = await send(s, "Reply with the single word EPSILON.");
    expect(s.submitted).toEqual([ENVELOPE, "Reply with the single word EPSILON."]);
    expect(later).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });


  it.each([
    ["ASCII", "x".repeat(1001), 1001], ["astral Unicode", "x".repeat(1000) + "🚀", 1001],
    ["normalized newlines", "x".repeat(1000) + "\r\nY", 1002],
  ] as const)("Codex: its collapsed %s paste uses the native scalar character count for the retry", async (_kind, text, nativeCount) => {
    const s = seat({ runtime: "codex", lost: 1 });
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    const label = () => "[Pasted Content " + nativeCount + " chars]";
    capture.mockImplementation(async (...args) => {
      const pane = await original(...args);
      if (!s.state.composer) return pane;
      const rows = s.state.composer.split("\n").map((row, i) => (i ? "  " : "› ") + row).join("\n");
      return pane.replace(rows, "› " + label());
    });
    s.tmux.getPaneCursorPosition = async () => ({
      x: 2 + (s.state.composer ? label().length : 0), y: 2, width: 80, height: 24,
    });
    const result = await send(s, text);
    expect(s.calls.filter(call => call === "enter")).toHaveLength(2);
    expect(s.submitted).toEqual([text]);
    expect(result).toMatchObject({ ok: true, submission: "reported", verified: true });
  });


  it("Codex: a long leftover whose Enter the typing guard refuses gets no Enter, and under refuse the next message isn't typed", async () => {
    // With the guard's input check on, a paste Codex would collapse is declined before it is pasted (draft-aware-delivery
    // test: "retains a raw-fitting 1200-code-point envelope before Codex collapses it into an unowned label"). A label left
    // by a send made with the check off is not the guard's to press: its refusal before the key stops the Enter. A later
    // send no longer tries one at all (a label is never its Enter authority); under deliver the next message joins it.
    const s = seat({ runtime: "codex", lost: 3 });
    const text = "x".repeat(1001);
    const label = "[Pasted Content 1001 chars]";
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    capture.mockImplementation(async (...args) => {
      const pane = await original(...args);
      if (!s.state.composer) return pane;
      const rows = s.state.composer.split("\n").map((row, i) => (i ? "  " : "› ") + row).join("\n");
      return pane.replace(rows, "› " + label);
    });
    s.tmux.getPaneCursorPosition = async () => ({ x: 2 + (s.state.composer ? label.length : 0), y: 2, width: 80, height: 24 });
    expect(await send(s, text)).toMatchObject({ submission: "unconfirmed" });
    expect(s.state.pastes).toBe(1);
    // The input check is turned on now: the guard refuses an Enter onto a Codex label before the key, as it does in the adapter.
    s.at.adapterCheck = async () => { throw Object.assign(new Error("The input no longer contains only this delivery's staged text. Enter was not sent."), { code: "draft_input_changed" }); };
    const enters = s.calls.filter((call) => call === "enter").length;
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(s.calls.filter((call) => call === "enter")).toHaveLength(enters);
    expect(s.submitted).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(second).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
  });

  it.each(["codex", "claude-code"])("%s: after exhausted Enters, a look that can't read the box keeps the stop under deliver", async (runtime) => {
    // The confirmation's last look saw the message still staged; the one more look after it fails. That adds no evidence,
    // so the next message isn't typed onto it, and the earlier message stays OpenRig's for the send after.
    const s = seat({ runtime, lost: 6 });
    expect(await send(s, drawnInFull(runtime), undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const t = s.transport as never as { confirmTypedSubmission: (input: unknown) => Promise<{ state: string; staged?: boolean }> };
    const confirm = t.confirmTypedSubmission.bind(s.transport);
    let failNext = false;
    const spy = vi.spyOn(t, "confirmTypedSubmission").mockImplementation(async (input) => {
      const result = await confirm(input);
      if (result.state === "unconfirmed" && result.staged) failNext = true;
      return result;
    });
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    capture.mockImplementation(async (...args) => {
      if (failNext) { failNext = false; throw new Error("capture unavailable"); }
      return original(...args);
    });
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(spy).toHaveBeenCalled();
    expect(s.submitted, JSON.stringify({ runtime, calls: s.calls, actual: second })).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(second).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
    expect(second.error).toContain("earlier message");
    spy.mockRestore();
    capture.mockImplementation(original);
    const retry = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([drawnInFull(runtime), "Reply with the single word EPSILON."]);
    expect(retry).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it.each([
    ["codex", "capture fails"], ["claude-code", "capture fails"], ["codex", "status line wraps past the reader's bound"],
  ] as const)("%s: during the leftover's confirmation, a box that can't be read (%s) gets no Enter and keeps the stop under deliver", async (runtime, how) => {
    // The confirmation's first look sees the message still staged; the check before its next Enter can't read the box, and
    // nor can the look after. Neither is evidence the text changed, so no Enter goes onto it and the next message waits.
    const s = seat({ runtime, lost: 4 });
    expect(await send(s, drawnInFull(runtime), undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    let phase = 0;
    s.at.enter = () => { if (phase === 0) phase = 1; };
    capture.mockImplementation(async (...args) => {
      if (phase === 1) { phase = 2; return original(...args); }
      if (phase === 2) {
        if (how === "capture fails") throw new Error("capture unavailable");
        return (await original(...args)).replace(CODEX_0171_STATUS, CODEX_0171_STATUS + "\n  third status row\n  fourth status row");
      }
      return original(...args);
    });
    const enters = s.calls.filter((call) => call === "enter").length;
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.calls.filter((call) => call === "enter"), JSON.stringify({ runtime, how, calls: s.calls, actual: second })).toHaveLength(enters + 1);
    expect(s.submitted).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(second).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
    s.at.enter = undefined;
    capture.mockImplementation(original);
    const retry = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([drawnInFull(runtime), "Reply with the single word EPSILON."]);
    expect(retry).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it.each(["codex", "claude-code"])("%s: a box that can't be read just before the leftover's first Enter gets no Enter, keeps it OpenRig's, and keeps the stop", async (runtime) => {
    // The first look of this send sees the message staged; the check inside the Enter guard can't read the box. Before, that
    // counted as changed text: the attribution was dropped and, under deliver, the next message joined the earlier one.
    const s = seat({ runtime, lost: 3 });
    expect(await send(s, drawnInFull(runtime), undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const t = s.transport as never as { ownTypedText: (...args: unknown[]) => Promise<string> };
    const own = t.ownTypedText.bind(s.transport);
    let looks = 0;
    const spy = vi.spyOn(t, "ownTypedText").mockImplementation(async (...args) => ++looks >= 2 ? "unreadable" : own(...args));
    const enters = s.calls.filter((call) => call === "enter").length;
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(looks).toBeGreaterThanOrEqual(2);
    expect(s.calls.filter((call) => call === "enter"), JSON.stringify({ runtime, calls: s.calls, actual: second })).toHaveLength(enters);
    expect(s.submitted).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(second).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
    spy.mockRestore();
    const retry = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([drawnInFull(runtime), "Reply with the single word EPSILON."]);
    expect(retry).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it.each(["codex", "claude-code"])("%s: after an Enter on the leftover that didn't go through, a look that can't read the box keeps the stop under deliver", async (runtime) => {
    const s = seat({ runtime, lost: 3 });
    expect(await send(s, drawnInFull(runtime), undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    let failNext = false;
    capture.mockImplementation(async (...args) => {
      if (failNext) { failNext = false; throw new Error("capture unavailable"); }
      return original(...args);
    });
    // The leftover's Enter fails before the key (not because its box changed); the look after it can't read the box.
    s.at.adapterCheck = async () => { failNext = true; throw new Error("the key could not be sent"); };
    const enters = s.calls.filter((call) => call === "enter").length;
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.calls.filter((call) => call === "enter")).toHaveLength(enters);
    expect(s.submitted, JSON.stringify({ runtime, calls: s.calls, actual: second })).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(second).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
    s.at.adapterCheck = undefined;
    capture.mockImplementation(original);
    const retry = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([drawnInFull(runtime), "Reply with the single word EPSILON."]);
    expect(retry).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it.each(["codex", "claude-code"])("%s: a still-staged owned message never absorbs the next send after retry exhaustion", async (runtime) => {
    const s = seat({ runtime, lost: 6 });
    expect(await send(s, drawnInFull(runtime), undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted, JSON.stringify({ runtime, calls: s.calls, submitted: s.submitted, actual: second })).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(second).toMatchObject({ ok: false, sent: false, inputPhase: "not_reached" });
    expect(second.error).toContain("earlier message");
    const retry = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.submitted).toEqual([drawnInFull(runtime), "Reply with the single word EPSILON."]);
    expect(retry).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  // A frozen tmux server (a stopped or starved one): the paste's client is ended at its deadline, but a paste that reached
  // the server before then shows up in the box once it answers. While it doesn't answer, the adapter's quick check says
  // so (stillNotAnswering), and the box can't be read. Before, each later send was pasted after the first, and one Enter
  // sent them all as one message.
  const freeze = (s: ReturnType<typeof seat>) => {
    const tmux = s.tmux as unknown as { sendText: ReturnType<typeof vi.fn>; capturePaneContent: ReturnType<typeof vi.fn>;
      stillNotAnswering?: () => Promise<{ since: string; cause: string } | null> };
    const original = tmux.capturePaneContent.getMockImplementation()!;
    const f = { frozen: false, queued: "", unreadable: false };
    tmux.sendText.mockImplementationOnce(async (_target: string, text: string) => {
      s.calls.push(`paste-timeout:${text.split("\n")[0]}`);
      f.frozen = true; f.queued = text;
      return { ok: false as const, code: "send_failed", inputIssued: true,
        message: "tmux did not answer within 30 s and its client was ended; the write may still have happened." };
    });
    tmux.capturePaneContent.mockImplementation(async (target: string, lines?: number) => {
      if (f.frozen) throw new Error("tmux did not answer within 30 s");
      if (f.unreadable) return "a screen with no input box on it\n";
      return original(target, lines);
    });
    tmux.stillNotAnswering = async () => f.frozen ? { since: "2026-12-24T06:00:00.000Z", cause: "tmux did not answer within 5 s" } : null;
    return { f, thaw: (landed: boolean) => { f.frozen = false; if (landed) { s.state.composer += f.queued; s.state.pastes++; } } };
  };

  it.each(["claude-code", "codex"])("%s: while a timed-out paste may still land, nothing more is typed; once it lands it is sent alone", async (runtime) => {
    const s = seat({ runtime });
    const { thaw } = freeze(s);
    const first = await send(s, "check 1: reply pong1", undefined, () => true);
    expect(first).toMatchObject({ ok: false, reason: "send_failed", inputPhase: "attempted" });
    const during = await send(s, "check 2: reply pong2", undefined, () => true);
    expect(during).toMatchObject({ ok: false, reason: "tmux_unavailable", sent: false, inputPhase: "not_reached" });
    expect(during.error).toContain("is not answering");
    expect(during.error).toContain("Nothing was typed into 'dev-impl@my-rig'");
    expect(s.calls.filter((c) => c.startsWith("paste"))).toEqual(["paste-timeout:check 1: reply pong1"]);
    thaw(true);
    const after = await send(s, "check 3: reply pong3", undefined, () => true);
    expect(s.submitted, JSON.stringify({ runtime, calls: s.calls, after })).toEqual(["check 1: reply pong1", "check 3: reply pong3"]);
    expect(after).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  it.each(["claude-code", "codex"])("%s: a timed-out paste that never landed is dropped once the box reads clear; the next send goes alone", async (runtime) => {
    const s = seat({ runtime });
    const { thaw } = freeze(s);
    await send(s, "check 4: reply pong4", undefined, () => true);
    thaw(false);
    const after = await send(s, "check 5: reply pong5", undefined, () => true);
    expect(s.submitted, JSON.stringify({ runtime, calls: s.calls, after })).toEqual(["check 5: reply pong5"]);
    expect(after).toMatchObject({ ok: true });
    expect(after.ownPasteSubmitted).toBeUndefined();
  });

  it("a person's own draft after a timed-out paste that never landed still follows the draft rules", async () => {
    const s = seat();
    const { thaw } = freeze(s);
    await send(s, "check 6: reply pong6", undefined, () => false);
    thaw(false); s.state.composer = "I am typing";
    const after = await send(s, "check 7: reply pong7", undefined, () => false);
    expect(after).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(s.submitted).toEqual([]);
  });

  // A person's draft that is exactly the message's text, with drafts delivered: a freeze leaves the paste unconfirmed,
  // but the box held text before it, so the text there isn't taken for OpenRig's. Switched to refuse, the next send is
  // refused over it with no key pressed; back on deliver, a send joins it as a draft and says so.
  it.each(["claude-code", "codex"])("%s: a person's draft that is exactly a timed-out paste's text gets no Enter as OpenRig's", async (runtime) => {
    const draft = "check 15: reply pong15";
    const s = seat({ runtime, draft });
    const { thaw } = freeze(s);
    expect(await send(s, draft, undefined, () => true)).toMatchObject({ ok: false, reason: "send_failed", inputPhase: "attempted" });
    thaw(false);
    const refused = await send(s, "check 16: reply pong16", undefined, () => false);
    expect(refused, JSON.stringify({ runtime, calls: s.calls, refused })).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(s.submitted).toEqual([]);
    expect(s.calls).toEqual([`paste-timeout:${draft}`]);
    const joined = await send(s, "check 17: reply pong17", undefined, () => true);
    expect(s.submitted).toEqual([`${draft}check 17: reply pong17`]);
    expect(joined.ownPasteSubmitted).toBeUndefined();
    expect(joined.warning).toContain("had a draft at its prompt, so this message was added to the draft at the cursor");
  });

  // The box read clear, then, before the paste, a person typed the message's exact text; the paste timed out and never
  // landed. Their activity came after that clear read, so the text isn't OpenRig's: no Enter is pressed on it, even when
  // the activity was more than a second before the paste itself.
  it("a person who types the exact text between the clear read and a paste that never lands gets no Enter as OpenRig's", async () => {
    const text = "check 18: reply pong18";
    const start = Date.parse("2026-12-25T12:00:00.000Z");
    let clock = start;
    const s = seat({ now: () => new Date(clock), clientActivity: () => start + 500 });
    const tmux = s.tmux as unknown as { sendText: ReturnType<typeof vi.fn> };
    let firstRead = true;
    // The clear read happens at the start; the paste two seconds later.
    // The input-box read is the full-screen capture (no line count); the readiness read before it takes the last rows.
    s.at.capture = (lines) => { if (firstRead && !lines) { firstRead = false; clock += 2_000; } };
    tmux.sendText.mockImplementationOnce(async () => {
      s.calls.push(`paste-timeout:${text}`);
      s.state.composer = text; // the person's own typing, not the paste
      return { ok: false as const, code: "send_failed", inputIssued: true,
        message: "tmux did not answer within 30 s and its client was ended; the write may still have happened." };
    });
    expect(await send(s, text, undefined, () => false)).toMatchObject({ ok: false, inputPhase: "attempted" });
    const after = await send(s, "check 19: reply pong19", undefined, () => false);
    expect(s.submitted, JSON.stringify({ calls: s.calls, after })).toEqual([]);
    expect(after).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
  });

  // A paste joined to a person's draft (drafts delivered), then a failed Enter: the box held text before the paste, so what's
  // there isn't OpenRig's alone, and no leftover is recorded for the next send to take as its own.
  it("a failed Enter after a paste joined to a person's draft records no leftover", async () => {
    const s = seat({ draft: "my own note", failedEnters: 1 });
    const first = await send(s, "check 20: reply pong20", undefined, () => true);
    expect(first).toMatchObject({ ok: false });
    expect((s.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers.size).toBe(0);
  });

  // Unknown, so deliver and report: a box that can't be read from a server that answers settles nothing, so the next
  // message goes, and says it may have joined the earlier one, rather than being refused.
  it("a timed-out paste whose box can't be read once tmux answers: the next message is delivered and says it may have joined", async () => {
    const s = seat();
    const { f, thaw } = freeze(s);
    await send(s, "check 8: reply pong8", undefined, () => true);
    thaw(false); f.unreadable = true;
    const after = await send(s, "check 9: reply pong9", undefined, () => true);
    expect(after).toMatchObject({ ok: true });
    expect(s.submitted).toEqual(["check 9: reply pong9"]);
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // The next message goes over an unreadable box with a warning that it may have joined the earlier one; if its own Enter
  // then fails, the failure carries that warning too: someone deciding whether to submit or retry needs it.
  it("a follow-up whose Enter fails after going over an unreadable leftover still says it may have joined it", async () => {
    const s = seat();
    const { f, thaw } = freeze(s);
    await send(s, "check 21: reply pong21", undefined, () => true);
    thaw(false); f.unreadable = true;
    s.state.failedEnters = 1;
    const after = await send(s, "check 22: reply pong22", undefined, () => true);
    expect(after).toMatchObject({ ok: false });
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // I744j: the same when the Enter throws rather than returning a failure: the result still carries the warning.
  it("a follow-up whose Enter throws after going over an unreadable leftover still says it may have joined it", async () => {
    const s = seat();
    const { f, thaw } = freeze(s);
    await send(s, "check 23: reply pong23", undefined, () => true);
    thaw(false); f.unreadable = true;
    (s.tmux as unknown as { sendKeys: ReturnType<typeof vi.fn> }).sendKeys.mockImplementationOnce(async () => { throw new Error("tmux client died"); });
    // The daemon's sends go through the delivery guard (no protection set here), whose catch turns a throw after the write into a result.
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id;
    const occupant = (s.transport as unknown as { currentOccupant: (id: string) => string | null }).currentOccupant(nodeId);
    Object.assign(s.tmux, { deliveryGuard: new SeatDeliveryGuard({ prepare: () => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }) } as never, () => ({ nodeId, session: SEAT, pane: "%1", occupant })) });
    const after = await send(s, "check 24: reply pong24", undefined, () => true);
    expect(after).toMatchObject({ ok: false, inputPhase: "written" });
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // I744l: a follow-up that goes over an unreadable leftover but ends before any input keeps the earlier record, so the
  // send after it still reads the box and still says it may have joined it.
  it("a follow-up cancelled while it reads an unreadable leftover's box keeps the earlier record", async () => {
    const s = seat();
    const { thaw } = freeze(s);
    await send(s, "check 25: reply pong25", undefined, () => true);
    thaw(false);
    const caller = new AbortController();
    const tmux = s.tmux as unknown as { capturePaneContent: ReturnType<typeof vi.fn> };
    // The leftover's own box read (its long capture) is where the caller gives up.
    tmux.capturePaneContent.mockImplementation(async (_t: string, lines?: number) => { if (lines === 200) caller.abort(); return "a screen with no input box on it\n"; });
    const cancelled = await send(s, "check 26: reply pong26", { signal: caller.signal }, () => true);
    expect(cancelled).toMatchObject({ ok: false, reason: "caller_cancelled", sent: false });
    expect((s.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers.size).toBe(1);
    tmux.capturePaneContent.mockImplementation(async () => "a screen with no input box on it\n");
    const after = await send(s, "check 27: reply pong27", undefined, () => true);
    expect(after).toMatchObject({ ok: true });
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });
  it("a follow-up whose paste is refused before any input keeps the earlier record", async () => {
    const s = seat();
    const { f, thaw } = freeze(s);
    await send(s, "check 28: reply pong28", undefined, () => true);
    thaw(false); f.unreadable = true;
    (s.tmux as unknown as { sendText: ReturnType<typeof vi.fn> }).sendText.mockImplementationOnce(async () =>
      ({ ok: false as const, code: "send_failed", inputIssued: false, message: "the pane check failed; nothing was written" }));
    const refused = await send(s, "check 29: reply pong29", undefined, () => true);
    expect(refused).toMatchObject({ ok: false, inputPhase: "not_reached" });
    expect((s.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers.size).toBe(1);
    const after = await send(s, "check 30: reply pong30", undefined, () => true);
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // I744l, the sender's own check: a follow-up whose beforeWrite throws (a queue wake no longer applicable) typed nothing, so
  // the earlier record stays and the send after it still says it may have joined.
  it("a follow-up whose own check throws before its write keeps the earlier record", async () => {
    const s = seat();
    const { f, thaw } = freeze(s);
    await send(s, "check 32: reply pong32", undefined, () => true);
    thaw(false); f.unreadable = true;
    const superseded = () => { throw new DeliveryGuardError("draft_wake_superseded", "The queue notification is no longer applicable; no input written."); };
    await send(s, "check 33: reply pong33", { beforeWrite: superseded }, () => true).catch(() => null);
    expect(s.calls.filter((c) => c.startsWith("paste"))).toEqual(["paste-timeout:check 32: reply pong32"]);
    expect((s.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers.size).toBe(1);
    const after = await send(s, "check 34: reply pong34", undefined, () => true);
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // A paste whose write was issued and then threw, over an unreadable leftover: its "attempted" result keeps the join
  // warning, as a returned "attempted" failure does.
  it("a follow-up whose paste throws after its write was issued still says it may have joined it", async () => {
    const s = seat();
    const { f, thaw } = freeze(s);
    await send(s, "check 35: reply pong35", undefined, () => true);
    thaw(false); f.unreadable = true;
    (s.tmux as unknown as { sendText: ReturnType<typeof vi.fn> }).sendText.mockImplementationOnce(async () => { throw new Error("tmux client died"); });
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id;
    const occupant = (s.transport as unknown as { currentOccupant: (id: string) => string | null }).currentOccupant(nodeId);
    Object.assign(s.tmux, { deliveryGuard: new SeatDeliveryGuard({ prepare: () => ({ get: () => undefined, all: () => [], run: () => ({ changes: 0 }) }) } as never, () => ({ nodeId, session: SEAT, pane: "%1", occupant })) });
    const after = await send(s, "check 36: reply pong36", undefined, () => true);
    expect(after).toMatchObject({ ok: false, inputPhase: "attempted" });
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // I744m: a draft the readiness check already saw (drafts delivered) means the box wasn't read clear before the paste,
  // so a failed Enter records no leftover, as when the box read itself saw the draft.
  it("a failed Enter after a paste over a draft the readiness check saw records no leftover", async () => {
    const s = seat({ draft: "my own note", failedEnters: 1 });
    draftAtPrompt(s);
    const first = await send(s, "check 31: reply pong31", undefined, () => true);
    expect(first).toMatchObject({ ok: false });
    expect((s.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers.size).toBe(0);
  });

  // A failed Enter leaves its text in the box for certain: over a box that can't be read once tmux answers, the next
  // message is delivered with the same warning, not joined silently.
  it("after a failed Enter, a box that can't be read once tmux answers: the next message is delivered and says it may have joined", async () => {
    const s = seat({ failedEnters: 1 });
    const tmux = s.tmux as unknown as { capturePaneContent: ReturnType<typeof vi.fn> };
    const first = await send(s, "check 10: reply pong10", undefined, () => true);
    expect(first).toMatchObject({ ok: false, inputPhase: "written" });
    tmux.capturePaneContent.mockImplementation(async () => "a screen with no input box on it\n");
    const after = await send(s, "check 11: reply pong11", undefined, () => true);
    expect(after).toMatchObject({ ok: true });
    expect(after.warning).toContain(UNSETTLED_WARNING);
  });

  // An Enter its own sender's check stopped (managed compaction cancelled meanwhile) is that sender's to deal with: it
  // isn't recorded as OpenRig's leftover, so under transport.draft_delivery refuse the next send still refuses over it
  // rather than submitting it.
  it("an Enter stopped by the sender's own check leaves nothing that the next send submits", async () => {
    const s = seat();
    const tmux = s.tmux as unknown as { sendText: ReturnType<typeof vi.fn> };
    const paste = tmux.sendText.getMockImplementation()!;
    let pasted = false;
    tmux.sendText.mockImplementationOnce(async (target: string, text: string) => { const result = await paste(target, text); pasted = true; return result; });
    const stopped = await send(s, "check 13: reply pong13", { beforeWrite: () => {
      if (pasted) throw new DeliveryGuardError("compaction_cancelled", "Managed compaction was cancelled or replaced; no further input is authorized.");
    } }, () => false).catch((error: unknown) => ({ ok: false as const, error }));
    expect(stopped).toMatchObject({ ok: false });
    expect(s.state.composer).toBe("check 13: reply pong13");
    const after = await send(s, "check 14: reply pong14", undefined, () => false);
    expect(s.submitted).toEqual([]);
    expect(after).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
  });

  // Only a slash command is left unrecorded: a message that starts with a path is OpenRig's own text like any other.
  it("a message that starts with a path, whose Enter failed, is submitted on its own before the next one", async () => {
    const s = seat({ failedEnters: 1 });
    await send(s, "/tmp/report.md is ready", undefined, () => true);
    const after = await send(s, "check 12: reply pong12", undefined, () => true);
    expect(s.submitted).toEqual(["/tmp/report.md is ready", "check 12: reply pong12"]);
    expect(after).toMatchObject({ ok: true, ownPasteSubmitted: true });
  });

  // A later send never takes a collapsed label for OpenRig's own message, and a message whose Enter failed is no exception.
  // When the input-box read for drafts doesn't come back, the read for the earlier message's record still finds the label:
  // the next message joins it, and says so, rather than the two arriving as one without a word.
  it("after a failed Enter on a message shown only as its label, a send whose draft read missed joins it and says so", async () => {
    const s = seat({ failedEnters: 1 });
    expect(await send(s, ENVELOPE, undefined, () => true)).toMatchObject({ ok: false, inputPhase: "written" });
    expect(s.state.label).toBe("[Pasted text #1 +8 lines]");
    const tmux = s.tmux as unknown as { capturePaneContent: ReturnType<typeof vi.fn> };
    const read = tmux.capturePaneContent.getMockImplementation()!;
    let missed = false;
    tmux.capturePaneContent.mockImplementation(async (target: string, lines?: number) => {
      if (lines === 0 && !missed) { missed = true; throw new Error("tmux did not answer within 0.5 s"); }
      return read(target, lines);
    });
    const next = await send(s, "check 37: reply pong37", undefined, () => true);
    expect(missed).toBe(true);
    expect(s.calls.filter((c) => c === "enter")).toHaveLength(1);
    expect(s.submitted).toEqual([`${ENVELOPE}check 37: reply pong37`]);
    expect(next).toMatchObject({ ok: true });
    expect(next.ownPasteSubmitted).toBeUndefined();
    expect(next.warning, JSON.stringify({ calls: s.calls, next })).toContain("So OpenRig didn't submit it by itself first; this message joined it.");
  });

  // A prompt that opens while a message is typed must not take its Enter (#5318), but the screen isn't read for it again
  // on a seat the readiness check read idle. Submitting OpenRig's own earlier message first starts a turn after that
  // reading, and the turn can open a permission prompt. Here Claude Code 2.1.316 draws one in place of the input box as
  // the next message is pasted. `boxReadMissed`: the input-box reader's whole-screen read (0 lines) doesn't come back in
  // time once, as on a slow server, so the earlier message is found by the read for its record instead.
  const promptOnPaste = (s: ReturnType<typeof seat>, { boxReadMissed = false } = {}) => {
    const tmux = s.tmux as unknown as { sendText: ReturnType<typeof vi.fn>; capturePaneContent: ReturnType<typeof vi.fn> };
    const paste = tmux.sendText.getMockImplementation()!;
    const read = tmux.capturePaneContent.getMockImplementation()!;
    let prompt = false, missed = !boxReadMissed;
    tmux.sendText.mockImplementation(async (target: string, text: string) => { const result = await paste(target, text); prompt = true; return result; });
    tmux.capturePaneContent.mockImplementation(async (target: string, lines?: number) => {
      if (lines === 0 && !missed) { missed = true; throw new Error("tmux did not answer within 0.5 s"); }
      return prompt ? PERMISSION_PROMPT : read(target, lines);
    });
    return vi.spyOn(s.transport as never as { classifySendReadiness: () => Promise<{ state: string }> }, "classifySendReadiness");
  };
  const ownLeftovers = (s: ReturnType<typeof seat>) => (s.transport as unknown as { ownLeftovers: Map<string, unknown> }).ownLeftovers;

  it("after a failed Enter, a prompt that opens as the next message is typed, once OpenRig has submitted its earlier one, gets no Enter", async () => {
    const s = seat({ failedEnters: 1 });
    expect(await send(s, "check 1: reply pong1", undefined, () => true)).toMatchObject({ ok: false, inputPhase: "written" });
    const readiness = promptOnPaste(s, { boxReadMissed: true });
    const second = await send(s, "check 2: reply pong2", undefined, () => true);
    expect(await readiness.mock.results[0]!.value).toMatchObject({ state: "idle" });
    expect(s.calls).toEqual(["paste:check 1: reply pong1", "enter-failed", "enter", "paste:check 2: reply pong2"]);
    expect(s.submitted).toEqual(["check 1: reply pong1"]);
    expect(second).toMatchObject({ ok: false, reason: "target_needs_input", sent: true, inputPhase: "written",
      activity: { state: "needs_input", reason: "permission_prompt" } });
    expect(second.error).toMatch(/Enter was not sent: a prompt opened there while the message was being typed/);
    // The withheld message isn't recorded as OpenRig's own, so no later send presses Enter on it.
    expect(ownLeftovers(s).size).toBe(0);
    readiness.mockRestore();
  });

  it("a prompt that opens as the next message is typed, once OpenRig has submitted its earlier one from the input box, gets no Enter", async () => {
    const s = seat({ lost: 3 });
    expect(await send(s, SHORT, undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const readiness = promptOnPaste(s);
    const second = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(await readiness.mock.results[0]!.value).toMatchObject({ state: "idle" });
    expect(s.calls.slice(4)).toEqual(["enter", "paste:Reply with the single word EPSILON."]);
    expect(s.submitted).toEqual([SHORT]);
    expect(second).toMatchObject({ ok: false, reason: "target_needs_input", sent: true, inputPhase: "written",
      activity: { state: "needs_input", reason: "permission_prompt" } });
    expect(ownLeftovers(s).size).toBe(0);
    readiness.mockRestore();
  });

  // A later send takes no collapsed label for OpenRig's leftover, as the draft-aware guard's later delivery takes none. The
  // label could be a person's own paste of the same size, made at the seat's terminal, and tmux lists only the clients
  // attached now: someone who attached, pasted and detached between two of OpenRig's sends leaves no sign, so "no writable
  // client active since the paste" can't be told from "no client attached". Only text drawn in full is OpenRig's then.
  it("with no terminal client attached, OpenRig's own leftover shown only as its label gets no Enter: under refuse the send is held, saying why, while it stands", async () => {
    const s = seat({ lost: 3 });
    expect(await send(s, ENVELOPE, undefined, () => false)).toMatchObject({ submission: "unconfirmed" });
    expect(s.state.label).toBe("[Pasted text #1 +8 lines]");
    const held = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(s.calls.slice(4)).toEqual([]);
    expect(s.submitted).toEqual([]);
    expect(held).toMatchObject({ ok: false, reason: "target_needs_input", sent: false, inputPhase: "not_reached" });
    // The refusal shape a queue wake keeps as its result and tries again once the prompt clears ("Refused: … interactive prompt").
    expect(held.error).toMatch(/^Refused: 'dev-impl@my-rig' is at an interactive prompt \(prompt_draft\)/);
    expect(held.error).toContain("The input box shows only a collapsed paste label the size of OpenRig's own earlier message, unsubmitted there since 20");
    expect(held.error).toContain("tmux lists only the terminal clients attached now, so someone who pasted and then detached leaves no sign. So OpenRig pressed no Enter on it.");
    expect(held.error).toContain("See it with: rig capture dev-impl@my-rig.");
    // Kept, not dropped: the next send says the same.
    const again = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(again.error).toContain("collapsed paste label the size of OpenRig's own earlier message");
    expect(s.calls.slice(4)).toEqual([]);
    // Cleared at the seat: the record ends and the next message goes through.
    s.state.composer = ""; s.state.label = "";
    const after = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(after).toMatchObject({ ok: true, submission: "reported" });
    expect(after.ownPasteSubmitted).toBeUndefined();
    expect(s.submitted).toEqual(["Reply with the single word EPSILON."]);
  });

  it("a person's own paste of the same size, made at the terminal by someone who then detached, gets no Enter from the next send", async () => {
    const s = seat({ lost: 3 });
    expect(await send(s, ENVELOPE, undefined, () => false)).toMatchObject({ submission: "unconfirmed" });
    // Between two of OpenRig's sends a person attaches, clears OpenRig's message, pastes nine lines of their own and detaches.
    // No send reads the box meanwhile, so by the next one tmux lists no client at all.
    const theirs = ["Notes for the release", "one", "two", "three", "four", "five", "six", "seven", "eight"].join("\n");
    s.state.composer = theirs; s.state.label = "[Pasted text #2 +8 lines]";
    const next = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(s.calls.slice(4)).toEqual([]);
    expect(s.submitted).toEqual([]);
    expect(s.state.composer).toBe(theirs);
    expect(next).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(next.error).toContain("OpenRig can't show the label is that message and not a person's own paste");
  });

  it("in the default deliver mode, the next message joins such a label rather than OpenRig pressing Enter on it alone, and says why", async () => {
    const s = seat({ lost: 3 });
    expect(await send(s, ENVELOPE, undefined, () => true)).toMatchObject({ submission: "unconfirmed" });
    const next = await send(s, "Reply with the single word EPSILON.", undefined, () => true);
    expect(s.calls.slice(4)).toEqual(["paste:Reply with the single word EPSILON.", "enter"]);
    expect(s.submitted).toEqual([`${ENVELOPE}Reply with the single word EPSILON.`]);
    expect(next).toMatchObject({ ok: true });
    expect(next.ownPasteSubmitted).toBeUndefined();
    expect(next.warning).toContain("transport.draft_delivery is deliver");
    expect(next.warning).toContain("So OpenRig didn't submit it by itself first; this message joined it.");
  });

  it("Codex: a later send takes no [Pasted Content …] label for OpenRig's leftover either: under refuse it's held, saying why", async () => {
    const s = seat({ runtime: "codex", lost: 3 });
    const text = "x".repeat(1001);
    const label = "[Pasted Content 1001 chars]";
    const capture = vi.mocked(s.tmux.capturePaneContent);
    const original = capture.getMockImplementation()!;
    capture.mockImplementation(async (...args) => {
      const pane = await original(...args);
      if (!s.state.composer) return pane;
      const rows = s.state.composer.split("\n").map((row, i) => (i ? "  " : "› ") + row).join("\n");
      return pane.replace(rows, "› " + label);
    });
    s.tmux.getPaneCursorPosition = async () => ({ x: 2 + (s.state.composer ? label.length : 0), y: 2, width: 80, height: 24 });
    expect(await send(s, text, undefined, () => false)).toMatchObject({ submission: "unconfirmed" });
    const enters = s.calls.filter((call) => call === "enter").length;
    const held = await send(s, "Reply with the single word EPSILON.", undefined, () => false);
    expect(s.calls.filter((call) => call === "enter")).toHaveLength(enters);
    expect(s.submitted).toEqual([]);
    expect(s.state.pastes).toBe(1);
    expect(held).toMatchObject({ ok: false, reason: "target_needs_input", sent: false });
    expect(held.error).toContain("collapsed paste label the size of OpenRig's own earlier message");
  });

});
