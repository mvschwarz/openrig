import { describe, it, expect, vi, afterEach } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { SessionTransport, classifyPaneActivity } from "../src/domain/session-transport.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { OutboxHandler, WAKE_INTENT_PREFIX } from "../src/domain/outbox-handler.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

// Claude Code's settings panel (/config) replaces its input box and draws its own search field, which takes typed text. It fires
// no hook, and the seat's own `waiting` report can't always be tied to its process, so the pane itself must say a dialog is open:
// nothing may be typed into it, whether an ordinary send or a queue wake, and a wake it held is offered again once it closes.
const pane = (name: string) => readFileSync(join(import.meta.dirname, "fixtures/claude-settings-dialog", name), "utf8").replace(/\n$/, "");
const OPEN = ["config-open.txt", "config-search-typed.txt", "config-search-typed-twice.txt", "config-open-below-history.txt", "config-search-reminder.txt"];

describe("Claude's settings panel reads as a dialog on its pane", () => {
  it.each(OPEN)("%s: an open settings panel needs its person", (name) => {
    expect(classifyPaneActivity(pane(name), { runtime: "claude-code" })).toMatchObject({ state: "attention", reason: "selection_prompt" });
  });
  it("the same pane once the panel closed reads as Claude's input box, not a dialog", () => {
    expect(classifyPaneActivity(pane("config-closed.txt"), { runtime: "claude-code" }).state).not.toBe("attention");
  });
  it("a reply quoting the panel's footer, with Claude's input box below it, isn't the panel", () => {
    // Claude's input box as the closed capture draws it: its last four rows past the capture's trailing blank rows (seat rule, prompt,
    // rule, mode bar).
    const inputBox = pane("config-closed.txt").replace(/\s+$/, "").split("\n").slice(-4);
    expect(inputBox[1]).toMatch(/^❯/);
    expect(inputBox[3]).toContain("auto mode on");
    // The panel's text directly above the input box, and with a reply line between them: neither is the panel open now.
    for (const quoted of [[pane("config-open.txt"), ...inputBox], [pane("config-open.txt"), "", "● That was the settings panel.", "", ...inputBox]]) {
      expect(classifyPaneActivity(quoted.join("\n"), { runtime: "claude-code" }).state).not.toBe("attention");
    }
  });
  it("on a Codex seat the same text is its output, not a Claude dialog", () => {
    expect(classifyPaneActivity(pane("config-open.txt"), { runtime: "codex" }).reason).not.toBe("selection_prompt");
  });
});

// The daemon's pane reading (SeatStructuralActivityService.pollSeat) passes a seat's known runtime as seatRuntime. It arms the
// held-wake retry on attention, so another agent's output that quotes the panel must not read as a Claude dialog there.
describe("the daemon's pane reading reads the panel only on a Claude seat, or one whose runtime isn't known", () => {
  const poll = (screen: string, runtime: string | null) =>
    new SeatStructuralActivityService({ capturePaneContent: async () => screen } as never).pollSeat("worker@settings", null, runtime);
  it.each(["codex", "pi", "omp"])("a %s seat showing the panel's text is its output, not a Claude dialog", async (runtime) => {
    for (const name of ["config-open.txt", "config-search-typed.txt"]) {
      expect((await poll(pane(name), runtime))?.reason, name).not.toBe("selection_prompt");
    }
  });
  it.each(["claude-code", null])("seat runtime %s: the open panel needs its person", async (runtime) => {
    for (const name of ["config-open.txt", "config-search-typed.txt"]) {
      expect(await poll(pane(name), runtime), name).toMatchObject({ state: "attention", reason: "selection_prompt" });
    }
  });
});

