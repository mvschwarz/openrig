// #14: a typed message to a Claude seat could read sent while its Enter never reached Claude, leaving OpenRig's paste in the
// input box, where transport.draft_delivery refuse then took it for a person's draft and refused every later send. A send
// now counts as taken on Claude's own UserPromptSubmit report (#4096's watch); without one, OpenRig's own text still in
// the box gets the guarded Enter again, and the next send recognizes a leftover of its own and submits it first.
// A Codex seat gets the same (#14 on Codex): its box is read with Codex's reader, and its report is its openrig-core
// hooks' UserPromptSubmit when they run. Before, the next message was pasted onto the leftover and both reached Codex as
// one turn.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Database from "better-sqlite3";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, type SendOpts } from "../src/domain/session-transport.js";
import { EventBus } from "../src/domain/event-bus.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const SEAT = "dev-impl@my-rig";
// Codex 0.171.0's footer in an 80-column pane with no client attached (captured on a TEST lane): the status line wraps.
const CODEX_0171_STATUS = "  gpt-5.1-codex default · ~/project · OpenRig-generated identity context (not a\n  project task): d…";
const CODEX_0171_HINT_EMPTY = "  ← for agents · ? for shortcuts                       ⚠ 1 warning · f2 to view";
const CODEX_0171_HINT_TYPED = "                                                       ⚠ 1 warning · f2 to view";
// A seven-line message in OpenRig's envelope, as the #14 reports sent: Claude draws it as one collapsed label.
const ENVELOPE = ["From: dev-lead@my-rig", "To: dev-impl@my-rig", "---", "line one of the message", "line two", "line three",
  "Reply with the single word DELTA.", "---", "↩ Reply: rig send dev-lead@my-rig \"...\""].join("\n");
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
};

describe("a typed message to a Claude seat counts as taken on Claude's own report (#14)", () => {
  let db: Database.Database;
  beforeEach(() => { db = createFullTestDb(); });
  afterEach(() => { db.close(); });

  function seat({ runtime = "claude-code", lost = 0, reports = true, otherHook = false, draft = "", clientActivity = () => null }: Seat = {}) {
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime });
    const session = sessionRegistry.registerSession(node.id, SEAT);
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: SEAT });
    const hook = (rawEvent: string) => eventBus.emit({ type: "agent.activity", rigId: rig.id, nodeId: node.id, sessionName: SEAT, runtime,
      activity: { state: "running", reason: rawEvent, evidenceSource: "runtime_hook", sampledAt: new Date().toISOString(), eventAt: new Date().toISOString(), rawEvent } } as never);
    const state = { composer: draft, lost, pastes: 0, label: "" };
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
      deliverOverDraft: () => setting.deliver ?? true });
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
    expect(result).toMatchObject({ ok: true, submission: "unconfirmed", verified: false, outcome: "rendered-unconfirmed" });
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
