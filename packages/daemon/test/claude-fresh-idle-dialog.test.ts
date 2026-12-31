import { describe, it, expect, vi } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SessionTransport } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { ROUTE_DECLARATIONS } from "../src/domain/connection-contract.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// A person can open a Claude dialog (a permission selector, a picker) in the seconds after the seat's Stop hook, and
// opening it fires no new hook. An ordinary send then mustn't type into it.
const border = "────────────────────────────────────────────";
const framed = (prompt: string) => ["● Done.", border, prompt, border, "⏵⏵ accept edits on (shift+tab to cycle) · ← for agents"].join("\n");
const permission = "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to select · ↑/↓ to navigate · Esc to cancel";

async function sendAfterHook(event: "Stop" | "UserPromptSubmit", pane: string, dialogOwnsInput?: boolean, cursor?: { x: number; y: number } | null,
  bound?: { pane: string; screen: string }) {
  const db = createFullTestDb();
  try {
    const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("idle-dialog");
    const node = repo.addNode(rig.id, "worker.a", { runtime: "claude-code", role: "worker" });
    const name = "worker-a@idle-dialog";
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, ...(bound ? { tmuxPane: bound.pane } : {}) });
    const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
    const now = new Date("2026-11-11T03:40:00Z");
    const store = new AgentActivityStore({ db, eventBus: new EventBus(db), now: () => now,
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare(
        "SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)),
    });
    expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name, hookEvent: event, generation,
      occurredAt: new Date(now.getTime() - 1_000).toISOString() }).ok).toBe(true);
    const paste = vi.fn(async () => ({ ok: true as const })), keys = vi.fn(async () => ({ ok: true as const }));
    // `pane` is what the session's active pane shows; a bound pane, when given, shows its own screen.
    const capture = vi.fn(async (target: string) => (bound && target === bound.pane ? bound.screen : pane));
    const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
      getPaneCommand: async () => "claude", getPanePid: async () => null, listPanes: async () => [],
      // A cursor, or null for a cursor read that returns nothing (it failed).
      ...(cursor !== undefined ? { getPaneCursorPosition: async () => (cursor ? { ...cursor, width: 120, height: 40 } : null) } : {}),
      hasSessionEnv: async () => false, capturePaneContent: capture, sendText: paste, sendKeys: keys,
    } as unknown as TmuxAdapter;
    const asked: Array<[string, string]> = [];
    const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
      agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null,
      ...(dialogOwnsInput === undefined ? {} : { claudeDialogOwnsInput: (nodeId: string, sessionName: string) => {
        asked.push([nodeId, sessionName]); return dialogOwnsInput; } }) });
    const result = await transport.send(name, "Ordinary synthetic peer message");
    return { result, paste: paste.mock.calls.length, keys: keys.mock.calls.length, captures: capture.mock.calls.length, asked, nodeId: node.id };
  } finally { db.close(); }
}