// One Claude seat whose latest hook is a Stop a second before (it reads idle), with no self-report of a dialog: only its pane can say.
const dbs: Database.Database[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); });
function seat(screen: { now: string }) {
  const db = createAllMigrationsTestDb(); dbs.push(db);
  const repo = new RigRepository(db), registry = new SessionRegistry(db), rig = repo.createRig("settings");
  const node = repo.addNode(rig.id, "worker.a", { runtime: "claude-code", role: "worker" });
  const name = "worker-a@settings";
  const session = registry.registerSession(node.id, name);
  registry.updateStatus(session.id, "running");
  registry.updateBinding(node.id, { tmuxSession: name });
  const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
  const now = new Date("2026-11-11T03:40:00Z");
  const bus = new EventBus(db);
  const store = new AgentActivityStore({ db, eventBus: bus, now: () => now,
    resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
    isRegisteredOccupantGeneration: (id, g) => Boolean(db.prepare("SELECT 1 FROM occupant_tenures WHERE node_id=? AND generation_uuid=?").get(id, g)),
  });
  expect(store.recordHookEvent({ runtime: "claude-code", sessionName: name, hookEvent: "Stop", generation,
    occurredAt: new Date(now.getTime() - 1_000).toISOString() }).ok).toBe(true);
  const typed: string[] = [];
  const paste = vi.fn(async (_s: string, text: string) => { typed.push(text); return { ok: true as const }; });
  const keys = vi.fn(async () => ({ ok: true as const }));
  const adapter = { hasSession: async () => true, probeSession: async () => ({ state: "present" as const }),
    getPaneCommand: async () => "claude", getPanePid: async () => null, listPanes: async () => [], hasSessionEnv: async () => false,
    capturePaneContent: vi.fn(async () => screen.now), sendText: paste, sendKeys: keys } as unknown as TmuxAdapter;
  const transport = new SessionTransport({ db, rigRepo: repo, sessionRegistry: registry, tmuxAdapter: adapter,
    agentActivityStore: store, now: () => now, sleep: async () => undefined, activityEndpointFile: () => null });
  return { db, bus, name, transport, typed, paste, keys };
}

describe("nothing is typed into an open settings panel", () => {
  it.each(["config-open.txt", "config-search-typed.txt"])("an ordinary send to a seat showing %s is held, with nothing typed or pressed", async (name) => {
    const s = seat({ now: pane(name) });
    const sent = await s.transport.send(s.name, "Ordinary synthetic peer message");
    expect(sent).toMatchObject({ ok: false, reason: "target_needs_input" });
    expect(s.paste).not.toHaveBeenCalled();
    expect(s.keys).not.toHaveBeenCalled();
  });
  it("control: with the panel closed, the same send goes", async () => {
    const s = seat({ now: pane("config-closed.txt") });
    expect((await s.transport.send(s.name, "Ordinary synthetic peer message")).ok).toBe(true);
    expect(s.typed.join("")).toContain("Ordinary synthetic peer message");
  });

  it("a queue wake into the open panel types nothing, and is offered once the panel closes", async () => {
    const screen = { now: pane("config-open.txt") };
    const s = seat(screen);
    const outbox = new OutboxHandler(s.db);
    const queue = new QueueRepository(s.db, s.bus, { transport: s.transport, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
    queue.attachOutbox(outbox);
    // What the daemon's pane reading says of the seat each tick (startup's retryPromptWakes), from the same pane.
    const tick = async () => {
      const read = classifyPaneActivity(screen.now, { runtime: "claude-code" });
      await queue.retryPromptWakesOnClear(s.name, read.state === "attention" ? "needs_input" : "idle", read.state === "attention");
    };
    await tick();
    const row = await queue.create({ sourceSession: "planner@settings", destinationSession: s.name, body: "Write wake-check.txt saying ok" });
    await vi.waitFor(() => expect(outbox.getById(WAKE_INTENT_PREFIX + row.qitemId)?.deliveryState).toBe("failed"));
    expect(s.paste).not.toHaveBeenCalled();
    expect(s.keys).not.toHaveBeenCalled();
    await tick();
    expect(s.paste).not.toHaveBeenCalled();
    // The person closes the panel (Esc fires no hook): the next reading of the pane offers the wake, once.
    screen.now = pane("config-closed.txt");
    await tick();
    // Typed once. This stand-in pane has no native Claude identity to confirm it by, so it's recorded as sent and unconfirmed, not
    // as refused.
    await vi.waitFor(() => expect(s.typed.filter((t) => t.includes(row.qitemId))).toHaveLength(1));
    await vi.waitFor(() => expect(outbox.getById(WAKE_INTENT_PREFIX + row.qitemId)?.deliveryState).not.toBe("failed"));
    await tick();
    expect(s.typed.filter((t) => t.includes(row.qitemId))).toHaveLength(1);
  });
});
