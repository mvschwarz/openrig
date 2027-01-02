// Mechanics-gate fix (desk BLOCKING ruling qitem-20260825153441-d9b3989a) — the two daemon
// primitives behind `rig walk`'s per-piece consumption verification:
//   1. SessionTransport submitOnly — the single bare-Enter retry for staged text, safe by
//      construction: the pane must show the EXPECTED staged content or the Enter is refused
//      (a bare Enter at a permission prompt would APPROVE it — the mismatch gate exists for
//      exactly that hazard).
//   2. GET /api/sessions/:sessionName/generation-record — the consumption-by-effect source:
//      current-generation identity + byte-addressed suffix via the ContextUsageStore sidecar,
//      refusing LOUD when no record resolves.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, appendFileSync, renameSync } from "node:fs";
import { Command } from "commander";
import { walkCommand } from "../../cli/src/commands/walk.js";
import { STATE_FILE } from "../../cli/src/daemon-lifecycle.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { ContextUsageStore } from "../src/domain/context-usage-store.js";
import { ProcessCensus } from "../src/domain/process-census.js";
import { CodexThreadIdResolver } from "../src/domain/codex-thread-id.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import type { TmuxAdapter, TmuxResult } from "../src/adapters/tmux.js";
import { sessionAdminRoutes } from "../src/routes/sessions.js";
import { createFullTestDb } from "./helpers/test-app.js";

function mockTmux(overrides?: Partial<{
  hasSession: (name: string) => Promise<boolean>;
  sendText: (target: string, text: string) => Promise<TmuxResult>;
  sendKeys: (target: string, keys: string[]) => Promise<TmuxResult>;
  capturePaneContent: (paneId: string, lines?: number) => Promise<string | null>;
}>): TmuxAdapter {
  return {
    hasSession: overrides?.hasSession ?? (async () => true),
    probeSession: async (name: string) =>
      (await (overrides?.hasSession ?? (async () => true))(name))
        ? { state: "present" as const }
        : { state: "absent" as const },
    sendText: overrides?.sendText ?? (async () => ({ ok: true as const })),
    sendKeys: overrides?.sendKeys ?? (async () => ({ ok: true as const })),
    capturePaneContent: overrides?.capturePaneContent ?? (async () => "idle\n❯ "),
    getPaneCommand: async () => null,
    createSession: async () => ({ ok: true as const }),
    killSession: async () => ({ ok: true as const }),
    listSessions: async () => [],
    listWindows: async () => [],
    listPanes: async () => [],
    startPipePane: async () => ({ ok: true as const }),
    stopPipePane: async () => ({ ok: true as const }),
    getPanePid: async () => null,
  } as unknown as TmuxAdapter;
}

