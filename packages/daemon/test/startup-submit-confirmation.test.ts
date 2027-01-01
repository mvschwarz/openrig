import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { outboxEntriesSchema } from "../src/db/migrations/027_outbox_entries.js";
import { seatDeliveryGuardSchema } from "../src/db/migrations/087_seat_delivery_guard.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { startupSubmissionEvidence, waitForClaudeInputBox } from "../src/domain/startup-submission-evidence.js";
import { COMMUNITY_FIRST_INPUT_BUDGET_BYTES, StartupOrchestrator, startupProofHeldBackWarning, type StartupInput } from "../src/domain/startup-orchestrator.js";
import { STARTUP_PROOF_INSTRUCTION_LINE } from "../src/domain/startup-proof.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// A mockable wrapper is needed because native ESM namespace exports are immutable.

describe("startup prompt submission", () => {
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  afterEach(() => { vi.restoreAllMocks(); for (const db of dbs.splice(0)) db.close(); });

  function fixture(lostEnters: number | ReadonlySet<number>, runtime = "claude-code", challengeOnly = false, realDelivery = false) {
    const db = createFullTestDb(); dbs.push(db); db.exec(outboxEntriesSchema.sql); db.exec(seatDeliveryGuardSchema.sql);
    const registry = new SessionRegistry(db), eventBus = new EventBus(db);
    const repo = new RigRepository(db), rig = repo.createRig("startup-submit");
    const node = repo.addNode(rig.id, "worker", { runtime });
    const name = "worker@startup-submit", session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    let composer = "", enters = 0;
    const submitted: string[] = [];
    const guard = new SeatDeliveryGuard(db, (target) => target === name || target === node.id
      ? { nodeId: node.id, session: name, occupant: null, pane: "%1" } : null);
    const tmux = {
      deliveryGuard: guard,
      hasSession: vi.fn(async () => true),
      hasSessionEnv: vi.fn(async () => false),
      probeSession: vi.fn(async () => ({ state: "present" as const })),
      listPanes: vi.fn(async () => [{ id: "%1", index: 0, cwd: "/fixture", width: 80, height: 24, active: true }]),
      getPanePid: vi.fn(async () => 4242),
      getPaneCommand: vi.fn(async () => runtime === "codex" ? "codex" : "claude"),
      sendText: vi.fn(async (_name: string, text: string) => { composer += text; return { ok: true as const }; }),
      sendKeys: vi.fn(async (_name: string, keys: string[]) => {
        expect(keys).toEqual(["Enter"]);
        if (typeof lostEnters === "number" ? ++enters > lostEnters : !lostEnters.has(++enters)) { submitted.push(composer); composer = ""; }
        return { ok: true as const }; // successful tmux command can still leave input staged
      }),
      capturePaneContent: vi.fn(async (_target: string, scrollback = 50): Promise<string | null> => {
        const screen = `Previous turn\n────────────────────\n❯ ${composer}\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n✔ Update installed · Restart to apply\n`;
        // tmux -S includes the selected scrollback plus the visible pane (24 rows here).
        return screen.split("\n").slice(-(scrollback + 24)).join("\n");
      }),
    };
    const role = Array.from({ length: 100 }, (_, i) => `Startup instruction ${i}: read the assigned project source.`).join("\n");
    const readFile = vi.fn((_path: string) => role);
    const sleep = vi.fn(async (_ms: number) => {});
    const nativeAdapter = new ClaudeCodeAdapter({ tmux: tmux as unknown as TmuxAdapter, sleep,
      fsOps: { readFile, writeFile: vi.fn(), exists: () => false, mkdirp: vi.fn(), copyFile: vi.fn(), homedir: "/fixture/home" } });
    const adapter = {
      runtime, project: vi.fn(async () => ({ projected: [], skipped: [], failed: [], warnings: [] as string[] })),
      deliverStartup: vi.fn(realDelivery ? nativeAdapter.deliverStartup.bind(nativeAdapter) : async () => ({ delivered: 0, failed: [] })),
      launchHarness: vi.fn(async () => ({ ok: true })), checkReady: vi.fn(async () => ({ ready: true })),
    } as unknown as RuntimeAdapter;
    const orch = new StartupOrchestrator({ db, sessionRegistry: registry, eventBus,
      tmuxAdapter: tmux as unknown as TmuxAdapter, readFile, sleep,
      listProcesses: async () => [{ pid: 4242, ppid: 1, pgid: 4242, tpgid: 4242,
        executableName: "codex", command: "codex", argv: ["codex"], startedAt: "Tue Oct 20 05:00:01 2026" }] });
    const start = (overrides: Partial<StartupInput> = {}) => orch.startNode({ rigId: rig.id, nodeId: node.id, sessionId: session.id,
      binding: { id: "binding", nodeId: node.id, tmuxSession: name, tmuxPane: "%1", tmuxWindow: null,
        cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture" },
      adapter, plan: { runtime: "claude-code", cwd: "/fixture", entries: [], startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] },
      resolvedStartupFiles: challengeOnly ? [] : [{ path: "role.md", absolutePath: "/fixture/role.md", ownerRoot: "/fixture", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
      startupActions: challengeOnly ? [{ type: "startup_proof", value: "authenticated", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }] : [{ type: "send_text", builtin: "session_identity", value: "OpenRig session identity: worker@startup-submit", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
      isRestore: false, ...overrides,
    });
    // A message to the seat goes through the daemon's own transport (startup has its own), with its default draft delivery.
    const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: tmux as unknown as TmuxAdapter,
      eventBus, sleep, deliverOverDraft: () => true });
    const send = (text: string) => transport.send(name, text);
    return { db, session, tmux, adapter, readFile, sleep, submitted, start, send, composer: () => composer };
  }

  const file = (name: string, required = true, deliveryHint = "send_text" as "send_text" | "auto" | "guidance_merge"): StartupInput["resolvedStartupFiles"][number] => ({
    path: name, absolutePath: `/fixture/${name}`, ownerRoot: "/fixture", deliveryHint, required, appliesOn: ["fresh_start", "restore"],
  });

  describe("remaining Claude startup files (#729)", () => {
    it.each(["claude-code", "codex", "pi"])("#736 labels an unavailable post-delivery readiness observation independently (%s)", async runtime => {
      const f = fixture(0, runtime);
      f.adapter.checkReady = vi.fn().mockResolvedValueOnce({ ready: true }).mockRejectedValueOnce(new Error("fixture observation unavailable"));
      const result = await f.start();
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", warnings: [
        "Post-delivery runtime state is unverified in worker@startup-submit: fixture observation unavailable",
      ] });
      expect(f.adapter.checkReady).toHaveBeenCalledTimes(2);
      expect(f.submitted).toHaveLength(1);
    });
    it("checks a lost Enter on each later file, with one paste per body and preserved order", async () => {
      // The actual Claude adapter delivers these files on the parent; a no-op mock would hide the gap.
      const f = fixture(new Set([2, 4]), "claude-code", false, true);
      // first.md fills the first input to its size budget, so second.md and third.md stay later startup inputs.
      f.readFile.mockImplementation(p => p.endsWith("first.md") ? `Body of ${p}\n${"f".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : `Body of ${p}`);
      const result = await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md"), file("third.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.warnings).toBeUndefined();
      expect(f.tmux.sendText).toHaveBeenCalledTimes(3);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(5);
      expect(f.submitted).toEqual(f.tmux.sendText.mock.calls.map(c => c[1]));
      expect(f.submitted[0]).toContain("first.md");
      expect(f.submitted.slice(1)).toEqual(["Body of /fixture/second.md", "Body of /fixture/third.md"]);
    });

    it("reports a later file still staged after its retries without failing startup", async () => {
      const f = fixture(new Set([2, 3, 4]), "claude-code", false, true);
      // first.md fills the first input to its size budget, so second.md stays a later startup input.
      f.readFile.mockImplementation(p => p.endsWith("first.md") ? `${p}\n${"f".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : p);
      const result = await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(result.warnings).toEqual([expect.stringContaining("press Enter in that pane")]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(4);
      expect(f.submitted).toHaveLength(1);
      expect(f.composer()).toBe("/fixture/second.md");
    });

    // A message sent while a seat starts waits for its startup to finish (the seat's lease), and startup can finish with its
    // own text still staged. That text is OpenRig's: the message is typed as its own input after it, never joined onto it
    // as a person's draft would be.
    it("a message sent during startup is typed as its own input after the startup text left staged", async () => {
      const f = fixture(new Set([2, 3, 4]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p.endsWith("first.md") ? `${p}\n${"f".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : p);
      expect(await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md")] })).toMatchObject({ startupStatus: "ready", submission: { status: "staged" } });
      expect(f.composer()).toBe("/fixture/second.md");
      // Nobody has typed at the seat's terminal since startup's paste (tmux's client activity), as #14 checks.
      Object.assign(f.tmux, { lastClientActivity: vi.fn(async () => null) });
      const sent = await f.send("A person's question");
      expect(f.submitted.slice(1)).toEqual(["/fixture/second.md", "A person's question"]);
      expect(sent).toMatchObject({ ok: true, ownPasteSubmitted: true });
      expect(sent.warning).toContain("OpenRig first submitted its own earlier message");
    });

    // A later startup paste that fails before any input (its temp file or tmux buffer) leaves the box as it was, so the
    // text an earlier startup left staged there is still OpenRig's.
    it("a startup paste that fails before any input keeps the text left staged before as OpenRig's", async () => {
      const f = fixture(new Set([2, 3, 4]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p.endsWith("first.md") ? `${p}\n${"f".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : p);
      expect(await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md")] })).toMatchObject({ startupStatus: "ready", submission: { status: "staged" } });
      // The next startup's paste fails before any input.
      const pastes = f.tmux.sendText.mock.calls.length;
      f.tmux.sendText.mockResolvedValueOnce({ ok: false, code: "send_failed", message: "tmux load-buffer failed", inputIssued: false } as never);
      await f.start();
      expect(f.tmux.sendText).toHaveBeenCalledTimes(pastes + 1);
      expect(f.composer()).toBe("/fixture/second.md");
      Object.assign(f.tmux, { lastClientActivity: vi.fn(async () => null) });
      const sent = await f.send("A person's question");
      expect(f.submitted.slice(1)).toEqual(["/fixture/second.md", "A person's question"]);
      expect(sent).toMatchObject({ ok: true, ownPasteSubmitted: true });
    });

    // Startup's own check after its Enter can't always read the input box (its closing rule not drawn yet, as while Claude is
    // still drawing), so startup ends unverified with its text possibly still in the box. A message sent next is typed as its
    // own input after that text once the box shows exactly it, and alone when the text went in.
    const unreadableDuringStartup = (f: ReturnType<typeof fixture>) => {
      const drawn = f.tmux.capturePaneContent.getMockImplementation()!;
      let boxDrawn = false;
      f.tmux.capturePaneContent.mockImplementation(async (target: string, lines?: number) =>
        boxDrawn ? drawn(target, lines) : `Previous turn\n────────────────────\n❯ ${f.composer()}\n`);
      return () => { boxDrawn = true; };
    };

    it("a message sent after a startup that ended unverified, its text still in the box, is typed as its own input", async () => {
      const f = fixture(new Set([2]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p.endsWith("first.md") ? `${p}\n${"f".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : p);
      const drawBox = unreadableDuringStartup(f);
      expect(await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md")] })).toMatchObject({ startupStatus: "ready", submission: { status: "unverified" } });
      expect(f.composer()).toBe("/fixture/second.md");
      drawBox();
      Object.assign(f.tmux, { lastClientActivity: vi.fn(async () => null) });
      const sent = await f.send("A person's question");
      expect(f.submitted.slice(1)).toEqual(["/fixture/second.md", "A person's question"]);
      expect(sent).toMatchObject({ ok: true, ownPasteSubmitted: true });
    });

    it("control: after a startup that ended unverified with its text gone in, a message is typed alone", async () => {
      const f = fixture(0, "claude-code", false, true);
      f.readFile.mockImplementation(p => p.endsWith("first.md") ? `${p}\n${"f".repeat(COMMUNITY_FIRST_INPUT_BUDGET_BYTES)}` : p);
      const drawBox = unreadableDuringStartup(f);
      expect(await f.start({ resolvedStartupFiles: [file("first.md"), file("second.md")] })).toMatchObject({ startupStatus: "ready", submission: { status: "unverified" } });
      expect(f.composer()).toBe("");
      drawBox();
      Object.assign(f.tmux, { lastClientActivity: vi.fn(async () => null) });
      const before = f.submitted.length;
      const sent = await f.send("A person's question");
      expect(f.submitted.slice(before)).toEqual(["A person's question"]);
      expect(sent.ok).toBe(true);
      expect(sent.ownPasteSubmitted).toBeUndefined();
    });

    it("a message to a seat whose startup input went in is typed alone, as before", async () => {
      const f = fixture(0, "claude-code", false, true);
      expect(await f.start()).toMatchObject({ startupStatus: "ready" });
      const before = f.submitted.length;
      const sent = await f.send("A person's question");
      expect(f.submitted.slice(before)).toEqual(["A person's question"]);
      expect(sent.ok).toBe(true);
      expect(sent.ownPasteSubmitted).toBeUndefined();
    });

    it.each(["send_text", "auto"] as const)("checks a single %s file without an identity action", async hint => {
      const f = fixture(1, "claude-code", false, true);
      expect(await f.start({ startupActions: [], resolvedStartupFiles: [file(hint === "auto" ? "context.txt" : "role.md", true, hint)] })).toMatchObject({ ok: true });
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
      expect(f.submitted).toHaveLength(1);
    });

    it("keeps prelaunch delivery before harness launch and adds only the bounded check delay", async () => {
      const f = fixture(0, "claude-code", false, true);
      await f.start({ startupActions: [], resolvedStartupFiles: [file("CLAUDE.md", true, "guidance_merge"), file("role.md")] });
      expect(f.adapter.deliverStartup).toHaveBeenCalledTimes(2);
      expect(vi.mocked(f.adapter.deliverStartup).mock.calls[0]![0].map(f => f.path)).toEqual(["CLAUDE.md"]);
      expect(vi.mocked(f.adapter.deliverStartup).mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(f.adapter.launchHarness).mock.invocationCallOrder[0]!);
      expect(f.sleep.mock.calls).toEqual([[200], [200]]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    });

    it("checks remaining restore files after the existing bundled preload", async () => {
      const f = fixture(new Set([2]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p);
      await f.start({ isRestore: true, skipHarnessLaunch: true, resumeToken: "fixture-original", resolvedStartupFiles: [file("first.md"), file("second.md")], startupActions: [
        { type: "send_text", value: "Restore context", phase: "after_ready", appliesOn: ["restore"], idempotent: true },
      ] });
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
      expect(f.submitted[0]).toContain("Restore context");
      expect(f.submitted[1]).toBe("/fixture/second.md");
    });

    it("keeps an earlier staged observation and other warnings after a later file clears", async () => {
      const f = fixture(new Set([1, 2, 3]), "claude-code", false, true);
      f.readFile.mockImplementation(p => p);
      vi.mocked(f.adapter.project).mockResolvedValue({ projected: [], skipped: [], failed: [], warnings: ["Existing projection warning"] });
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("first.md"), file("second.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(result.warnings).toEqual(["Existing projection warning", expect.stringContaining("press Enter in that pane")]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(4);
      expect(f.composer()).toBe("");
    });

    it.each(["null", "throw", "different"])("retains earlier %s uncertainty after a successful file without claiming staging", async mode => {
      const f = fixture(0, "claude-code", false, true);
      if (mode === "throw") f.tmux.capturePaneContent.mockRejectedValueOnce(new Error("capture unavailable"));
      else f.tmux.capturePaneContent.mockResolvedValueOnce(mode === "null" ? null : "❯ a different body\n────────────────────\n? for shortcuts");
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("first.md"), file("second.md")] });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
      expect(result.warnings).toEqual([expect.stringContaining("Startup submission unverified")]);
      expect(result.warnings!.join()).not.toContain("press Enter");
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])("preserves required=%s read failures and still attempts the following file", async required => {
      const f = fixture(0, "claude-code", false, true);
      f.readFile.mockImplementation(p => { if (p.endsWith("missing.md")) throw new Error("missing file"); return p; });
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("missing.md", required), file("last.md")] });
      expect(result.ok).toBe(!required);
      if (!result.ok) expect(result.errors).toEqual(["Post-launch file delivery failed: missing.md: missing file"]);
      expect(f.submitted).toEqual(["/fixture/last.md"]);
    });

    it.each([false, true])("preserves required=%s transport errors and retains an earlier unknown observation", async required => {
      const f = fixture(0, "claude-code", false, true);
      f.tmux.capturePaneContent.mockResolvedValueOnce(null);
      const send = f.tmux.sendText.getMockImplementation()!;
      f.tmux.sendText.mockImplementationOnce(send).mockRejectedValueOnce(new Error("paste unavailable"));
      const result = await f.start({ startupActions: [], resolvedStartupFiles: [file("first.md"), file("bad.md", required)] });
      expect(result.ok).toBe(!required);
      expect(result.warnings).toEqual([expect.stringContaining("unverified")]);
      if (!result.ok) expect(result.errors).toEqual(["Post-launch file delivery failed: bad.md: paste unavailable"]);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    });

    it("leaves non-Claude remaining files with their adapter and no observation", async () => {
      const f = fixture(0, "codex", false, true);
      expect(await f.start({ startupActions: [], resolvedStartupFiles: [file("role.md")] })).toMatchObject({ ok: true });
      expect(f.adapter.deliverStartup).toHaveBeenCalledTimes(2);
      expect(f.tmux.capturePaneContent).not.toHaveBeenCalled();
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    });
  });

  it("retries only Enter when the initial startup paste is still staged", async () => {
    const f = fixture(1);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([f.tmux.sendText.mock.calls[0]![1]]);
    expect(f.composer()).toBe("");
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready'").get() as { payload: string };
    expect(JSON.parse(event.payload).submission).toBeUndefined();
  });

  it("does not retry a normal submission", async () => {
    const f = fixture(0);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toHaveLength(1);
  });

  it("keeps startup ready with an actionable staged warning after two guarded retries", async () => {
    const f = fixture(Infinity);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged", warning: expect.stringContaining("press Enter in that pane") } });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    // The Enter after the paste, then at most two guarded retries; the text is never pasted again.
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
    expect(f.submitted).toEqual([]);
    expect(f.db.prepare("SELECT startup_status FROM sessions WHERE id = ?").get(f.session.id)).toEqual({ startup_status: "ready" });
  });

  it("submits on the second guarded retry when the first Enter is lost again, with no warning", async () => {
    const f = fixture(2);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.warnings).toBeUndefined();
    expect(result.submission).toBeUndefined();
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
    expect(f.submitted).toHaveLength(1);
  });

  it("sends no further Enter once the composer holds something other than the startup text", async () => {
    const f = fixture(Infinity);
    const sendKeys = f.tmux.sendKeys.getMockImplementation()!;
    let presses = 0;
    f.tmux.sendKeys.mockImplementation(async (name: string, keys: string[]) => {
      const result = await sendKeys(name, keys);
      if (++presses === 2) { // the first retry's Enter is lost and the person starts typing
        f.tmux.capturePaneContent.mockResolvedValue(
          "Previous turn\n────────────────────\n❯ a draft typed by the person\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n");
      }
      return result;
    });
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(result.warnings).toEqual([expect.stringContaining("Startup submission unverified")]);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
  });

  it.each(["paste again to expand                                     ● high · /effort", "paste again to expand  ◐ medium · /effort", "-- INSERT -- ⏵⏵ auto mode on (shift+tab to cy", "-- INSERT -- paste again to expand", "⏵⏵ accept edits on (shi"])("verifies a healthy launch under the %s footer without a warning", async footer => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(async () => `Previous turn\n────────────────────\n❯ ${f.composer()}\n────────────────────\n  ${footer}\n`);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.warnings).toBeUndefined();
    expect(result.submission).toBeUndefined();
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("uses the guarded recheck when the composer changes before the retry", async () => {
    const f = fixture(Infinity);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture)
      .mockResolvedValueOnce("A different question\n❯ 1. Continue\n  2. Cancel\n");
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "staged" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toEqual([]);
  });

  it("does not retry an old prompt echoed above the current empty composer", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(async () => `❯ ${f.submitted[0]}\nResponse\n❯ \n────────────────────\n`);
    expect(await f.start()).toMatchObject({ ok: true });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it.each([null, "", "   "])("does not claim checked submission from unavailable capture %j", async (pane) => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(pane);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [expect.stringContaining("capture is unavailable")] } });
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready' ORDER BY seq DESC LIMIT 1").get() as { payload: string };
    expect(JSON.parse(event.payload).submission).toMatchObject({ status: "unverified", reasons: [expect.stringContaining("capture is unavailable")],
      diagnostics: [{ retry: "not_run", observations: [{ phase: "initial" }] }] });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("lets the seat continue with an unverified post-retry capture, without a third Enter", async () => {
    const f = fixture(1);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture).mockResolvedValueOnce(null);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [expect.stringContaining("after the guarded retry")] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toHaveLength(1);
  });

  it("reports a thrown capture as unverified and lets the seat continue", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockRejectedValue(new Error("fixture capture unavailable"));
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", reasons: [expect.stringContaining("fixture capture unavailable")] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("does not fail on an unavailable guarded recheck and final capture", async () => {
    const f = fixture(1);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockResolvedValue(null);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it.each(["initial", "guarded recheck"])("does not retry a different body sharing the startup header at %s", async (point) => {
    const f = fixture(Infinity);
    const original = f.tmux.capturePaneContent.getMockImplementation()!;
    const different = "❯ OpenRig session identity: worker@startup-submit\nA different body, left for the operator.\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n";
    f.tmux.capturePaneContent.mockResolvedValue(different);
    if (point === "guarded recheck") f.tmux.capturePaneContent.mockImplementationOnce(original);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
  });

  it("does not retry a stale echo with no current composer", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(async () => `❯ ${f.submitted[0]}\nWorking…\nEsc to interrupt\n`);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toHaveLength(1);
  });

  it("does not treat a matching echo ending in a rule without composer footer as staged", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementation(async () => `❯ ${f.submitted[0]}\n────────────────────\nWorking… Esc to interrupt\n`);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  // A startup prompt can contain a rule and then a line that begins like a mode bar. Those lines sit inside the composer,
  // so they are not its closing rule, and a prompt that is still staged must not read as submitted.
  describe("a rule and a mode-bar line inside the startup prompt text", () => {
    const text = "\n──────────\n⏵⏵ not a mode bar, part of the prompt";
    const startWith = async (footer: string) => {
      const f = fixture(Infinity);
      f.tmux.capturePaneContent.mockImplementation(async () => `Previous turn\n❯ ${f.composer()}\n────────────────────\n  ${footer}\n`);
      const result = await f.start({ resolvedStartupFiles: [],
        startupActions: [{ type: "send_text", value: text, phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }] });
      return { f, result };
    };

    it("warns that the prompt is still staged under a footer the check recognises", async () => {
      const { f, result } = await startWith("? for shortcuts");
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged", warning: expect.stringContaining("press Enter in that pane") } });
      expect(f.submitted).toEqual([]);
    });

    it("keeps the warning, as unverified, under a footer it does not recognise", async () => {
      const { f, result } = await startWith("-- NORMAL --");
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
      expect(result.warnings).toEqual(expect.arrayContaining([expect.stringContaining("Startup submission unverified")]));
      expect(f.submitted).toEqual([]);
    });
  });

  // The Claude proof line follows only a startup prompt observed as submitted; it is never typed onto
  // pending input (controls from a review).
  const proofActions = (identity: boolean): StartupInput["startupActions"] => [
    ...(identity ? [{ type: "send_text" as const, builtin: "session_identity" as const, value: "OpenRig session identity: fixture", phase: "after_ready" as const, appliesOn: ["fresh_start" as const], idempotent: true }] : []),
    { type: "startup_proof", value: "authenticated", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
  ];
  const transientFrames = JSON.parse(readFileSync(new URL("./fixtures/claude-startup-paste-2.1.289.json", import.meta.url), "utf8")) as Array<{
    name: string; pane: string; expected: "clear" | "unverified";
  }>;
  it.each(transientFrames)("gates the proof line on the 2.1.289 $name capture", async frame => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockResolvedValue(frame.pane);
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(frame.expected === "clear" ? 2 : 1);
    expect(f.submitted.includes(STARTUP_PROOF_INSTRUCTION_LINE)).toBe(frame.expected === "clear");
    if (frame.expected === "unverified") expect(result).toMatchObject({ submission: { status: "unverified" } });
  });
  // Claude Code 2.1.289 can take Enter after the first look: in an all-claude native run every seat's first look
  // showed its startup prompt still collapsed ("[Pasted text #1 +95 lines]" on one seat, +M counting the prompt's
  // newlines), and each seat accepted that prompt moments later with no second Enter. Composer crops in 2.1.289's
  // shape, with the live composer's no-break space after the marker.
  const pasteHint = "  paste again to expand                                     ◐ medium · /effort";
  const composerCrop = (body: string) => `❯ ${body}\n${"─".repeat(80)}\n${pasteHint}\n`;
  const newlines = (text: string) => text.split("\n").length - 1;
  const ownPaste = (sent: string) => composerCrop(`[Pasted text #1 +${newlines(sent)} lines]`);
  const sentPrompt = (f: ReturnType<typeof fixture>) => f.tmux.sendText.mock.calls[0]![1];
  for (const identity of [false, true]) {
    const path = identity ? "identity" : "challenge-only";
    it(`confirms a ${path} prompt that Claude accepts after the first look, then sends the proof line`, async () => {
      const f = fixture(0, "claude-code", !identity);
      f.tmux.capturePaneContent.mockImplementationOnce(async () => ownPaste(sentPrompt(f)))
        .mockResolvedValueOnce(composerCrop("Press up to edit queued messages"));
      const result = await f.start({ startupActions: proofActions(identity) });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.ok && result.submission).toBeUndefined();
      expect(f.submitted).toHaveLength(2);
      expect(f.submitted[1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2); // one Enter per submission; the startup prompt's is not repeated
    });
  }
  // The seat's runtime scopes the composer region, so an earlier transcript line carrying another
  // harness's glyph does not read our own collapsed paste as ambiguous (review on #635).
  it("confirms a Claude seat's own paste with an earlier Codex-glyph transcript line", async () => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => `› an earlier transcript line\n${ownPaste(sentPrompt(f))}`)
      .mockResolvedValueOnce(composerCrop("Press up to edit queued messages"));
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.submitted).toHaveLength(2);
    expect(f.submitted[1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
  });
  // Only our own collapsed paste earns another look. Anything else keeps its first-look verdict even if the
  // composer clears a moment later, because a person may have cleared it (a reviewer's constructed controls).
  const foreignFirstLooks: Array<[string, (sent: string) => string]> = [
    ["a person's draft", () => composerCrop("a person's draft")],
    ["a collapsed paste of another length", sent => composerCrop(`[Pasted text #1 +${newlines(sent) + 1} lines]`)],
    ["our paste inside a person's draft", sent => composerCrop(`a person's draft [Pasted text #1 +${newlines(sent)} lines]`)],
  ];
  it.each(foreignFirstLooks)("keeps %s unverified with no second look, even if the composer then clears", async (_name, firstLook) => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => firstLook(sentPrompt(f)));
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(f.submitted.includes(STARTUP_PROOF_INSTRUCTION_LINE)).toBe(false);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
  });
  // Our collapsed paste is looked at again, 200 ms apart, at most this many times per send.
  const SETTLE_LOOKS = 25;
  it("keeps our collapsed paste unverified if it never clears, with both ends of the wait in the diagnostic", async () => {
    const f = fixture(0, "claude-code", true);
    f.tmux.capturePaneContent.mockImplementation(async () => ownPaste(sentPrompt(f)));
    const result = await f.start({ startupActions: proofActions(false) });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified", reasons: [
      "Startup submission is unverified: the current composer does not positively match the complete prompt.",
      startupProofHeldBackWarning("the input box did not clearly show the prompt as submitted"),
    ] } });
    expect(f.submitted.includes(STARTUP_PROOF_INSTRUCTION_LINE)).toBe(false);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1 + SETTLE_LOOKS);
    // paste to Enter, Enter to the first look, then the re-looks: about 5 s per send, never unbounded
    expect(f.sleep.mock.calls).toEqual(Array.from({ length: 2 + SETTLE_LOOKS }, () => [200]));
    expect(result.ok && result.submission?.diagnostics).toMatchObject([{ retry: "not_run", observations: [
      { phase: "initial", look: 0, reason: "extracted_text_mismatch" },
      { phase: "initial", look: SETTLE_LOOKS, reason: "extracted_text_mismatch" },
    ] }]);
  });
  // Claude Code 2.1.330: a fresh seat's first paste stayed as a lone label whose count didn't match the
  // newlines sent, its Enter lost. With nobody having typed since the paste, that label is ours: Enter is pressed again.
  const nobodyTyped = (f: ReturnType<typeof fixture>, last: number | null = null) =>
    Object.assign(f.tmux, { lastClientActivity: vi.fn(async () => last) });
  const otherCount = (sent: string) => composerCrop(`[Pasted text #1 +${newlines(sent) + 1} lines]`);
  it("presses Enter again for a lone paste label of another count when nothing was typed since the paste", async () => {
    const f = fixture(1);
    nobodyTyped(f);
    f.tmux.capturePaneContent.mockImplementation(async () => f.submitted.length ? composerCrop("") : otherCount(sentPrompt(f)));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.submitted).toHaveLength(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
  });
  // A kernel seat's failing start (Claude Code 2.1.355 and 2.1.356): the look after the startup Enter found Claude's input box
  // drawn with only its `Try "…"` suggestion, our paste not drawn yet. Claude then drew the paste as a label one line longer
  // than the text sent, its Enter taken into the paste, and never sent it. The suggestion is a transient that is looked at
  // again; the label then gets the guarded Enter. A suggestion that stays gets no Enter.
  const freshBox = (body: string) => [" ▐▛███▛█   Claude Code v2.1.356", "▝▜██████▀  Sonnet 5.6 · Claude subscription",
    " ▝▝   ▝▝   ~/project", "", `${"─".repeat(56)} worker@startup-submit ─`, `❯ ${body}`, "─".repeat(80),
    "  ⏵⏵ auto mode on (shift+tab to cycle)", ""].join("\n");
  it("looks again at an input box with only Claude's suggestion, then presses Enter again on the label that took the Enter", async () => {
    const f = fixture(1);
    nobodyTyped(f);
    let looks = 0;
    f.tmux.capturePaneContent.mockImplementation(async () => f.submitted.length ? freshBox("")
      : ++looks === 1 ? freshBox('Try "fix lint errors"') : freshBox(`[Pasted text #1 +${newlines(sentPrompt(f)) + 1} lines]`));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([sentPrompt(f)]);
  });
  it("presses nothing more for an input box that keeps only Claude's suggestion, and stays unverified", async () => {
    const f = fixture(1);
    nobodyTyped(f);
    f.tmux.capturePaneContent.mockImplementation(async () => freshBox('Try "fix lint errors"'));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1 + SETTLE_LOOKS);
  });
  it("reports a lone label that never clears after its Enter retries as still staged, to press Enter", async () => {
    const f = fixture(99);
    nobodyTyped(f);
    f.tmux.capturePaneContent.mockImplementation(async () => otherCount(sentPrompt(f)));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1 + 2);
    expect(f.submitted).toHaveLength(0);
  });
  it("leaves a lone label of another count unverified, with no second Enter, when the terminal was used since the paste", async () => {
    const f = fixture(99);
    nobodyTyped(f, Date.now() + 60_000);
    f.tmux.capturePaneContent.mockImplementation(async () => otherCount(sentPrompt(f)));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  // Nobody had typed when startup first looked after its Enter, then a person pasted during the looks that follow: the lone
  // label in the box may now be theirs. Whether the terminal was used is read again right before the guarded Enter, so
  // nothing is pressed on it, and the start is reported unverified with why.
  it("presses no guarded Enter on a lone label when the terminal was used during the looks after the paste", async () => {
    const f = fixture(99);
    let reads = 0;
    Object.assign(f.tmux, { lastClientActivity: vi.fn(async () => (reads++ === 0 ? null : Date.now() + 60_000)) });
    f.tmux.capturePaneContent.mockImplementation(async () => otherCount(sentPrompt(f)));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
    expect(result.ok && result.submission?.reasons).toContain("Startup submission is unverified: the terminal was used after OpenRig's paste, so the collapsed paste label in the input box may not be OpenRig's, and nothing more was pressed.");
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.submitted).toHaveLength(0);
  });
  // The control: with nobody typing at any read, the same label still gets its guarded Enter.
  it("control: the same lone label gets its guarded Enter when nobody typed at either read", async () => {
    const f = fixture(1);
    nobodyTyped(f);
    f.tmux.capturePaneContent.mockImplementation(async () => f.submitted.length ? composerCrop("") : otherCount(sentPrompt(f)));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
  });
  // A daemon started from a person's Claude Code inside tmux: startup couldn't find the composer's closing rule
  // after its own first paste. Claude's own records then decide: its UserPromptSubmit hook, or the conversation it saves once it
  // takes a prompt. Shown not taken: exactly one more Enter, no re-paste. Taken, even late: nothing more. Unreadable: nothing more.
  describe("a fresh Claude's own first paste on a screen startup can't read", () => {
    const unreadable = (body: string) => `Previous turn\n❯ ${body}\n  ⏵⏵ auto mode on (shift+tab to cycle)\n`;
    const conversation = "11111111-2222-3333-4444-555555555555";
    let home = "", prior: string | undefined;
    afterEach(() => {
      if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = prior;
      if (home) rmSync(home, { recursive: true, force: true });
      home = "";
    });
    const claudeHome = (f: ReturnType<typeof fixture>) => {
      prior = process.env.CLAUDE_CONFIG_DIR;
      home = mkdtempSync(join(tmpdir(), "startup-unreadable-"));
      mkdirSync(join(home, "projects", "p"), { recursive: true });
      process.env.CLAUDE_CONFIG_DIR = home;
      f.db.prepare("UPDATE sessions SET resume_type = 'claude_id', resume_token = ? WHERE id = ?").run(conversation, f.session.id);
      return () => writeFileSync(join(home, "projects", "p", `${conversation}.jsonl`), "{}\n");
    };
    it("presses exactly one more Enter when Claude saved no conversation, then confirms by the conversation it saves", async () => {
      const f = fixture(1);
      nobodyTyped(f);
      const save = claudeHome(f);
      f.tmux.capturePaneContent.mockImplementation(async () => unreadable(f.composer()));
      const press = f.tmux.sendKeys.getMockImplementation()!;
      f.tmux.sendKeys.mockImplementation(async (name: string, keys: string[]) => {
        const result = await press(name, keys);
        if (f.submitted.length) save();
        return result;
      });
      const result = await f.start();
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.ok && result.submission).toBeUndefined();
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
      expect(f.submitted).toHaveLength(1);
    });
    it("presses nothing more when Claude saves the conversation late, within the wait", async () => {
      const f = fixture(0);
      nobodyTyped(f);
      const save = claudeHome(f);
      f.tmux.capturePaneContent.mockImplementation(async () => unreadable(""));
      let waits = 0;
      f.sleep.mockImplementation(async (ms: number) => { if (ms === 500 && ++waits === 4) save(); });
      const result = await f.start();
      expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(result.ok && result.submission).toBeUndefined();
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
      expect(f.submitted).toHaveLength(1);
    });
    it("presses nothing more when Claude's records can't be read (no conversation id), and stays unverified", async () => {
      const f = fixture(1);
      nobodyTyped(f);
      f.tmux.capturePaneContent.mockImplementation(async () => unreadable(f.composer()));
      const result = await f.start();
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    });
    it("presses nothing more when the terminal was used since the paste", async () => {
      const f = fixture(1);
      nobodyTyped(f, Date.now() + 60_000);
      claudeHome(f);
      f.tmux.capturePaneContent.mockImplementation(async () => unreadable(f.composer()));
      const result = await f.start();
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
      expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    });
  });
  it("hands our collapsed paste that settles to the staged prompt to the guarded Enter-only retry", async () => {
    const f = fixture(1);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => ownPaste(sentPrompt(f)));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([sentPrompt(f)]);
  });
  it("does not look again after the guarded retry", async () => {
    const f = fixture(1);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture)
      .mockImplementationOnce(async () => ownPaste(sentPrompt(f)));
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified after the guarded retry: the current composer is ambiguous."] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(3);
  });
  it("stops looking when our collapsed paste gives way to a screen it cannot read", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => ownPaste(sentPrompt(f)))
      .mockResolvedValue("A different question\n❯ 1. Continue\n  2. Cancel\n");
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer boundary was not recognized."] } });
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(2);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  it("keeps the first observation when a re-look fails", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => ownPaste(sentPrompt(f))).mockRejectedValueOnce(new Error("capture unavailable"));
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer does not positively match the complete prompt."] } });
    const observations = result.ok ? result.submission?.diagnostics?.[0]?.observations : undefined;
    expect(observations).toMatchObject([{ phase: "initial", reason: "extracted_text_mismatch" }]);
    expect(observations?.[0]).not.toHaveProperty("look");
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(2);
  });
  // On Linux with Claude 2.1.306 the look after the startup Enter found Claude still drawing its screen, with no input line
  // at all, so the check stopped at unverified and the startup text sat unsent until a person pressed Enter. A screen with
  // no input line is looked at again, like our collapsed paste, within the same bound.
  const noInputLine = "user@host:~/project$ ( . '/tmp/openrig-tmux-send-1-fixture.txt' )\n ▐▛███▛█   Claude Code v2.1.306\n▝▜██████▀  Opus 5.5 · Claude Max\n\n  1 more notice hidden\n";
  it("submits a startup prompt that shows up staged once Claude draws its input box, with one Enter-only retry", async () => {
    const f = fixture(1);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => noInputLine);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
    expect(f.submitted).toEqual([sentPrompt(f)]);
  });
  it("confirms a startup prompt Claude took while its input box was still being drawn, with no second Enter", async () => {
    const f = fixture(0);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => noInputLine);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  it("sends no second Enter when the input box appears holding a person's draft", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue("Previous turn\n────────────────────\n❯ a draft typed by the person\n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n");
    f.tmux.capturePaneContent.mockImplementationOnce(async () => noInputLine);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer does not positively match the complete prompt."] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  it("sends no second Enter when a permission prompt appears instead of the input box", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue("Bash command\n\n  rig whoami --json\n\nDo you want to proceed?\n❯ 1. Yes\n  2. No\n\nEsc to cancel · Tab to amend\n");
    f.tmux.capturePaneContent.mockImplementationOnce(async () => noInputLine);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer boundary was not recognized."] } });
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(2);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  it("keeps a screen that never shows an input box unverified after the bounded wait, with no second Enter", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(noInputLine);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified",
      reasons: ["Startup submission is unverified: the current composer boundary was not recognized."] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1 + SETTLE_LOOKS);
    expect(f.sleep.mock.calls).toEqual(Array.from({ length: 2 + SETTLE_LOOKS }, () => [200]));
    expect(result.ok && result.submission?.diagnostics).toMatchObject([{ retry: "not_run", observations: [
      { phase: "initial", look: 0, reason: "unrecognized_composer_boundary", markerLine: null },
      { phase: "initial", look: SETTLE_LOOKS, reason: "unrecognized_composer_boundary", markerLine: null },
    ] }]);
  });
  // A fresh launch can read ready before Claude has drawn its input box, so before a fresh start's first send the
  // visible screen is looked at until the input box is drawn, within the same bound.
  const inputBoxScreen = "────────────────────\n❯ \n────────────────────\n⏵⏵ accept edits on (shift+tab to cycle)\n";
  const showScreens = (f: ReturnType<typeof fixture>, ...screens: Array<string | null>) => {
    const capturePaneScreen = vi.fn(async (_pane: string) => screens.length > 1 ? screens.shift()! : screens[0]!);
    (f.tmux as unknown as { capturePaneScreen: typeof capturePaneScreen }).capturePaneScreen = capturePaneScreen;
    return capturePaneScreen;
  };
  it("waits for Claude to draw its input box before pasting a fresh seat's startup text", async () => {
    const f = fixture(0);
    const screen = showScreens(f, noInputLine, noInputLine, inputBoxScreen);
    const result = await f.start();
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(screen).toHaveBeenCalledTimes(3);
    expect(screen).toHaveBeenCalledWith("%1");
    expect(screen.mock.invocationCallOrder[2]!).toBeLessThan(f.tmux.sendText.mock.invocationCallOrder[0]!);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });
  // `rig up` and the kernel's boot bind a Claude seat by its session only (no pane). Its screen is read by that session, so
  // the paste doesn't go in while Claude is still starting, when Claude can take the Enter into the paste.
  it("waits for the input box of a seat bound by its session only, reading the session's screen", async () => {
    const f = fixture(0);
    const screens = [noInputLine, noInputLine, inputBoxScreen];
    const captureSessionScreen = vi.fn(async (_session: string) => screens.length > 1 ? screens.shift()! : screens[0]!);
    Object.assign(f.tmux, { captureSessionScreen });
    const result = await f.start({ binding: { id: "binding", nodeId: f.session.nodeId, tmuxSession: "worker@startup-submit",
      tmuxPane: null, tmuxWindow: null, cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture" } });
    expect(result).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(result.ok && result.submission).toBeUndefined();
    expect(captureSessionScreen).toHaveBeenCalledTimes(3);
    expect(captureSessionScreen).toHaveBeenCalledWith("worker@startup-submit");
    expect(captureSessionScreen.mock.invocationCallOrder[2]!).toBeLessThan(f.tmux.sendText.mock.invocationCallOrder[0]!);
  });
  it("pastes a fresh seat's startup text as before when the input box doesn't appear within the bound", async () => {
    const f = fixture(0);
    const screen = showScreens(f, noInputLine);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(screen).toHaveBeenCalledTimes(SETTLE_LOOKS);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
  });
  it("pastes a fresh seat's startup text at once when the screen can't be read", async () => {
    const f = fixture(0);
    const screen = showScreens(f, null);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(screen).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
  });
  it("waits only before a fresh start's first send, not before the proof line that follows it", async () => {
    const f = fixture(0, "claude-code", true);
    const screen = showScreens(f, inputBoxScreen);
    f.tmux.capturePaneContent.mockImplementationOnce(async () => ownPaste(sentPrompt(f)))
      .mockResolvedValueOnce(composerCrop("Press up to edit queued messages"));
    expect(await f.start({ startupActions: proofActions(false) })).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.submitted).toHaveLength(2);
    expect(screen).toHaveBeenCalledTimes(1);
  });
  it("doesn't wait before a restore's first send", async () => {
    const f = fixture(0, "claude-code", false, true);
    const screen = showScreens(f, noInputLine);
    expect(await f.start({ isRestore: true, startupActions: [], resolvedStartupFiles: [file("role.md")] })).toMatchObject({ ok: true });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(screen).not.toHaveBeenCalled();
  });
  for (const identity of [false, true]) {
    const path = identity ? "identity" : "challenge-only";
    for (const observation of ["unavailable", "mismatch"] as const) {
      it(`leaves an unconfirmed ${path} prompt pending and sends no proof line (${observation} capture)`, async () => {
        const f = fixture(1, "claude-code", !identity);
        f.tmux.capturePaneContent.mockResolvedValue(observation === "unavailable" ? null : "❯ [Pasted text #1]\n────────────────────\n? for shortcuts");
        const result = await f.start({ startupActions: proofActions(identity) });
        expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "unverified" } });
        expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
        expect(f.submitted).toHaveLength(0);
        expect(f.composer()).toBe(f.tmux.sendText.mock.calls[0]![1]);
        expect(result.ok && result.submission?.reasons).toContain(startupProofHeldBackWarning(observation === "unavailable"
          ? "the input box could not be observed"
          : "the input box did not clearly show the prompt as submitted"));
      });
    }
    it(`sends the proof line as its own submission after a confirmed ${path} prompt`, async () => {
      const f = fixture(0, "claude-code", !identity);
      expect(await f.start({ startupActions: proofActions(identity) })).toMatchObject({ ok: true, startupStatus: "ready" });
      expect(f.submitted).toHaveLength(2);
      expect(f.submitted[0]).toContain("startup orientation challenge");
      expect(f.submitted[1]).toBe(STARTUP_PROOF_INSTRUCTION_LINE);
    });
    it(`keeps a staged ${path} prompt pending and sends no proof line`, async () => {
      const f = fixture(Infinity, "claude-code", !identity);
      const result = await f.start({ startupActions: proofActions(identity) });
      expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
      expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
      expect(f.submitted).toHaveLength(0);
      expect(result.ok && result.submission?.reasons).toContain(startupProofHeldBackWarning("the prompt still looked staged in the input box"));
    });
  }
  it("a Codex challenge stays one submission with no proof line", async () => {
    const f = fixture(0, "codex", true);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
  });
  it("without a challenge there is one submission and no proof line", async () => {
    const f = fixture(0);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready" });
    expect(f.submitted).toHaveLength(1);
    expect(f.submitted[0]).not.toContain(STARTUP_PROOF_INSTRUCTION_LINE);
  });

  it("keeps a staged challenge-only prompt best-effort", async () => {
    const f = fixture(Infinity, "claude-code", true);
    expect(await f.start()).toMatchObject({ ok: true, startupStatus: "ready", submission: { status: "staged" } });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
  });

  it("leaves the non-Claude startup path unchanged", async () => {
    const f = fixture(0, "codex");
    f.tmux.capturePaneContent.mockResolvedValue(null);
    expect(await f.start()).toMatchObject({ ok: true });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
    expect(f.tmux.capturePaneContent).not.toHaveBeenCalled();
  });

  const screen = (body: string) => `Previous turn\n❯ ${body}\n────────────────────\n? for shortcuts`;

  it.each(["initial", "after_retry"])("labels an unrecognized composer boundary at %s without changing submission", async (phase) => {
    const f = fixture(phase === "initial" ? 0 : 1);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockResolvedValue("Previous turn\n❯ \n────────────────────\nOther footer\n");
    if (phase === "after_retry") f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture);
    const reason = phase === "initial"
      ? "Startup submission is unverified: the current composer boundary was not recognized."
      : "Startup submission is unverified after the guarded retry: the current composer boundary was not recognized.";
    const result = await f.start();
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready'").get() as { payload: string };
    const submission = JSON.parse(event.payload).submission;
    expect(result).toMatchObject({ ok: true, startupStatus: "ready", submission });
    expect(submission).toMatchObject({ status: "unverified", reasons: [reason], diagnostics: [{
      retry: phase === "initial" ? "not_run" : "ok",
      observations: [{ phase, reason: "unrecognized_composer_boundary", markerLine: 2,
        closingRuleLine: null }],
    }] });
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(phase === "initial" ? 1 : 2);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(phase === "initial" ? 1 : 3);
    expect(f.submitted).toHaveLength(1);
  });

  it("persists exact synthetic mismatch evidence without another Enter or capture", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(screen("X ä\n b"));
    const result = await f.start();
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_ready'").get() as { payload: string };
    const submission = JSON.parse(event.payload).submission;
    expect(result).toMatchObject({ ok: true, submission });
    expect(submission.reasons).toEqual(["Startup submission is unverified: the current composer does not positively match the complete prompt."]);
    expect(submission.diagnostics).toEqual([{
      startupAttemptId: expect.stringMatching(/^[0-9a-f-]{36}$/), sendOrder: 1, source: "initial_identity", retry: "not_run",
      observations: [{ phase: "initial", reason: "extracted_text_mismatch", markerLine: 2, closingRuleLine: 4, capturedLines: 5,
        captureScrollbackLines: 200, windowsOmitted: "unclassified-startup-text" }],
    }]);
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("retains the guarded recheck mismatch even if the final composer is clear", async () => {
    const f = fixture(Infinity);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture)
      .mockResolvedValueOnce(screen("different text")).mockResolvedValueOnce(screen(""));
    expect(await f.start()).toMatchObject({ ok: true, submission: { diagnostics: [{
      retry: "refused_or_failed", observations: [{ phase: "guarded_retry", reason: "extracted_text_mismatch" }],
    }] } });
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(3);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("distinguishes retry transport success from an unavailable final observation", async () => {
    const f = fixture(1);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockImplementationOnce(capture).mockResolvedValueOnce(null);
    expect(await f.start()).toMatchObject({ ok: true, submission: { status: "unverified", diagnostics: [{
      retry: "ok", observations: [{ phase: "after_retry" }],
    }] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(2);
  });

  it("retains a thrown precheck when the delivery guard converts it to a failure", async () => {
    const f = fixture(Infinity);
    const capture = f.tmux.capturePaneContent.getMockImplementation()!;
    f.tmux.capturePaneContent.mockImplementationOnce(capture).mockRejectedValueOnce(new Error("unavailable"));
    expect(await f.start()).toMatchObject({ ok: true, submission: { diagnostics: [{
      retry: "refused_or_failed", observations: [{ phase: "guarded_retry" }],
    }] } });
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(1);
  });

  it("identifies sequential sends and omits credential-capable text from every diagnostic", async () => {
    const f = fixture(Infinity);
    const secret = "synthetic-private-credential-do-not-record";
    f.tmux.capturePaneContent.mockResolvedValue(screen(`other ${secret}`));
    const actions: StartupInput["startupActions"] = [
      { type: "send_text", value: `OpenRig session identity: ${secret}`, builtin: "session_identity", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
      { type: "send_text", value: `after files ${secret}`, phase: "after_files", appliesOn: ["fresh_start"], idempotent: true },
      { type: "send_text", value: `after ready ${secret}`, phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ];
    const result = await f.start({ startupActions: actions });
    if (!result.ok) throw new Error("fixture did not start");
    const diagnostics = result.submission!.diagnostics!;
    expect(diagnostics.map(({ sendOrder, source, actionIndex }) => ({ sendOrder, source, actionIndex }))).toEqual([
      { sendOrder: 1, source: "initial_identity", actionIndex: undefined },
      { sendOrder: 2, source: "after_files", actionIndex: 1 },
      { sendOrder: 3, source: "after_ready", actionIndex: 2 },
    ]);
    expect(new Set(diagnostics.map(d => d.startupAttemptId)).size).toBe(1);
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
    expect(diagnostics.every(d => d.observations.every(o => o.windowsOmitted === "unclassified-startup-text"))).toBe(true);
    expect(f.tmux.sendKeys).toHaveBeenCalledTimes(3);
  });

  it("retains earlier evidence if a later action fails startup", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(null);
    const send = f.tmux.sendText.getMockImplementation()!;
    f.tmux.sendText.mockImplementationOnce(send).mockRejectedValueOnce(new Error("later action failed"));
    const actions: StartupInput["startupActions"] = [
      { type: "send_text", value: "OpenRig session identity: fixture", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
      { type: "send_text", value: "later", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true },
    ];
    expect(await f.start({ startupActions: actions })).toMatchObject({ ok: false, startupStatus: "failed" });
    const event = f.db.prepare("SELECT payload FROM events WHERE type = 'node.startup_failed'").get() as { payload: string };
    expect(JSON.parse(event.payload).submissionDiagnostics).toMatchObject([{ sendOrder: 1, retry: "not_run", observations: [{ phase: "initial" }] }]);
  });

  it("keeps diagnostics bounded for a large synthetic prompt, with no digests of the prompt or the composer", () => {
    const body = "ä" + "x".repeat(200_000);
    const evidence = startupSubmissionEvidence(screen(body), "äy" + "x".repeat(200_000), 200)!;
    expect(evidence.reason).toBe("extracted_text_mismatch");
    for (const field of ["normalization", "expected", "observed", "firstDifferenceByte"]) expect(evidence).not.toHaveProperty(field);
    expect(JSON.stringify(evidence).length).toBeLessThan(700);
    expect(JSON.stringify(evidence)).not.toContain("xxxxx");
    expect(startupSubmissionEvidence(screen("same"), "s a m e", 200)?.reason).toBeUndefined();
    const selector = startupSubmissionEvidence("❯ 1. Continue\n────────────────────\n? for shortcuts", "1. Continue", 200)!;
    expect(selector.reason).toBeUndefined();
    expect(startupSubmissionEvidence(null, "expected", 200)?.reason).toBeUndefined();
  });

  it("ignores a failing diagnostic sink without changing the guard verdict", async () => {
    const f = fixture(Infinity);
    f.tmux.capturePaneContent.mockResolvedValue(screen("different composer"));
    const sink = vi.fn(() => { throw new Error("diagnostic sink unavailable"); });
    const transport = new SessionTransport({ db: f.db, rigRepo: new RigRepository(f.db),
      sessionRegistry: new SessionRegistry(f.db), eventBus: new EventBus(f.db), tmuxAdapter: f.tmux as unknown as TmuxAdapter });
    expect(await transport.send("worker@startup-submit", "", {
      submitOnly: true, requireFullStagedText: true, expectedStagedText: "original composer", onStartupMismatch: sink,
    })).toMatchObject({ ok: false, reason: "staged_mismatch" });
    expect(sink).toHaveBeenCalledTimes(1);
    expect(f.tmux.sendText).not.toHaveBeenCalled();
    expect(f.tmux.sendKeys).not.toHaveBeenCalled();
    expect(f.tmux.capturePaneContent).toHaveBeenCalledTimes(1);
  });

});

describe("startupProofHeldBackWarning (#1623)", () => {
  it("says only the extra line was held back, why, and that the startup prompt itself was sent", () => {
    const warning = startupProofHeldBackWarning("the prompt still looked staged in the input box");
    expect(warning).toMatch(/^Startup proof instruction held back: only the extra line/);
    expect(warning).toContain("nothing is typed over input that may still be in the box");
    expect(warning).toContain("The startup prompt itself was sent");
    expect(warning).toMatch(/could not be confirmed: the prompt still looked staged in the input box\.$/);
  });
  it("still reads as a held-back line when no specific reason was recorded", () => {
    expect(startupProofHeldBackWarning(undefined)).toMatch(/could not be confirmed: it was not observed submitted\.$/);
  });
});

// Claude Code 2.1.356 draws a mail banner above its input box at start. The wait before a fresh seat's startup paste still
// reads the box through it: it waits while Claude is still drawing, and returns once the box is there. The screen's shape is
// the one seen on a real seat; its folder and seat names here are invented.
describe("the input-box wait on Claude Code 2.1.356's start screen", () => {
  const starting = ["$ ( . '/tmp/openrig-tmux-send-acme.txt' )", " ▐▛███▛█   Claude Code v2.1.356", "▝▜██████▀  Haiku 5.5 · Claude subscription",
    " ▝▝   ▝▝   ~/work/acme/ws"].join("\n");
  const drawn = [starting, "", "  ✉ You've got mail · a letter from the Claude Code team · /letter to open", "",
    "─".repeat(67) + " worker@acme ─", "❯ ", "─".repeat(80), "  ⏵⏵ bypass permissions on (shift+tab to cycle)"].join("\n");
  it("waits while Claude is still drawing and returns once the box is drawn under the banner", async () => {
    const screens = [starting, starting, drawn];
    const read = vi.fn(async () => screens.shift() ?? drawn);
    const sleep = vi.fn(async () => {});
    await waitForClaudeInputBox(read, sleep);
    expect(read).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });
});