describe("a fresh idle hook doesn't let a send type into a current Claude dialog", () => {
  // Claude's settings panel (/config) fires no hook and no screen reader recognises it. The seat's own report that a dialog
  // owns its input holds the send, with nothing typed; without that report the send goes ahead, as before.
  // The panel replaces Claude's input box, so no composer is on screen.
  const settings = ["● Done.", " Settings  Status   Config   Usage", "", "  Search settings…", "  Auto-compact      true",
    "  Theme             Dark mode", "", "  Esc to close"].join("\n");
  it("a dialog the seat itself reports holds the send, with nothing typed or pressed", async () => {
    const sent = await sendAfterHook("Stop", settings, true);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sent.paste).toBe(0);
    expect(sent.keys).toBe(0);
    expect(sent.asked).toEqual([[sent.nodeId, "worker-a@idle-dialog"]]);
  });

  // Closing the panel fires no hook, and Claude may not rewrite its status at once: its input box back on screen is the
  // hold's exit, so the send goes ahead.
  it("an input box back on screen ends the hold, even while the seat's report still says a dialog", async () => {
    // A recorded idle Claude screen, styled as a capture with -e returns it, with the cursor in its input box.
    const lines = readFileSync(join(import.meta.dirname, "fixtures/input-box/claude-code-2.1.296/openrig-seat-accept-edits-idle.txt"), "utf8")
      .replace(/\n$/, "").split("\n");
    const row = lines.findLastIndex((line) => line.startsWith("❯"));
    const sent = await sendAfterHook("Stop", "\x1b[0m" + lines.join("\n"), true, { x: 2, y: row });
    expect(sent.result.ok).toBe(true);
  });

  // A draft typed after the panel closed, with the cursor moved back to its start, reads as unknown content: the box is
  // there all the same (a steady cursor on its text), so the hold ends and the draft is the delivery guard's, as any draft is.
  it("a live input box ends the hold even when its draft can't be classified (cursor moved to its start)", async () => {
    const lines = readFileSync(join(import.meta.dirname, "fixtures/input-box/claude-code-2.1.296/openrig-seat-accept-edits-idle.txt"), "utf8")
      .replace(/\n$/, "").split("\n");
    const row = lines.findLastIndex((line) => line.startsWith("❯"));
    lines[row] = "❯ unfinished message";
    const sent = await sendAfterHook("Stop", "\x1b[0m" + lines.join("\n"), true, { x: 2, y: row });
    expect(sent.result).not.toMatchObject({ reason: "target_needs_input" });
    expect(sent.result.ok).toBe(true);
  });

  // A possible suggestion in the box ends the hold only with the cursor read in the box: a reading with no cursor (a failed
  // cursor read) could be a box drawn above the dialog, and the send would type into the dialog.
  it("a possible suggestion with no cursor read keeps the hold; with the cursor in the box it ends it", async () => {
    // A styled capture whose box holds faint text: with no cursor it reads as a possible suggestion at medium confidence.
    const lines = readFileSync(join(import.meta.dirname, "fixtures/input-box/claude-code-2.1.296/openrig-seat-accept-edits-idle.txt"), "utf8")
      .replace(/\n$/, "").split("\n");
    const row = lines.findLastIndex((line) => line.startsWith("❯"));
    lines[row] = "❯ \x1b[2m/compact\x1b[22m";
    const screen = "\x1b[0m" + lines.join("\n");
    const held = await sendAfterHook("Stop", screen, true, null);
    expect(held.result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(held.paste).toBe(0);
    expect(held.keys).toBe(0);
    const through = await sendAfterHook("Stop", screen, true, { x: 2, y: row });
    expect(through.result).not.toMatchObject({ reason: "target_needs_input" });
  });

  // The send goes to the bound pane, so that pane's screen decides: an input box in a sibling pane that happens to be active
  // doesn't end the hold, and a sibling's shell doesn't keep a bound pane that shows its box held.
  it("reads the bound pane, not the session's active sibling, for the input box that ends the hold", async () => {
    const lines = readFileSync(join(import.meta.dirname, "fixtures/input-box/claude-code-2.1.296/openrig-seat-accept-edits-idle.txt"), "utf8")
      .replace(/\n$/, "").split("\n");
    const row = lines.findLastIndex((line) => line.startsWith("❯"));
    const idle = "\x1b[0m" + lines.join("\n");
    const held = await sendAfterHook("Stop", idle, true, { x: 2, y: row }, { pane: "%7", screen: settings });
    expect(held.result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(held.paste).toBe(0);
    const freed = await sendAfterHook("Stop", "$ ", true, { x: 2, y: row }, { pane: "%7", screen: idle });
    expect(freed.result.ok).toBe(true);
  });

  it("without the seat's own report of a dialog, the same screen takes the send, as before", async () => {
    expect((await sendAfterHook("Stop", settings, false)).result.ok).toBe(true);
    expect((await sendAfterHook("Stop", settings)).result.ok).toBe(true);
  });

  it("a permission selector opened after Stop refuses the send, with nothing typed or pressed", async () => {
    const sent = await sendAfterHook("Stop", permission);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sent.paste).toBe(0);
    expect(sent.keys).toBe(0);
    expect(sent.captures).toBe(1);
  });

  it("reads the dialog because Claude Code is declared to support it: declared otherwise, the check doesn't run", async () => {
    const claude = ROUTE_DECLARATIONS.find((d) => d.route === "typed")!.capabilities["claude-code"]!;
    expect(claude.observe.dialog).toBe("supported");
    claude.observe.dialog = "not-supported";
    try {
      // The same selector: with no dialog read declared, nothing reads it, and the send goes ahead as on any such runtime.
      const sent = await sendAfterHook("Stop", permission);
      expect(sent.result.ok).toBe(true);
      expect(sent.captures).toBe(0);
    } finally {
      claude.observe.dialog = "supported";
    }
  });

  it("an empty composer after Stop still sends", async () => {
    const sent = await sendAfterHook("Stop", framed("❯ "));
    expect(sent.result.ok).toBe(true);
    expect(sent.paste).toBe(1);
  });

  it("a draft after Stop isn't a dialog: it still sends, as before (drafts are the delivery guard's)", async () => {
    const sent = await sendAfterHook("Stop", framed("❯ unfinished message"));
    expect(sent.result.ok).toBe(true);
    expect(sent.paste).toBe(1);
  });

  it("a fresh running hook keeps its own check: the selector refuses there too", async () => {
    const sent = await sendAfterHook("UserPromptSubmit", permission);
    expect(sent.result).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(sent.paste).toBe(0);
  });
});