describe("SessionTransport submitOnly — the guarded bare-Enter retry", () => {
  let db: Database.Database;
  let rigRepo: RigRepository;
  let sessionRegistry: SessionRegistry;
  let eventBus: EventBus;
  let agentActivityStore: AgentActivityStore;

  beforeEach(() => {
    db = createFullTestDb();
    rigRepo = new RigRepository(db);
    sessionRegistry = new SessionRegistry(db);
    eventBus = new EventBus(db);
    agentActivityStore = new AgentActivityStore({ db, eventBus });
    const rig = rigRepo.createRig("my-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker", runtime: "claude-code" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@my-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@my-rig" });
  });
  afterEach(() => db.close());

  const makeTransport = (tmux: TmuxAdapter) =>
    new SessionTransport({ db, rigRepo, sessionRegistry, tmuxAdapter: tmux, agentActivityStore, eventBus });

  const STAGED_PIECE = "# World from primitives\n\nThe seat learns the world by composing…";

  it("presses Enter exactly once, types NOTHING, when the pane shows the expected staged text", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendText, sendKeys,
      capturePaneContent: async () => `❯ ${STAGED_PIECE.slice(0, 50)}\n  paste again to expand`,
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE.slice(0, 200) });
    expect(res.ok).toBe(true);
    expect(res.submitOnly).toBe(true);
    expect(sendText).not.toHaveBeenCalled();                       // nothing typed — ever
    expect(sendKeys).toHaveBeenCalledTimes(1);
    expect(sendKeys.mock.calls[0]?.slice(0, 2)).toEqual(["dev-impl@my-rig", ["Enter"]]);
  });

  it("REFUSES (staged_mismatch) when the pane shows something else — a bare Enter at a permission prompt would approve it", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => "Authorize the 0.4.0 release?\n\n❯ 1. Authorize publish → @latest (Recommended)\n  2. Roll back\n",
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();                       // the Enter never lands
  });

  // Review round (mvschwarz on #635): the shared selection pattern requires a space after the
  // dot, but the staged-input checks always excluded the broad prefix. A compact option like
  // `1.Yes` must still refuse in both modes — zero Enter calls either way.
  it("REFUSES a compact numbered option in both modes — the space after the dot is not required", async () => {
    for (const requireFullStagedText of [false, true]) {
      const sendKeys = vi.fn(async () => ({ ok: true as const }));
      const transport = makeTransport(mockTmux({
        sendKeys,
        capturePaneContent: async () => "Choose an option\n❯ 1.Yes\n────────────\nshift+tab to cycle\n",
      }));
      const res = await transport.send("dev-impl@my-rig", "", {
        submitOnly: true,
        expectedStagedText: "1.Yes",
        requireFullStagedText,
      });
      expect(res.ok).toBe(false);
      expect(res.reason).toBe("staged_mismatch");
      expect(sendKeys).not.toHaveBeenCalled();
    }
  });

  // Review round 2 (mvschwarz on #635): with no runtime there is no way to say
  // which mixed-glyph line is the live composer. The union read must fail
  // closed exactly as the pre-shared-matcher check did, in both modes.
  it("unknown-runtime full-match refuses a mixed-glyph block with zero Enter calls", async () => {
    const rig = rigRepo.createRig("unknown-runtime-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", { role: "worker" });
    const session = sessionRegistry.registerSession(node.id, "dev-impl@unknown-runtime-rig");
    sessionRegistry.updateStatus(session.id, "running");
    sessionRegistry.updateBinding(node.id, { tmuxSession: "dev-impl@unknown-runtime-rig" });
    const separators: string[][] = [[], [""], ["────────────"]];
    for (const separator of separators) {
      for (const glyph of ["›", "»"]) {
        for (const requireFullStagedText of [false, true]) {
          const sendKeys = vi.fn(async () => ({ ok: true as const }));
          const transport = makeTransport(mockTmux({
            sendKeys,
            capturePaneContent: async () => [
              "❯ unrelated first line",
              ...separator,
              `${glyph} expected text`,
              "────────────",
              "shift+tab to cycle",
              "",
            ].join("\n"),
          }));
          const res = await transport.send("dev-impl@unknown-runtime-rig", "", {
            submitOnly: true,
            expectedStagedText: "expected text",
            requireFullStagedText,
          });
          expect(res.ok).toBe(false);
          expect(res.reason).toBe("staged_mismatch");
          expect(sendKeys).not.toHaveBeenCalled();
        }
      }
    }
  });

  it("a bare placeholder with a matching size but NO literal residual REFUSES — size similarity is not identity (round-4 contract; supersedes the R1/R2 acceptance)", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => "❯ [Pasted text #4 +112 lines]\n  paste again to expand",
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 112 });
    expect(res.ok).toBe(false); // round-4: no residual -> no identity -> fail closed
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-2 (r2 R1 HIGH-1, row 66e74676): stale scrollback must never authorize the Enter. The
  // evidence must be the CURRENT ACTIVE INPUT and must identify THIS piece — a generic placeholder
  // anywhere in 50 lines is neither.
  it("R2 HIGH-1 discriminator — a stale pasted-text placeholder ABOVE a later interactive prompt refuses with ZERO Enter calls [GREEN — current-input binding]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      // The reviewer's shape: an older placeholder in scrollback, then a LATER interactive
      // prompt occupying the current input. An Enter here approves the prompt.
      capturePaneContent: async () => "❯ [Pasted text #2 +112 lines]\nold output scrolled past\n\nAuthorize the next action?\n❯ 1. Continue\n  2. Cancel\n",
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 112 });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled(); // zero Enter calls — the forbidden effect never happens
  });

  it("R2 HIGH-1 — a placeholder whose line count does NOT match the expected piece is not piece identity: refused [GREEN — line-count qualification]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => "❯ [Pasted text #4 +112 lines]\n  paste again to expand",
    }));
    // The walked piece is 6 lines; the staged blob is 112 — someone else's paste.
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 6 });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R2 HIGH-1 — MULTIPLE placeholders staged at the current input is coalesced staging: refused, never one Enter for several pieces [GREEN — multi-staging refusal]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => "❯ [Pasted text #3 +112 lines] [Pasted text #4 +112 lines]\n  paste again to expand",
    }));
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: STAGED_PIECE, expectedStagedLineCount: 112 });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-3 (r2 R2 HIGH-1, row d95b2ea7): the identity relation must be true of Claude's ACTUAL
  // staged rendering, pinned from the PRESERVED Test-A specimen (t1-mechanics run, receipts
  // 54-direct-tmux-capture.txt + served-profile/02-permission-self-sleep.md), not invented:
  // one walked piece (8834 bytes, 142 split("\n") entries) renders as EIGHT placeholders
  // (+16,+15,+19,+15,+17,+15,+17,+16 — segment sizes, NOT source newlines; sum 130) followed by
  // the piece's own literal tail, wrapped across pane lines; placeholder tokens themselves wrap
  // across lines ("+19\n  lines]").
  const FIXTURES = join(import.meta.dirname ?? __dirname, "fixtures", "walk-staged-specimen");
  const PIECE_2 = () => readFileSync(join(FIXTURES, "piece-02-permission-self-sleep.md"), "utf8");
  const PANE_SINGLE = () => readFileSync(join(FIXTURES, "pane-single-piece-2.txt"), "utf8");
  const PANE_COALESCED = () => readFileSync(join(FIXTURES, "pane-coalesced-pieces-2-and-3.txt"), "utf8");

  it("R3 SPECIMEN — the preserved single-piece staged rendering (8 placeholders + literal tail) ACCEPTS and submits exactly once [GREEN — rendering-true identity]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({ sendKeys, capturePaneContent: async () => PANE_SINGLE() }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length, // 142 — none of the displayed counts equals this
    });
    expect(res.ok).toBe(true);
    expect(sendKeys).toHaveBeenCalledTimes(1); // the guarded recovery submits THAT exact staged input once
  });

  it("R3 SPECIMEN GUARD — the preserved COALESCED region (pieces 2 AND 3 staged) refuses for piece 2 with zero Enter calls: submitting would coalesce two pieces into one message", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({ sendKeys, capturePaneContent: async () => PANE_COALESCED() }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-4 (r2 R3 HIGH-1, row 7435d61b): size similarity and short shared phrases are NOT
  // identity. The rendering's own structure (proven on the preserved bytes: the literal residual
  // is the piece's normalized SUFFIX, 524 chars in the specimen) is the only acceptance anchor;
  // anything less fails closed.
  it("R4 PROBE-A — a bare unrelated placeholder with a plausible size (+100 of 142) REFUSES with zero Enter calls: no residual means no identity [GREEN — identity-free acceptance removed]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => "❯ [Pasted text #9 +100 lines]\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on",
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R4 PROBE-B — an unrelated placeholder plus a short phrase that happens to occur in the piece REFUSES with zero Enter calls: a common substring cannot bless another input [GREEN — strong residual anchoring]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => "❯ [Pasted text #3 +12 lines]What are your options?\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on",
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true,
      expectedStagedText: PIECE_2(),
      expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-5 (r2 R4 HIGH-1, row e039e8d1): the suffix anchor must be JOINED to the opaque
  // placeholder prefix. The preserved bytes prove the relation: the placeholder sum (130)
  // IDENTIFIES the hidden source boundary immediately before the visible suffix (the 524-char
  // residual begins after exactly 130 source newlines of the 142-entry piece). A sum that does
  // not match the boundary before the matched suffix is a truncated or wrong prefix — refuse.
  const pieceTail = () => PIECE_2().split("\n").slice(-3).join("\n"); // a TRUE suffix, 85 normalized chars; boundary = 139

  it("R5 — a +1 placeholder with the piece's EXACT literal suffix REFUSES with zero Enter calls: the sum does not match the hidden boundary [GREEN — sum-boundary join]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => `❯ [Pasted text #5 +1 line]${pieceTail()}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`,
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true, expectedStagedText: PIECE_2(), expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R5 — a plausible +100 placeholder with the piece's EXACT literal suffix REFUSES with zero Enter calls: 100 is not the boundary either [GREEN — sum-boundary join]", async () => {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => `❯ [Pasted text #5 +100 lines]${pieceTail()}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`,
    }));
    const res = await transport.send("dev-impl@my-rig", "", {
      submitOnly: true, expectedStagedText: PIECE_2(), expectedStagedLineCount: PIECE_2().split("\n").length,
    });
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  // ROUND-6 (r2 R5, row 98a9a82c / artifact a7ff103e): the ±1 tolerance was unproven — BOTH
  // separately staged preserved pieces exhibit EXACT equality (piece 2: sum 130 = boundary 130;
  // piece 3: sum 82 = boundary 82). Exact equality is the contract.
  const submitTail = (count: number) => transportFor(count);
  function transportFor(count: number) {
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => `❯ [Pasted text #5 +${count} lines]${PIECE_2().split("\n").slice(-3).join("\n")}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`,
    }));
    return { transport, sendKeys };
  }
  const submitOpts = () => ({ submitOnly: true as const, expectedStagedText: PIECE_2(), expectedStagedLineCount: PIECE_2().split("\n").length });

  it("accepts the singular +1 line label when the visible tail starts after the first line break (#2429)", async () => {
    const tail = "this tail stays visible in the input box beside the collapsed paste label";
    const sendKeys = vi.fn(async () => ({ ok: true as const }));
    const transport = makeTransport(mockTmux({
      sendKeys,
      capturePaneContent: async () => `❯ [Pasted text #5 +1 line]${tail}\n\n────────────────────────────────────────\n  ⏵⏵ accept edits on`,
    }));
    const text = `${"x".repeat(900)}\n${tail}`;
    const res = await transport.send("dev-impl@my-rig", "", { submitOnly: true, expectedStagedText: text, expectedStagedLineCount: 2 });
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(sendKeys).toHaveBeenCalledTimes(1);
  });

  it("R6 — the exact boundary (+139) accepts once", async () => {
    const { transport, sendKeys } = submitTail(139);
    const res = await transport.send("dev-impl@my-rig", "", submitOpts());
    expect(res.ok).toBe(true);
    expect(sendKeys).toHaveBeenCalledTimes(1);
  });

  it("R6 — one under the boundary (+138) REFUSES with zero Enter calls [GREEN — exact equality]", async () => {
    const { transport, sendKeys } = submitTail(138);
    const res = await transport.send("dev-impl@my-rig", "", submitOpts());
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("R6 — one over the boundary (+140) REFUSES with zero Enter calls [GREEN — exact equality]", async () => {
    const { transport, sendKeys } = submitTail(140);
    const res = await transport.send("dev-impl@my-rig", "", submitOpts());
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("staged_mismatch");
    expect(sendKeys).not.toHaveBeenCalled();
  });

  it("REFUSES (invalid_submit_only) without expectedStagedText, and when text is supplied", async () => {
    const transport = makeTransport(mockTmux());
    const noExpected = await transport.send("dev-impl@my-rig", "", { submitOnly: true });
    expect(noExpected.ok).toBe(false);
    expect(noExpected.reason).toBe("invalid_submit_only");
    const withText = await transport.send("dev-impl@my-rig", "some text", { submitOnly: true, expectedStagedText: "some text" });
    expect(withText.ok).toBe(false);
    expect(withText.reason).toBe("invalid_submit_only");
  });
});

describe("GET /api/sessions/:sessionName/generation-record — the consumption-by-effect source", () => {
  let stateDir: string;
  let app: Hono;
  let db: Database.Database;
  let registry: SessionRegistry;
  let livePanePid: number | null;
  const threadId = "11111111-1111-4111-8111-111111111111";

  beforeEach(() => {
    stateDir = mkdtempSync(join(tmpdir(), "walk-genrec-"));
    db = createFullTestDb();
    registry = new SessionRegistry(db);
    livePanePid = 10;
    const store = new ContextUsageStore(db, { stateDir, codexHomeDir: stateDir });
    app = new Hono();
    app.use("*", async (c, next) => {
      c.set("contextUsageStore" as never, store as never);
      c.set("sessionRegistry" as never, registry as never);
      c.set("tmuxAdapter" as never, { getPanePid: async () => livePanePid } as never);
      await next();
    });
    app.route("/api/sessions", sessionAdminRoutes);
  });
  afterEach(() => { vi.restoreAllMocks(); db.close(); rmSync(stateDir, { recursive: true, force: true }); });

  function seedCodex(metaId = threadId, observedPid = 10, observedPanePid?: number) {
    const repo = new RigRepository(db);
    const rig = repo.createRig("codex-rig");
    const node = repo.addNode(rig.id, "dev.codex", { runtime: "codex" });
    const seat = "dev-codex@codex-rig";
    const session = registry.registerSession(node.id, seat);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%42" });
    new SeatIdentityStore(db).upsert({ nodeId: node.id, verdict: "verified", evidenceSource: "env", reason: null,
      evidence: { registeredPane: "%42", observedPid, observedPanePid, observedCommand: "codex", matchedLayer: 1 },
      sessionName: seat, observedAt: new Date().toISOString() } as never);
    vi.spyOn(ProcessCensus.prototype, "list").mockResolvedValue([
      { pid: 10, ppid: 1, command: "zsh" }, { pid: 20, ppid: 10, command: "codex", startedAt: "start" },
    ]);
    vi.spyOn(CodexThreadIdResolver.prototype, "resolveWithHome").mockResolvedValue({ thread: threadId, codexHome: join(stateDir, ".codex") });
    mkdirSync(join(stateDir, ".codex"));
    const nativeDb = new Database(join(stateDir, ".codex", "state_5.sqlite"));
    const record = join(stateDir, "rollout.jsonl");
    nativeDb.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT)");
    nativeDb.prepare("INSERT INTO threads VALUES (?, ?)").run(threadId, record);
    nativeDb.close();
    writeFileSync(record, JSON.stringify({ type: "session_meta", payload: { id: metaId } }) + "\n");
    return { node, record, url: `/api/sessions/${seat}/generation-record` };
  }

  it("Codex current bound thread resolves before its first token_count event", async () => {
    const { url } = seedCodex();
    const response = await app.request(url);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ runtime: "codex", sessionId: threadId });
  });

  it.each(["shell", "launcher"])("Codex %s wrapper serves the verified thread's metadata and suffix", async (launch) => {
    const { url, record } = seedCodex(threadId, 20, 10);
    vi.mocked(ProcessCensus.prototype.list).mockResolvedValue([
      { pid: 10, ppid: 1, command: "zsh" },
      ...(launch === "launcher" ? [{ pid: 15, ppid: 10, command: "node /opt/codex/bin/codex.js" }] : []),
      { pid: 20, ppid: launch === "launcher" ? 15 : 10, command: "codex", startedAt: "start" },
    ]);
    const response = await app.request(url);
    expect(response.status).toBe(200);
    const metadata = await response.json();
    expect(metadata).toMatchObject({ runtime: "codex", sessionId: threadId, totalBytes: Buffer.byteLength(readFileSync(record)) });
    expect(metadata.suffix).toBeUndefined();
    expect(CodexThreadIdResolver.prototype.resolveWithHome).toHaveBeenCalledWith(20, "start", true);

    const suffix = JSON.stringify({ type: "event_msg", payload: { type: "task_complete", turn_id: "fixture-turn" } }) + "\n";
    appendFileSync(record, suffix);
    const appended = await app.request(`${url}?sinceBytes=${metadata.totalBytes}`);
    expect(appended.status).toBe(200);
    expect(await appended.json()).toMatchObject({ generationId: metadata.generationId, sessionId: threadId, suffix, truncated: false });
  });

  it.each([null, 20, 99])("Codex refuses a changed or missing pane root (%s), even if it equals the native PID", async (pid) => {
    const { url } = seedCodex(threadId, 20, 10);
    livePanePid = pid;
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified", message: expect.stringContaining("no longer matches") });
    expect(ProcessCensus.prototype.list).not.toHaveBeenCalled();
  });

  it("Codex keeps the legacy PID check when a verdict has no recorded pane PID", async () => {
    const { url } = seedCodex(threadId, 20);
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified" });
  });

  it.each(["replaced", "unresolved"])("Codex refuses another process's thread when the verified native PID is %s", async (native) => {
    const { url } = seedCodex(threadId, 20, 10);
    vi.mocked(ProcessCensus.prototype.list).mockResolvedValue([
      { pid: 10, ppid: 1, command: "zsh" },
      ...(native === "unresolved" ? [{ pid: 20, ppid: 10, command: "codex", startedAt: "verified" }] : []),
      { pid: 30, ppid: 10, command: "codex", startedAt: "replacement" },
    ]);
    vi.mocked(CodexThreadIdResolver.prototype.resolveWithHome).mockImplementation(async pid => pid === 30 ? { thread: threadId, codexHome: join(stateDir, ".codex") } : {});
    const response = await app.request(url);
    expect(response.status).toBe(409);
    // Not a binding change: `rig walk` prints this message as it is.
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified",
      message: "The Codex conversation in the pane for 'dev-codex@codex-rig' isn't the one its verified process owned, so no generation record is served." });
  });

  it.each(["pane", "binding", "occupant"])("Codex still refuses a %s change during wrapped-thread resolution", async (changed) => {
    const { url, node } = seedCodex(threadId, 20, 10);
    vi.mocked(CodexThreadIdResolver.prototype.resolveWithHome).mockImplementation(async () => {
      if (changed === "pane") livePanePid = 99;
      else if (changed === "binding") registry.updateBinding(node.id, { tmuxPane: "%43" });
      else registry.mintOccupantTenure(node.id, "handover", "successor-native-id");
      return { thread: threadId, codexHome: join(stateDir, ".codex") };
    });
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified", message: expect.stringContaining("changed while resolving") });
  });

  it("Codex refuses a wrong rollout identity instead of accepting the thread table pointer", async () => {
    const { url } = seedCodex("old-thread", 20, 10);
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_mismatch" });
  });

  it("Codex replacement at the same path changes generation identity", async () => {
    const { url, record } = seedCodex();
    const first = await (await app.request(url)).json();
    const replacement = record + ".next";
    writeFileSync(replacement, readFileSync(record));
    const { renameSync } = await import("node:fs");
    renameSync(replacement, record);
    const second = await (await app.request(url)).json();
    expect(first.generationId).toBeDefined();
    expect(second.generationId).not.toBe(first.generationId);
  });

  it("Codex refuses an identity observation from a retired occupant", async () => {
    const { node, url } = seedCodex();
    db.prepare("UPDATE seat_identity_verdicts SET observed_at = '2000-01-01T00:00:00Z' WHERE node_id = ?").run(node.id);
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified" });
  });

  it("Codex refuses ambiguous native threads under one pane", async () => {
    const { url } = seedCodex(threadId, 20, 10);
    vi.mocked(ProcessCensus.prototype.list).mockResolvedValue([
      { pid: 10, ppid: 1, command: "zsh" },
      { pid: 20, ppid: 10, command: "codex", startedAt: "a" },
      { pid: 21, ppid: 10, command: "codex", startedAt: "b" },
    ]);
    vi.mocked(CodexThreadIdResolver.prototype.resolveWithHome).mockImplementation(async pid => ({ thread: pid === 20 ? threadId : "other-thread", codexHome: join(stateDir, ".codex") }));
    const response = await app.request(url);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "record_identity_unverified", message: expect.stringContaining("multiple") });
  });

  it.each(["0.5", "-1", "NaN", "", "9007199254740992"])("refuses invalid byte offset %s", async offset => {
    seedSidecar("dev-offset@r", "gen-offset", "{}\n");
    expect((await app.request(`/api/sessions/dev-offset@r/generation-record?sinceBytes=${offset}`)).status).toBe(400);
  });

  it.each(["complete", "prefix", "old-file", "replaced-file", "changed-occupant", "wrong-turn", "missing-turn", "missing-file", "claude"])(
    "integrated CLI → route → native record: %s", async (scenario) => {
      const { record, node } = seedCodex();
      const piece = "Shared heading. ".repeat(8) + "The complete middle matters.\n".repeat(9) + "unique tail Ω";
      const seat = scenario === "claude" ? "dev-claude@r" : "dev-codex@codex-rig";
      const claudePath = scenario === "claude" ? seedSidecar(seat, "claude-gen", "") : null;
      const records = (text: string) => scenario === "claude" ? [
        { type: "user", uuid: "input", message: { role: "user", content: text } },
        { type: "assistant", uuid: "answer", parentUuid: "input", message: { role: "assistant", content: "done" } },
        { type: "system", subtype: "turn_duration", uuid: "closed", parentUuid: "answer" },
      ] : [
        { type: "event_msg", payload: { type: "task_started", turn_id: "turn" } },
        { type: "turn_context", payload: { turn_id: "turn" } },
        { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } },
        ...(scenario === "missing-turn" ? [] : [{ type: "event_msg", payload: { type: "task_complete", turn_id: scenario === "wrong-turn" ? "other" : "turn" } }]),
      ];
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "error").mockImplementation(() => {});
      const oldExit = process.exitCode;
      process.exitCode = undefined;
      let sends = 0;
      try {
        const command = new Command().addCommand(walkCommand({
          lifecycleDeps: {
            readFile: p => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 7777, db: "isolated", startedAt: new Date().toISOString() }) : null,
            exists: p => p === STATE_FILE, isProcessAlive: () => true,
            fetch: async () => ({ ok: true }),
          } as never,
          fileExists: () => true, readFile: () => piece,
          clientFactory: () => ({
            get: async (path: string) => {
              const response = await app.request(path);
              return { status: response.status, data: await response.json() };
            },
            post: async (path: string) => {
              if (path.endsWith("/capture")) return { status: 200, data: { content: "idle" } };
              sends++;
              const text = scenario === "prefix" ? piece.slice(0, 115) : piece;
              const suffix = records(text).map(r => JSON.stringify(r)).join("\n") + "\n";
              if (scenario === "missing-file") rmSync(record);
              else if (scenario === "replaced-file") {
                writeFileSync(record + ".next", readFileSync(record, "utf8") + suffix);
                renameSync(record + ".next", record);
              } else if (scenario === "changed-occupant") {
                registry.mintOccupantTenure(node.id, "handover", "new-native-id");
                appendFileSync(record, suffix);
              } else appendFileSync(scenario === "old-file" ? join(stateDir, "retired.jsonl") : claudePath ?? record, suffix);
              return { status: 200, data: { ok: true } };
            },
          }) as never,
          sleep: async () => {},
        }));
        await command.parseAsync(["node", "rig", "walk", seat, "--through", "piece.md", "--json", "--pace", "0ms",
          "--consume-timeout", "20ms", "--consume-poll", "1ms", "--turn-timeout", "20ms"]);
        const positive = scenario === "complete" || scenario === "claude";
        expect(process.exitCode).toBe(positive ? undefined : 1);
        expect(log.mock.calls.some(([line]) => String(line).includes('"consumptionVerified":true'))).toBe(positive);
        expect(sends).toBe(1);
      } finally { process.exitCode = oldExit; }
    },
  );

  const seedSidecar = (seat: string, generationId: string, jsonlContent: string): string => {
    const jsonl = join(stateDir, `${generationId}.jsonl`);
    writeFileSync(jsonl, jsonlContent);
    mkdirSync(join(stateDir, "state", "context-usage"), { recursive: true });
    writeFileSync(join(stateDir, "state", "context-usage", `${seat}.json`), JSON.stringify({
      session_id: generationId,
      session_name: seat,
      transcript_path: jsonl,
      context_window: { used_percentage: 10 },
    }));
    return jsonl;
  };

  it("serves identity + totalBytes without sinceBytes, and the BYTE-addressed suffix with it (multibyte-safe)", async () => {
    // The record deliberately carries multibyte characters BEFORE the suffix boundary: byte
    // addressing must stay consistent between totalBytes and the served slice.
    const early = '{"note":"…multibyte … ellipses…"}\n';
    const late = '{"type":"user","message":{"role":"user","content":[{"type":"text","text":"the walked piece"}]}}\n';
    seedSidecar("dev-x@r", "gen-abc", early + late);
    const idRes = await app.request(`/api/sessions/${encodeURIComponent("dev-x@r")}/generation-record`);
    expect(idRes.status).toBe(200);
    const id = await idRes.json() as { generationId: string; sessionId: string; totalBytes: number; suffix?: string };
    expect(id.sessionId).toBe("gen-abc");
    expect(id.generationId).toEqual(expect.any(String));
    expect(id.totalBytes).toBe(Buffer.byteLength(early + late, "utf8"));
    expect(id.suffix).toBeUndefined();

    const since = Buffer.byteLength(early, "utf8");
    const sufRes = await app.request(`/api/sessions/${encodeURIComponent("dev-x@r")}/generation-record?sinceBytes=${since}`);
    expect(sufRes.status).toBe(200);
    const suf = await sufRes.json() as { generationId: string; suffix: string; truncated: boolean };
    expect(suf.generationId).toBe(id.generationId);
    expect(suf.suffix).toBe(late);
    expect(suf.truncated).toBe(false);
  });

  describe("untilBytes: an end bound on the suffix", () => {
    const seat = "dev-until@r";
    const url = (query: string) => `/api/sessions/${encodeURIComponent(seat)}/generation-record${query}`;
    const lines = ["{\"n\":1}\n", "{\"n\":2,\"t\":\"…\"}\n", "{\"n\":3}\n"];
    const record = lines.join("");
    const at = (i: number) => Buffer.byteLength(lines.slice(0, i).join(""));

    it("serves exactly [sinceBytes, untilBytes) and names the served end", async () => {
      seedSidecar(seat, "gen-until", record);
      const res = await app.request(url(`?sinceBytes=${at(1)}&untilBytes=${at(2)}`));
      expect(res.status).toBe(200);
      const body = await res.json() as Record<string, unknown>;
      expect(body).toMatchObject({ sessionId: "gen-until", totalBytes: at(3), suffix: lines[1], truncated: false, untilBytes: at(2) });
    });

    it("clamps the bound to the record's size", async () => {
      seedSidecar(seat, "gen-until", record);
      const body = await (await app.request(url(`?sinceBytes=${at(2)}&untilBytes=${at(3) + 1000}`))).json();
      expect(body).toMatchObject({ suffix: lines[2], truncated: false, untilBytes: at(3) });
    });

    it("keeps the 8 MiB cap inside the bound, and says more follows before the bound", async () => {
      const cap = 8 * 1024 * 1024;
      seedSidecar(seat, "gen-until", "x".repeat(cap + 4096));
      const capped = await (await app.request(url(`?sinceBytes=10&untilBytes=${cap + 2048}`))).json() as { suffix: string; truncated: boolean; untilBytes: number };
      expect(capped.suffix.length).toBe(cap);
      expect(capped).toMatchObject({ truncated: true, untilBytes: 10 + cap });
      const rest = await (await app.request(url(`?sinceBytes=${capped.untilBytes}&untilBytes=${cap + 2048}`))).json() as { suffix: string; truncated: boolean; untilBytes: number };
      expect(rest).toMatchObject({ suffix: "x".repeat(2038), truncated: false, untilBytes: cap + 2048 });
    });

    it("an omitted bound leaves the answer as it was: no untilBytes, the suffix to the end", async () => {
      seedSidecar(seat, "gen-until", record);
      const head = await (await app.request(url(""))).json() as { generationId: string };
      expect(head).toEqual({ generationId: expect.any(String), sessionId: "gen-until", runtime: "claude-code", totalBytes: at(3) });
      expect(await (await app.request(url(`?sinceBytes=${at(1)}`))).json()).toEqual({
        generationId: head.generationId, sessionId: "gen-until", runtime: "claude-code", totalBytes: at(3), suffix: lines[1] + lines[2], truncated: false });
    });

    it.each([
      ["equal to sinceBytes", `?sinceBytes=${5}&untilBytes=5`],
      ["below sinceBytes", "?sinceBytes=5&untilBytes=4"],
      ["negative", "?sinceBytes=0&untilBytes=-1"],
      ["fractional", "?sinceBytes=0&untilBytes=1.5"],
      ["not a number", "?sinceBytes=0&untilBytes=abc"],
      ["empty", "?sinceBytes=0&untilBytes="],
      ["unsafe", `?sinceBytes=0&untilBytes=${Number.MAX_SAFE_INTEGER}0`],
      ["without sinceBytes", "?untilBytes=10"],
    ])("refuses an untilBytes %s with 400 invalid_until_bytes", async (_label, query) => {
      seedSidecar(seat, "gen-until", record);
      const res = await app.request(url(query));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_until_bytes" });
    });

    it("still answers record_truncated when sinceBytes is past the end, bound or not", async () => {
      seedSidecar(seat, "gen-until", record);
      const res = await app.request(url(`?sinceBytes=${at(3) + 1}&untilBytes=${at(3) + 10}`));
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ error: "record_truncated" });
    });
  });

  it("refuses LOUD (409 unsupported_runtime) when no sidecar record resolves — never an empty success", async () => {
    const res = await app.request(`/api/sessions/${encodeURIComponent("ghost@r")}/generation-record`);
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("unsupported_runtime");
    expect(body.message).toContain("ghost@r");
  });

  describe("omit: leave out whole lines of some types, keeping every offset", () => {
    const seat = "dev-omit@r";
    const url = (query: string) => `/api/sessions/${encodeURIComponent(seat)}/generation-record${query}`;
    const snap = (n: number) => JSON.stringify({ type: "file-history-snapshot", messageId: `m${n}`, snapshot: { files: "é".repeat(400) } }) + "\n";
    const say = (n: number) => JSON.stringify({ type: "user", sessionId: "gen-omit", message: { role: "user", content: `hello ${n}, a file-history-snapshot is mentioned` } }) + "\n";
    const lines = [say(0), snap(1), say(2), snap(3), say(4)];
    const record = lines.join("");
    const at = (i: number) => Buffer.byteLength(lines.slice(0, i).join(""));
    // A caller pads each marker back to the length it names; the result must be the record's own bytes, offset for offset.
    const restore = (suffix: string) => suffix.split("\n").map((l) => {
      try { const m = JSON.parse(l); if (m?.type === "openrig.omitted") return "#".repeat(m.bytes); } catch { /* a real line */ }
      return l;
    }).join("\n");
    const blank = (text: string, from: number, keep: number[]) => text.split("\n").map((l, k) => keep.includes(k + from) ? l : "#".repeat(Buffer.byteLength(l))).join("\n");

    it("serves each whole line of an omitted type as a short same-offset marker, and names what it left out", async () => {
      seedSidecar(seat, "gen-omit", record);
      const res = await app.request(url(`?sinceBytes=0&omit=file-history-snapshot`));
      expect(res.status).toBe(200);
      const body = await res.json() as { suffix: string; omit: string[]; totalBytes: number; truncated: boolean };
      expect(body).toMatchObject({ omit: ["file-history-snapshot"], totalBytes: at(5), truncated: false });
      const served = body.suffix.split("\n");
      expect(served[0]).toBe(say(0).trimEnd());
      expect(JSON.parse(served[1])).toEqual({ type: "openrig.omitted", omittedType: "file-history-snapshot", bytes: Buffer.byteLength(snap(1)) - 1 });
      expect(served[2]).toBe(say(2).trimEnd());
      expect(Buffer.byteLength(body.suffix)).toBeLessThan(at(5));
      // Padding the markers back gives the record's byte length line for line: every later offset is unchanged.
      const back = restore(body.suffix);
      expect(Buffer.byteLength(back)).toBe(at(5));
      expect(back).toBe(blank(record, 0, [0, 2, 4, 5]));
    });

    it("leaves the first segment of a read that starts mid-record, and an unterminated last line, as they are", async () => {
      const tail = snap(5).trimEnd();   // the record's last line, still being written
      seedSidecar(seat, "gen-omit", record + snap(9) + tail);
      // From the start of line 1 (a snapshot): the first segment could be a cut line, so it stays.
      const body = await (await app.request(url(`?sinceBytes=${at(1)}&omit=file-history-snapshot`))).json() as { suffix: string };
      const served = body.suffix.split("\n");
      expect(served[0]).toBe(snap(1).trimEnd());
      expect(JSON.parse(served[2]).type).toBe("openrig.omitted");   // line 3, whole inside the read
      expect(served.at(-1)).toBe(tail);
      expect(Buffer.byteLength(restore(body.suffix))).toBe(Buffer.byteLength(record + snap(9) + tail) - at(1));
    });

    it("keeps lines of other types, lines that only mention the type, and lines a marker wouldn't shorten", async () => {
      const short = JSON.stringify({ type: "attachment" }) + "\n";
      seedSidecar(seat, "gen-omit", say(0) + short + snap(1));
      const body = await (await app.request(url(`?sinceBytes=0&omit=attachment,file-history-snapshot`))).json() as { suffix: string; omit: string[] };
      const served = body.suffix.split("\n");
      expect(body.omit).toEqual(["attachment", "file-history-snapshot"]);
      expect(served[0]).toBe(say(0).trimEnd());     // mentions file-history-snapshot in its text; its type is user
      expect(served[1]).toBe(short.trimEnd());      // shorter than its marker would be
      expect(JSON.parse(served[2]).type).toBe("openrig.omitted");
    });

    it("works with untilBytes: the window and the served end stay in record bytes", async () => {
      seedSidecar(seat, "gen-omit", record);
      const body = await (await app.request(url(`?sinceBytes=${at(2)}&untilBytes=${at(4)}&omit=file-history-snapshot`))).json() as { suffix: string; untilBytes: number };
      expect(body.untilBytes).toBe(at(4));
      expect(Buffer.byteLength(restore(body.suffix))).toBe(at(4) - at(2));
    });

    it("without omit the answer has no omit field and every line as it is", async () => {
      seedSidecar(seat, "gen-omit", record);
      const body = await (await app.request(url(`?sinceBytes=0`))).json() as Record<string, unknown>;
      expect(body.omit).toBeUndefined();
      expect(body.suffix).toBe(record);
    });

    it.each([
      ["without sinceBytes", "?omit=attachment"],
      ["empty", "?sinceBytes=0&omit="],
      ["with an empty type", "?sinceBytes=0&omit=attachment,"],
      ["uppercase", "?sinceBytes=0&omit=Attachment"],
      ["with a space", "?sinceBytes=0&omit=a%20b"],
      ["too many types", `?sinceBytes=0&omit=${Array.from({ length: 9 }, (_, i) => `t${i}`).join(",")}`],
    ])("refuses an omit %s with 400 invalid_omit", async (_label, query) => {
      seedSidecar(seat, "gen-omit", record);
      const res = await app.request(url(query));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_omit" });
    });
  });

  describe("find: the lines that hold a literal, newest first, in bounded scans", () => {
    const seat = "dev-find@r";
    const url = (query: string) => `/api/sessions/${encodeURIComponent(seat)}/generation-record${query}`;
    const say = (n: number, t: string) => JSON.stringify({ type: "user", sessionId: "gen-find", message: { role: "user", content: `${n}: ${t} — 🦊` } }) + "\n";
    type Found = { find: string; hits: { offset: number; bytes: number; line?: string; head?: string; long?: true }[]; scannedFrom: number; done: boolean; totalBytes: number };

    it("answers each line holding it, either case, newest first, whole, with its offset; echoes find", async () => {
      const lines = [say(0, "a Zebra here"), say(1, "nothing"), say(2, "zebra twice zEBRA"), say(3, "zeb"), say(4, "ra")];
      const record = lines.join(""), at = (i: number) => Buffer.byteLength(lines.slice(0, i).join(""));
      seedSidecar(seat, "gen-find", record);
      const res = await app.request(url(`?sinceBytes=0&find=zebra`));
      expect(res.status).toBe(200);
      const body = await res.json() as Found;
      expect(body).toMatchObject({ find: "zebra", scannedFrom: 0, done: true, totalBytes: at(5) });
      expect(body.hits).toEqual([
        { offset: at(2), bytes: Buffer.byteLength(lines[2]) - 1, line: lines[2].trimEnd() },
        { offset: at(0), bytes: Buffer.byteLength(lines[0]) - 1, line: lines[0].trimEnd() },
      ]);
    });

    it("scans only below untilBytes (a resumed search), and stops at 60 lines with where to go on", async () => {
      const lines = Array.from({ length: 65 }, (_, i) => say(i, "zebra"));
      const at = (i: number) => Buffer.byteLength(lines.slice(0, i).join(""));
      seedSidecar(seat, "gen-find", lines.join(""));
      const first = await (await app.request(url(`?sinceBytes=0&find=zebra`))).json() as Found;
      expect(first.hits.map((h) => h.offset)).toEqual(Array.from({ length: 60 }, (_, k) => at(64 - k)));
      expect(first).toMatchObject({ done: false, scannedFrom: at(5) });
      expect(first.scannedAt).toBeUndefined();   // say() writes no timestamp
      const rest = await (await app.request(url(`?sinceBytes=0&untilBytes=${first.scannedFrom}&find=zebra`))).json() as Found;
      expect(rest.hits.map((h) => h.offset)).toEqual([at(4), at(3), at(2), at(1), at(0)]);
      expect(rest).toMatchObject({ done: true, scannedFrom: 0 });
    });

    it("stops a walk back through one very long line as soon as its reader has gone, unfinished", async () => {
      const { findInRecord } = await import("../src/routes/sessions.js");
      const { open } = await import("node:fs/promises");
      const dir = mkdtempSync(join(tmpdir(), "find-abort-")), file = join(dir, "long.jsonl");
      writeFileSync(file, `zebra ${"x".repeat(13 * 1024 * 1024)}\n`);
      const real = await open(file, "r"), size = (await real.stat()).size, ac = new AbortController();
      let reads = 0;
      const handle = { read: (...a: Parameters<typeof real.read>) => { if (++reads === 2) ac.abort(); return real.read(...a); } } as Pick<typeof real, "read">;
      try {
        const r = await findInRecord(handle, { since: 0, end: size, literal: "zebra", signal: ac.signal });
        expect(r).toMatchObject({ hits: [], done: false, scannedFrom: size });
        expect(reads).toBe(2);   // the chunk, then one piece of the walk: no more once it was aborted
      } finally { await real.close(); rmSync(dir, { recursive: true, force: true }); }
    });

    it("never passes its 4 MiB of lines: the hit that would is left for the next scan, which finds it", async () => {
      // 17 lines of about 250 KiB each, every one a hit: 16 fit in 4 MiB, the 17th would pass it.
      const big = (n: number) => say(n, `zebra ${"x".repeat(250 * 1024 - 80)}`);
      const lines = Array.from({ length: 17 }, (_, i) => big(i));
      const at = (i: number) => Buffer.byteLength(lines.slice(0, i).join(""));
      seedSidecar(seat, "gen-find", lines.join(""));
      const first = await (await app.request(url(`?sinceBytes=0&find=zebra`))).json() as Found;
      expect(first.hits.reduce((n, h) => n + (h.line !== undefined ? h.bytes : 4096), 0)).toBeLessThanOrEqual(4 * 1024 * 1024);
      expect(first.hits.length).toBe(16);
      expect(first).toMatchObject({ done: false, scannedFrom: at(1) });
      const rest = await (await app.request(url(`?sinceBytes=0&untilBytes=${first.scannedFrom}&find=zebra`))).json() as Found;
      expect(rest.hits.map((h) => h.offset)).toEqual([at(0)]);
      expect(rest).toMatchObject({ done: true });
    });

    it("says when the line it stopped at was written, so a page can say how far back it has looked", async () => {
      const dated = (n: number, t: string) => JSON.stringify({ type: "user", sessionId: "gen-find", timestamp: `2026-12-${String(10 + n).padStart(2, "0")}T08:00:00.000Z`, message: { role: "user", content: `${n}: ${t}` } }) + "\n";
      const lines = Array.from({ length: 65 }, (_, i) => dated(i % 20, "zebra"));
      seedSidecar(seat, "gen-find", lines.join(""));
      const body = await (await app.request(url(`?sinceBytes=0&find=zebra`))).json() as Found & { scannedAt?: string };
      expect(body.done).toBe(false);
      expect(body.scannedAt).toBe("2026-12-15T08:00:00.000Z");   // line 5: 5 % 20 = 5
    });

    it("takes the next line's time when the line it stopped at has none", async () => {
      const dated = (n: number) => JSON.stringify({ type: "user", sessionId: "gen-find", timestamp: `2026-12-${String(10 + n).padStart(2, "0")}T08:00:00.000Z`, message: { role: "user", content: `${n}: zebra` } }) + "\n";
      const undated = (n: number) => JSON.stringify({ type: "user", sessionId: "gen-find", message: { role: "user", content: `${n}: zebra` } }) + "\n";
      const lines = Array.from({ length: 65 }, (_, i) => (i === 5 ? undated(i) : dated(i % 20)));
      seedSidecar(seat, "gen-find", lines.join(""));
      const body = await (await app.request(url(`?sinceBytes=0&find=zebra`))).json() as Found & { scannedAt?: string };
      expect(body.scannedAt).toBe("2026-12-16T08:00:00.000Z");   // line 5 has none; line 6's
    });

    it("a hit that doesn't fit the budget ends the scan at once: the record isn't read again until the clock runs out", async () => {
      const { findInRecord } = await import("../src/routes/sessions.js");
      const { open } = await import("node:fs/promises");
      const dir = mkdtempSync(join(tmpdir(), "find-budget-")), file = join(dir, "big.jsonl");
      // 17 lines of about 250 KiB, every one a hit: 16 fit in 4 MiB, and the 17th ends the scan.
      writeFileSync(file, Array.from({ length: 17 }, (_, i) => `${i} zebra ${"x".repeat(250 * 1024 - 80)}\n`).join(""));
      const real = await open(file, "r"), size = (await real.stat()).size;
      let reads = 0;
      const handle = { read: (...a: Parameters<typeof real.read>) => { reads++; return real.read(...a); } } as Pick<typeof real, "read">;
      try {
        const t0 = Date.now();
        const r = await findInRecord(handle, { since: 0, end: size, literal: "zebra" });
        expect(r.hits.length).toBe(16); expect(r.done).toBe(false);
        expect(reads).toBeLessThanOrEqual(3);   // one read a chunk of this 4.25 MB record; before the stop flag, about 200 of the same chunk, for 2 s
        expect(Date.now() - t0).toBeLessThan(1500);
      } finally { await real.close(); rmSync(dir, { recursive: true, force: true }); }
    });

    it("keeps one answer within 4 MiB of lines (a slow link carries it in seconds) and goes on from there; nothing lost or twice", async () => {
      const big = (n: number) => JSON.stringify({ type: "user", sessionId: "gen-find", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: `deploy ${n} ` + "x".repeat(250 * 1024) }] } }) + "\n";
      const lines = Array.from({ length: 40 }, (_, i) => big(i));
      const at = (i: number) => Buffer.byteLength(lines.slice(0, i).join(""));
      seedSidecar(seat, "gen-find", lines.join(""));
      const seen: number[] = [];
      let until: number | undefined, answers = 0;
      for (;;) {
        const body = await (await app.request(url(`?sinceBytes=0${until !== undefined ? `&untilBytes=${until}` : ""}&find=deploy`))).json() as Found;
        answers++;
        expect(body.hits.reduce((n, h) => n + (h.line !== undefined ? h.bytes : 4096), 0)).toBeLessThanOrEqual(4 * 1024 * 1024 + 256 * 1024);
        seen.push(...body.hits.map((h) => h.offset));
        if (body.done) break;
        until = body.scannedFrom;
      }
      expect(seen).toEqual(Array.from({ length: 40 }, (_, k) => at(39 - k)));
      expect(answers).toBeGreaterThan(1);
    });

    it("answers a line too long to send by its offset, size and head, never skipping it", async () => {
      const long = JSON.stringify({ type: "assistant", sessionId: "gen-find", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(300 * 1024) + " zebra" }] } }) + "\n";
      const lines = [say(0, "zebra"), long, say(2, "horse")];
      seedSidecar(seat, "gen-find", lines.join(""));
      const body = await (await app.request(url(`?sinceBytes=0&find=zebra`))).json() as Found;
      expect(body.hits[0]).toMatchObject({ offset: Buffer.byteLength(lines[0]), bytes: Buffer.byteLength(long) - 1, long: true });
      expect(body.hits[0].line).toBeUndefined();
      expect(body.hits[0].head).toBe(long.slice(0, 4096));
      expect(body.hits[1]).toMatchObject({ offset: 0, line: lines[0].trimEnd() });
    });

    it("matches the literal's bytes, multi-byte and JSON-escaped text included", async () => {
      const lines = [say(0, 'a "quoted" word'), say(1, "ünï 🦊")];
      seedSidecar(seat, "gen-find", lines.join(""));
      const quoted = await (await app.request(url(`?sinceBytes=0&find=${encodeURIComponent('\\"quoted\\"')}`))).json() as Found;
      expect(quoted.hits.map((h) => h.offset)).toEqual([0]);
      const accents = await (await app.request(url(`?sinceBytes=0&find=${encodeURIComponent("ÜNÏ")}`))).json() as Found;
      expect(accents.hits).toEqual([]);   // ASCII letters fold; others match as written
    });

    it.each([
      ["without sinceBytes", "?find=zebra"],
      ["empty", "?sinceBytes=0&find="],
      ["too long", `?sinceBytes=0&find=${"z".repeat(257)}`],
      ["with omit", "?sinceBytes=0&omit=attachment&find=zebra"],
      ["with a line break", `?sinceBytes=0&find=${encodeURIComponent("zeb\nra")}`],
      ["with a carriage return", `?sinceBytes=0&find=${encodeURIComponent("zeb\rra")}`],
    ])("refuses a find %s with 400 invalid_find", async (_label, query) => {
      seedSidecar(seat, "gen-find", say(0, "zebra"));
      const res = await app.request(url(query));
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ error: "invalid_find" });
    });
  });

  // ROUND-2 (r2 R1 HIGH-2, row 66e74676): the raw generation-record read is a TERMINAL-CLASS
  // surface (raw conversation bytes, no transcript redaction) and must sit behind the same
  // bearer gate as its neighbors. 401 / 401 / 200 for missing / wrong / correct bearer; a
  // null-token (loopback) daemon passes through.
  it("R2 HIGH-2 — with a terminal bearer token configured: missing and wrong bearers are 401, the correct bearer is 200 [GREEN — terminalAuthGuard]", async () => {
    const stateDir2 = mkdtempSync(join(tmpdir(), "walk-genrec-auth-"));
    try {
      const db2 = createFullTestDb();
      const store2 = new ContextUsageStore(db2, { stateDir: stateDir2 });
      const authed = new Hono();
      authed.use("*", async (c, next) => {
        c.set("contextUsageStore" as never, store2 as never);
        c.set("terminalBearerToken" as never, "sekrit-token" as never);
        await next();
      });
      authed.route("/api/sessions", sessionAdminRoutes);
      const jsonl = join(stateDir2, "gen-z.jsonl");
      writeFileSync(jsonl, '{"x":1}\n');
      mkdirSync(join(stateDir2, "state", "context-usage"), { recursive: true });
      writeFileSync(join(stateDir2, "state", "context-usage", "dev-z@r.json"), JSON.stringify({ session_id: "gen-z", transcript_path: jsonl, context_window: { used_percentage: 5 } }));

      const url = `/api/sessions/${encodeURIComponent("dev-z@r")}/generation-record`;
      const missing = await authed.request(url);
      expect(missing.status).toBe(401);
      const wrong = await authed.request(url, { headers: { Authorization: "Bearer wrong" } });
      expect(wrong.status).toBe(401);
      const right = await authed.request(url, { headers: { Authorization: "Bearer sekrit-token" } });
      expect(right.status).toBe(200);
    } finally {
      rmSync(stateDir2, { recursive: true, force: true });
    }
  });

  it("null-token (loopback) daemon passes the generation-record read through — the existing no-auth tests are this mode", async () => {
    // The suite's other route tests run with no terminalBearerToken set and expect 200/409 —
    // that IS the null-token pass-through pin; this case just names the contract.
    const res = await app.request(`/api/sessions/${encodeURIComponent("nobody@r")}/generation-record`);
    expect([200, 409]).toContain(res.status);
  });

  it("refuses LOUD (409 record_unreadable) when the sidecar names a transcript that does not exist", async () => {
    seedSidecar("dev-y@r", "gen-y", "x\n");
    rmSync(join(stateDir, "gen-y.jsonl"));
    const res = await app.request(`/api/sessions/${encodeURIComponent("dev-y@r")}/generation-record`);
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string };
    expect(body.error).toBe("record_unreadable");
  });
});
