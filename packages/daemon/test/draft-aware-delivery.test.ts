import Database from "better-sqlite3";
import { Hono } from "hono";
import stringWidth from "string-width";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { TMUX_DEADLINE_MARK, TMUX_NOT_ANSWERING_MARK } from "../src/adapters/tmux-diagnostics.js";
import nativePaste from "./fixtures/claude-paste-footer.json";
import permissionFrames from "./fixtures/claude-permission-auto-mode.json";
import { wrapPaneEnvelope } from "../src/lib/pane-envelope.js";
import type { ComposerSnapshot } from "../src/domain/composer-prompts.js";
import { buildPostCompactRestorePrompt } from "../src/domain/claude-compaction-enforcer.js";
import { EventBus } from "../src/domain/event-bus.js";
import { COALESCED_INTO, DRAFT_HELD_BEHIND_EARLIER, DRAFT_HELD_PER_SENDER, OutboxHandler } from "../src/domain/outbox-handler.js";
import { attachDraftHeldReoffer, createDraftHeldReoffer } from "../src/domain/draft-held-reoffer.js";
import { HOOK_BRIDGE_LIVE_BOUND_MS, HookBridge } from "../src/domain/hook-bridge.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { eraseQueue } from "../src/domain/queue-erasure.js";
import { RigDeliveryDrainStore } from "../src/domain/rig-delivery-drain.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { DeliveryGuardError, SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport, type SendOpts } from "../src/domain/session-transport.js";
import { seatRoutes } from "../src/routes/seat.js";
import { transportRoutes } from "../src/routes/transport.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createHash } from "node:crypto";
import { STUCK_SWEEP_FINDING_TAG, createStuckSweepStatus, runStuckSweep } from "../src/domain/queue-stuck-sweep.js";
import { getNodeInventoryEntry } from "../src/domain/node-inventory.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

function frame(body: string): ComposerSnapshot {
  const rows = body.split("\n");
  return { screen: ["Ready", "────────────────────", `❯ ${rows[0]}`, ...rows.slice(1).map(row => `  ${row}`), "────────────────────", "? for shortcuts", ""].join("\n"),
    cursor: { x: 2 + stringWidth(rows.at(-1)!), y: 1 + rows.length, width: 240, height: 60 }, inMode: false };
}

function signal() {
  let release!: () => void;
  return { ready: new Promise<void>(resolve => { release = resolve; }), release: () => release() };
}

function fixture(saved?: Buffer, opts: { runtime?: string; idleHook?: boolean; appendPaste?: boolean } = {}) {
  const db = saved ? new Database(saved) : cloneAllMigrationsTestDb();
  if (!saved) {
    db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
      INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('a','rig','worker','${opts.runtime ?? "terminal"}'),('b','rig','sibling','terminal');
      INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('ba','a','worker@test','%1'),('bb','b','sibling@test','%2');
      INSERT INTO sessions(id,node_id,session_name,status) VALUES ('sa','a','worker@test','running'),('sb','b','sibling@test','running');
      INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga','a',1,'g1','fresh'),('gb','b',1,'g2','fresh');`);
  }
  const hooks: { load?: () => void | Promise<void>; paste?: () => void | Promise<void>; sleep?: (ms: number) => void | Promise<void>;
    settle?: (ms: number) => void | Promise<void>; clients?: () => string } = {};
  // The guard's own waits (its re-reads) go to `settle`, kept apart from the transport's `sleep`; none is real time.
  const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name), async ms => { await hooks.settle?.(ms); });
  guard.recoverActivation();
  const bodies: Record<string, string | null> = { a: "", b: "" };
  const history: Record<string, string> = { a: "", b: "" };
  const writes: string[] = [], submissions: string[] = [];
  const observations: unknown[] = [];
  let staged = "";
  // A terminal pane shows a submitted line as typed; an agent pane echoes a sent message under its prompt, as Claude does.
  const echo = (node: string, body: string) => (db.prepare("SELECT runtime FROM nodes WHERE id=?").get(node) as { runtime: string }).runtime === "terminal"
    ? `${body}\n` : `${body.split("\n").map((row, i) => (i ? "  " : "❯ ") + row).join("\n")}\n`;
  const tmux = new TmuxAdapter(async command => {
    if (command.includes("list-clients")) return hooks.clients?.() ?? "";
    if (command.includes("load-buffer")) await hooks.load?.();
    const node = command.includes("%2") ? "b" : "a";
    if (command.includes("paste-buffer")) {
      await hooks.paste?.();
      // appendPaste: a paste lands after whatever the input already holds, as in a real composer (#3076 tests).
      writes.push(`paste:${node}:${staged}`); bodies[node] = opts.appendPaste ? (bodies[node] ?? "") + staged : staged;
    }
    if (command.includes("send-keys")) {
      writes.push(`keys:${node}:${command}`);
      if (command.includes("Enter")) {
        submissions.push(bodies[node] ?? ""); history[node] += echo(node, bodies[node] ?? ""); bodies[node] = "";
      }
    }
    return "";
  }, { writeFile: async (_path, text) => { staged = text; }, unlink: async () => {}, tmpName: () => "/fixture/draft-input", bufferName: () => "draft-input" });
  tmux.deliveryGuard = guard;
  vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" });
  vi.spyOn(tmux, "listPanes").mockImplementation(async name => [{ id: guard.target(name).pane! } as never]);
  vi.spyOn(tmux, "getPaneCommand").mockResolvedValue("node");
  vi.spyOn(tmux, "captureComposerSnapshot").mockImplementation(async name => {
    const body = bodies[guard.target(name).nodeId]; return body == null ? null : frame(body);
  });
  vi.spyOn(tmux, "capturePaneContent").mockImplementation(async name => {
    const node = guard.target(name).nodeId; return bodies[node] == null ? null : history[node] + frame(bodies[node]!).screen;
  });
  let at = Date.now();
  const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), outbox = new OutboxHandler(db);
  const transport = new SessionTransport({ db, tmuxAdapter: tmux, rigRepo, sessionRegistry, now: () => new Date(at), sleep: async ms => { await hooks.sleep?.(ms); },
    eventBus: new EventBus(db), captureObserver: { record: input => { observations.push(input); } },
    agentActivityStore: { resolveSession: () => ({ rigId: "rig", nodeId: "a", sessionName: "worker@test" }), getLatestForNode: () => opts.idleHook === false ? null
      : ({ state: "idle", reason: "fixture idle hook", evidenceSource: "runtime_hook", sampledAt: new Date(at).toISOString(), evidence: null }) } as never });
  const guarded = transport.guardedDelivery!;
  const repo = new QueueRepository(db, new EventBus(db), { transport, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
  repo.attachOutbox(outbox);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("tmuxAdapter" as never, tmux); c.set("rigRepo" as never, rigRepo);
    c.set("sessionTransport" as never, transport); c.set("outboxHandler" as never, outbox); await next();
  });
  app.route("/api/seat", seatRoutes); app.route("/api/transport", transportRoutes());
  cleanup.push(async () => { await guarded.stop(); db.close(); });
  return { db, guard, tmux, transport, observations, guarded, outbox, repo, app, bodies, history, writes, submissions, hooks,
    advance: (ms = 4000) => { at += ms; },
    enable: (settings = {}) => guard.set("a", { mode: "draft-aware", ...settings }, "human@test", "keep draft"),
    send: (id: string, text = "incoming message", opts: SendOpts = {}) => transport.send("worker@test", text, { deliveryId: id, actorSession: "human@test", verify: true, ...opts }),
    post: (path: string, body: unknown, actor = "human@test") => app.request(path, { method: "POST", headers: { "content-type": "application/json", "x-openrig-session": actor }, body: JSON.stringify(body) }),
  };
}


it.each([false, true])("keeps reserved Pi compaction on its guarded typed path with native preference (held=%s)", async held => {
  const f = fixture(undefined, { runtime: "pi" });
  f.db.prepare("UPDATE nodes SET input_route='native' WHERE id='a'").run();
  if (held) await f.guard.set("a", { mode: "hold" }, "human@test", "quiet");
  const { PiCompactionService } = await import("../src/domain/pi-compaction-service.js");
  const service = new PiCompactionService({ readSidecar: () => ({ launchId: "launch" }) as never,
    newAttemptId: () => "native-preference-compact", send: (session, text, opts) => f.transport.send(session, text, opts) });
  const result = await service.trigger({ nodeId: "a", sessionName: "worker@test", runtime: "pi" });
  if (held) {
    expect(result).toMatchObject({ triggered: false, reason: "held" });
    const item = f.outbox.heldForNode("a").items[0]!;
    expect(item.body).toBe("/openrig-compact native-preference-compact");
    expect(f.outbox.inputRoute(item.outboxId)).toBe("typed");
    expect(f.submissions).toEqual([]);
  } else {
    expect(result).toMatchObject({ triggered: true, stage: "submitted_unconfirmed" });
    expect(f.submissions).toEqual(["/openrig-compact native-preference-compact"]);
  }
});

it("submit-only with native preference presses Enter only onto the existing staged text", async () => {
  const f = fixture();
  f.db.prepare("UPDATE nodes SET input_route='native' WHERE id='a'").run();
  f.bodies.a = "staged command";
  expect(await f.send("submit-native", "", { submitOnly: true, expectedStagedText: "staged command", verify: false }))
    .toMatchObject({ ok: true, submitOnly: true });
  expect(f.writes.some(write => write.startsWith("paste:"))).toBe(false);
  expect(f.submissions).toEqual(["staged command"]);
});

it("a terminal seat's exact text stays terminal input with native preference", async () => {
  const f = fixture();
  f.db.prepare("UPDATE nodes SET input_route='native' WHERE id='a'").run();
  expect(await f.send("exact-native", "enveloped input", { exactText: "printf exact", verify: false }))
    .toMatchObject({ ok: true, envelopeOmitted: true });
  expect(f.submissions).toEqual(["printf exact"]);
});

// Retained D1 geometry: empty Codex 0.164 at 65x9; after paste the editor
// shows only the envelope's reply footer and an upward scroll indicator.
function codexViewport(body: string, width: number, height: number, renderedRows?: string[]): ComposerSnapshot {
  // rust-v0.164.0 uses this character-count label, not Claude's line-count label.
  if ([...body].length > 1000) return codexViewport(`[Pasted Content ${[...body].length} chars]`, width, height);
  if (!body) return { screen: ["• DONE", "", "  Worked for 4s • 20:24", "", "",
    "› \x1b[2mAsk Codex to do anything\x1b[0m", "", "  GPT-6.1-Sol low · ~/project · Recover OpenRig identity context", "  ? for shortcuts", ""].join("\n"),
    cursor: { x: 2, y: 5, width, height }, inMode: false };
  if (height === 9 && body.includes("From:")) return {
    screen: ["", "", "› ---                                                           ↑",
      "  ↩ Reply if needed: rig queue create --destination host-",
      '  fixture-driver@external --summary "<one line>" --body "..."',
      "  --verify", "", "  GPT-6.1-Sol low · ~/project · Recover OpenRig identity context", ""].join("\n"),
    cursor: { x: 10, y: 5, width, height }, inMode: false };
  // The fullscreen composer scrolls input once padding/status/hint consume its cap.
  const capacity = Math.min(height, Math.max(8, Math.floor(height * 2 / 3))) - 4;
  const rows = (renderedRows ?? body.split("\n")).slice(-capacity);
  return { screen: ["Ready", "", `› ${rows[0]}`, ...rows.slice(1).map(row => `  ${row}`), "",
    "  GPT-6.1-Sol low · ~/project", "  ? for shortcuts", ""].join("\n"),
    cursor: { x: 2 + stringWidth(rows.at(-1)!), y: 1 + rows.length, width, height }, inMode: false };
}

const d1Envelope = wrapPaneEnvelope("host-fixture-driver@external", "worker@test",
  "Write exactly draft-aware to /home/t1s075/project/delivery-draft-aware.txt with one shell tool; reply DONE briefly and wait.");

async function codexDelivery(mode = "draft-aware", size = { width: 65, height: 9 }) {
  const f = fixture(undefined, { runtime: "codex" });
  await f.guard.set("a", { mode }, "human@test", "D1 protected delivery");
  vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => codexViewport(f.bodies.a ?? "", size.width, size.height));
  return { ...f, size, options: { verify: false, ...(mode === "openrig-urgent" ? { urgent: { by: "human@test" } } : {}) } };
}

describe("Codex pre-paste observability through the real delivery path", () => {
  it.each(["draft-aware", "openrig-urgent"])("retains the full envelope before writing into the native 65x9 frame (%s)", async mode => {
    const f = await codexDelivery(mode);
    expect(await f.send("D1", d1Envelope, f.options)).toMatchObject({ ok: true, outcome: "retained", sent: false,
      inputPhase: "not_reached", reason: "draft_input_unknown" });
    expect(f.writes).toEqual([]);
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe("");
  });

  it("the held message's summary names the empty composer and the viewport hold, not an unknown composer", async () => {
    const f = await codexDelivery();
    const result = await f.send("D1", d1Envelope, f.options);
    expect(result).toMatchObject({ outcome: "retained", reason: "draft_input_unknown", inputReadFailure: { status: "empty", reason: "paste_viewport" } });
    const id = result.outboxIds![0]!;
    // The message is the receipt's own recorded explanation: the transport's prefix, then the guard's words.
    const summary = { id, state: "held", reason: "draft_input_unknown", inputRead: { status: "empty", reason: "paste_viewport",
      message: "Failed to send text to 'worker@test': OpenRig couldn't confirm the complete message would stay visible in this Codex viewport. Open a larger terminal or shorten the message, then retry this request; nothing was pasted." } };
    expect(f.guarded.lookup(id)).toEqual(summary);
    // The held-messages surface a person or agent reads serves the same summary.
    const listed = await (await f.app.request("/api/seat/held-messages/worker@test")).json() as { items: Array<{ delivery?: unknown }> };
    expect(listed.items.map(item => item.delivery)).toEqual([summary]);
    // A retired record reads as retired, with nothing claimed as still owed.
    f.outbox.retire(id, "human@test", "read the viewport hold");
    expect(f.guarded.lookup(id)).toEqual({ id, state: "held", reason: "message_retired" });
  });

  it.each(["draft-aware", "openrig-urgent"])("submits a fitting full envelope once (%s)", async mode => {
    const f = await codexDelivery(mode, { width: 160, height: 45 });
    expect(await f.send("fits", d1Envelope, f.options)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([mode === "openrig-urgent" ? `Urgent (marked by human@test):\n${d1Envelope}` : d1Envelope]);
    expect(f.writes).toHaveLength(2);
    expect(f.bodies.a).toBe("");
  });

  it("delivers nine native-fitting 61-column lines plus their envelope at 65x45", async () => {
    const f = await codexDelivery("draft-aware", { width: 65, height: 45 });
    const text = wrapPaneEnvelope("sender@test", "worker@test", Array(9).fill("x".repeat(61)).join("\n"));
    expect(await f.send("native-fit", text, f.options)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
  });

  it("owns the complete envelope after a native 62-column hard wrap at 65x45", async () => {
    const f = await codexDelivery("draft-aware", { width: 65, height: 45 });
    const body = "x".repeat(64);
    const text = wrapPaneEnvelope("sender@test", "worker@test", body);
    expect(text.split("\n").filter(row => row.length > 62)).toEqual([body]);
    // Codex's two-column prompt and one-column right inset leave 62 cells.
    // This ASCII word wraps without dropping or replacing any authored byte.
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport((f.bodies.a ?? "").replace(body, `${body.slice(0, 62)}\n${body.slice(62)}`), 65, 45));
    expect(await f.send("native-wrap", text, f.options)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
    expect(f.bodies.a).toBe("");
  });

  it("retains fourteen exact-width body lines before their insertion rows scroll the full envelope", async () => {
    const f = await codexDelivery("draft-aware", { width: 65, height: 45 });
    const body = "x".repeat(62);
    const text = wrapPaneEnvelope("sender@test", "worker@test", Array(14).fill(body).join("\n"));
    expect([...text].length).toBeLessThan(1000);
    const rows = text.split("\n").flatMap(row => row === body ? [row, ""] : [row]);
    expect(rows).toHaveLength(33); // Native fullscreen cap is 30 rows, including chrome.
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport(f.bodies.a ?? "", 65, 45, f.bodies.a ? rows : undefined));
    expect(await f.send("full-width", text, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe("");
  });

  it("counts the insertion row of an exact-width line at the input viewport limit", async () => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 });
    const full = "x".repeat(157);
    const text = [full, ...Array(25).fill("x")].join("\n"); // 26 logical rows, 27 visual rows.
    const rows = [full, "", ...Array(25).fill("x")];
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport(f.bodies.a ?? "", 160, 45, f.bodies.a ? rows : undefined));
    expect(await f.send("insertion-row", text, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
  });

  it("delivers a full envelope whose logical lines fit one native row at 80x22", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 22 });
    const text = wrapPaneEnvelope("sender@test", "worker@test", "Please review this task.", { stampISO: "2026-10-28T22:06:00Z" });
    expect(text.split("\n").every(row => stringWidth(row) < 77)).toBe(true);
    expect(await f.send("one-row-fit", text, f.options)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
  });

  it("conservatively retains a natively fitting wrapped wake when its full-line bound exceeds 80x22", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 22 });
    const line = "Please review the current task and reply with the smallest useful change.";
    expect(stringWidth(line)).toBe(73);
    const body = Array(3).fill(line).join(" ");
    const text = wrapPaneEnvelope("sender@test", "worker@test", body, { stampISO: "2026-10-28T21:49:00Z" });
    // Native FirstFit keeps each phrase together; the next word cannot fit on the previous row.
    const rows = text.replace(body, Array(3).fill(line).join("\n")).split("\n");
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport(f.bodies.a ?? "", 80, 22, f.bodies.a ? rows : undefined));
    expect(rows).toHaveLength(9); // Fits natively, but the conservative bound is larger.
    expect(await f.send("ordinary-wake", text, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
    expect(f.submissions).toEqual([]);
  });

  it("retains a hyphen-separated envelope before native semantic breaks scroll it at 80x24", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 24 });
    const body = Array(9).fill("x".repeat(40)).join("-");
    const text = wrapPaneEnvelope("sender@test", "worker@test", body, { stampISO: "2026-10-28T22:03:00Z" });
    expect(body).toHaveLength(368);
    // Native HyphenSplitter moves each 41-cell piece whole; two cannot fit in 77.
    const rows = text.replace(body, body.match(/x{40}-?/g)!.join("\n")).split("\n");
    expect(rows).toHaveLength(15);
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport(f.bodies.a ?? "", 80, 24, f.bodies.a ? rows : undefined));
    expect(await f.send("semantic-hyphens", text, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
  });

  it("retains a three-segment path envelope at the native viewport limit", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 22 });
    const segment = "x".repeat(38) + "/";
    const path = segment.repeat(3);
    const text = wrapPaneEnvelope("sender@test", "worker@test", path + "\n\n", { stampISO: "2026-10-28T22:03:00Z" });
    expect(path).toHaveLength(117);
    // Native UAX#14 path pieces are 39 cells; two need 78, exceeding 77.
    const rows = text.replace(path, Array(3).fill(segment).join("\n")).split("\n");
    expect(rows).toHaveLength(11);
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport(f.bodies.a ?? "", 80, 22, f.bodies.a ? rows : undefined));
    expect(await f.send("semantic-path", text, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
  });

  it("retains an envelope whose space before /path cannot be a native break", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 22 });
    const first = "a".repeat(30), glued = "b".repeat(46) + " /cc", last = "d".repeat(30);
    const body = `${first} ${glued} ${last}`;
    const text = wrapPaneEnvelope("sender@test", "worker@test", body + "\n\n", { stampISO: "2026-10-28T22:03:00Z" });
    // UAX#14 LB13 glues the slash to the preceding word across the space.
    const rows = text.replace(body, [first, glued, last].join("\n")).split("\n");
    expect(rows).toHaveLength(11);
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      codexViewport(f.bodies.a ?? "", 80, 22, f.bodies.a ? rows : undefined));
    expect(await f.send("semantic-glue", text, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
  });

  it("retains a raw-fitting 1200-code-point envelope before Codex collapses it into an unowned label", async () => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 });
    const empty = wrapPaneEnvelope("sender@test", "worker@test", "");
    const text = wrapPaneEnvelope("sender@test", "worker@test", "x".repeat(1200 - [...empty].length));
    expect([...text]).toHaveLength(1200);
    const result = await f.send("native-long", text, f.options);
    expect(result).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(result.error).toContain("Send a shorter message; nothing was pasted.");
    expect(result.error).toContain("Turning this seat's typing guard off explicitly disables draft protection.");
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe("");
  });

  it.each(["\t", "\x1b"])("gives control-specific recovery at every size (%j)", async control => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 });
    for (const text of [`a${control}b`, `${"x".repeat(1200)}${control}`]) {
      const result = await f.send("control", text, f.options);
      expect(result).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
      expect(result.error).toMatch(/without them/);
      expect(result.error).not.toMatch(/larger terminal/);
    }
    expect(f.writes).toEqual([]);
  });

  it("leaves default-off delivery unchanged in the small viewport", async () => {
    const f = await codexDelivery("off");
    expect(await f.send("off", d1Envelope, f.options)).toMatchObject({ ok: true });
    expect(f.submissions).toEqual([d1Envelope]);
  });

  it("rechecks the actual viewport after buffer preparation, before any paste", async () => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 });
    f.hooks.load = () => { f.size.width = 65; f.size.height = 9; };
    expect(await f.send("resized", d1Envelope, f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
  });

  it("retains a wrapped line which cannot stay visible without writing it", async () => {
    const f = await codexDelivery();
    expect(await f.send("wraps", "one-long-word-".repeat(40), f.options)).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.writes).toEqual([]);
  });

  it("keeps a concurrent real draft and the human-input epoch check", async () => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 });
    f.hooks.load = () => f.guard.humanInput("a", async () => { f.bodies.a = "my real draft"; });
    expect(await f.send("human", d1Envelope, f.options)).toMatchObject({ outcome: "retained", sent: false,
      inputPhase: "not_reached", reason: "draft_input_changed" });
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe("my real draft");
  });

  // D18 (Codex 0.167.1 and 0.167.2, as banked): while a turn runs, an empty box keeps the shortcuts hint, and once the
  // box holds text (our paste, or a person's draft) Codex draws its queue hint on that row instead.
  const codexBusyViewport = (body: string): ComposerSnapshot => {
    const rows = body.split("\n");
    return { screen: ["› Busy turn", "", "• Working (0s • esc to interrupt)", "",
      body ? `› ${rows[0]}` : "› \x1b[2mAsk Codex to do anything\x1b[0m", ...rows.slice(1).map(row => `  ${row}`), "",
      "  GPT-6.1-Sol low · ~/project", body ? "  tab to queue message" : "  ← for agents · ? for shortcuts", ""].join("\n"),
      cursor: { x: body ? 2 + stringWidth(rows.at(-1)!) : 2, y: 3 + rows.length, width: 80, height: 24 }, inMode: false };
  };

  it("delivers once to an empty input box of a busy Codex seat, under the queue hint its paste brings (D18)", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 24 });
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => codexBusyViewport(f.bodies.a ?? ""));
    expect(await f.send("busy", "next work", f.options)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual(["next work"]);
    expect(f.writes).toHaveLength(2);
    expect(f.bodies.a).toBe("");
  });

  it("holds a person's draft under the busy queue hint before any write (D18)", async () => {
    const f = await codexDelivery("draft-aware", { width: 80, height: 24 });
    f.bodies.a = "a person's draft";
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => codexBusyViewport(f.bodies.a ?? ""));
    expect(await f.send("busy-draft", "next work", f.options)).toMatchObject({ outcome: "retained", sent: false,
      inputPhase: "not_reached", reason: "draft_input_busy" });
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe("a person's draft");
  });
});

describe("current draft-aware delivery through the real transport", () => {
  it.each(["ordinary request ", "1. Review the change"])("attempts each ordinary authored request, even with a reused caller ID: %j", async text => {
    const f = fixture(); await f.enable();
    expect(await f.send("ordinary", text)).toMatchObject({ ok: true, sent: true });
    expect(await f.send("ordinary", text)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text, text]);
  });

  it("submits its delayed collapsed paste once, leaving the next queue wake deliverable", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = "first line\nsecond line\nlast line";
    let readsAfterPaste = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body === text) return frame(readsAfterPaste++ === 0 ? "" : "[Pasted text #1 +2 lines]");
      return body == null ? null : frame(body);
    });
    expect(await f.send("delayed-label", text, { verify: false })).toMatchObject({ ok: true, sent: true });
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "next work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    await f.repo.drainPendingWakeIntents();
    expect(f.submissions).toEqual([text, expect.stringContaining(item.qitemId)]);
    expect(f.writes.filter(write => write.startsWith("paste:"))).toHaveLength(2);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toHaveLength(2);
    expect(f.bodies.a).toBe("");
    expect(f.outbox.getById("wake-intent-" + item.qitemId)!.deliveryState).toBe("delivered");
  });

  // #4084: the managed compaction requests are long. Claude Code collapses a long one-line paste to a count-less label,
  // which #3462 holds when it is first drawn at submit; a multi-line request draws the counted label that #1871 accepts.
  it("submits a managed restore request whose collapsed label is drawn late", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = buildPostCompactRestorePrompt({ sessionName: "worker@test", openrigHome: "/tmp/openrig-home" });
    const breaks = text.split("\n").length - 1;
    let readsAfterPaste = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body === text) {
        return frame(readsAfterPaste++ === 0 ? "" : breaks > 0 ? `[Pasted text #1 +${breaks} line${breaks === 1 ? "" : "s"}]` : "[Pasted text #1]");
      }
      return body == null ? null : frame(body);
    });
    expect(await f.send("managed-restore", text, { verify: false })).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
    expect(f.bodies.a).toBe("");
  });

  // Constructed footer transition: U3 retained no immediate pre-Enter snapshot.
  // Exercise the real transport/guard path, not just the empty-composer parser.
  it.each(["✔ Update installed · Restart to update", "✔ Update installed · Restart to apply", "✔ Update installed · /restart to apply"])(
    "submits one owned paste when its hint shares the footer with %s", async banner => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const text = "first line\nsecond line\nlast line";
      vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
        const staged = f.bodies.a === text;
        const snapshot = frame(staged ? "[Pasted text #1 +2 lines]" : f.bodies.a ?? "");
        snapshot.screen = snapshot.screen.replace("? for shortcuts\n",
          staged ? `paste again to expand  ${banner}\n`
            : `⏵⏵ accept edits on (shift+tab to cycle)\n${banner}\n`);
        return snapshot;
      });
      const result = await f.send("update-banner-paste", text, { verify: false });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
      expect(f.submissions).toEqual([text]);
      expect(f.bodies.a).toBe("");
      expect(f.writes.filter(write => write.startsWith("paste:"))).toHaveLength(1);
      expect(f.writes.filter(write => write.startsWith("keys:"))).toHaveLength(1);
    });

  it.each(["✔ Update installed · Restart to update now", "Update installed · Restart to update", "✔ Update downloaded · Restart to update"])(
    "does not submit an owned paste under an unrecognized footer suffix %s", async suffix => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const text = "first line\nsecond line\nlast line";
      vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
        const snapshot = frame(f.bodies.a ?? "");
        snapshot.screen = snapshot.screen.replace("? for shortcuts\n", f.bodies.a === text
          ? `paste again to expand  ${suffix}\n`
          : "⏵⏵ accept edits on (shift+tab to cycle)\n");
        return snapshot;
      });
      expect(await f.send("unknown-paste-footer", text, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown" });
      expect(f.submissions).toEqual([]);
      expect(f.bodies.a).toBe(text);
    });

  // A Claude seat whose Remote Control connection failed keeps its "/rc failed" row under the footer, below the update
  // banner, before and after our paste. Through the real transport and guard, one owned paste is submitted; a near miss
  // or the selected indicator gets no paste and no Enter.
  const underRemoteControl = (f: ReturnType<typeof fixture>, text: string, indicator: string) => vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
    const staged = f.bodies.a === text;
    const snapshot = frame(staged ? "[Pasted text #1 +2 lines]" : f.bodies.a ?? "");
    snapshot.screen = snapshot.screen.replace("? for shortcuts\n",
      `${staged ? "paste again to expand" : "⏵⏵ bypass permissions on · 1 shell · ↓ to manage"}\n✔ Update installed · /restart to apply\n${indicator}\n`);
    return snapshot;
  });

  it.each(["/rc failed", "/rc reconnecting", "/rc connecting…", "/rc active", "control this session from your phone · /remote-control"])("submits one owned paste above Claude's %j indicator", async indicator => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = "first line\nsecond line\nlast line";
    underRemoteControl(f, text, indicator);
    const result = await f.send("remote-control-row", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
    expect(f.writes.filter(write => write.startsWith("paste:"))).toHaveLength(1);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toHaveLength(1);
  });

  it.each(["/rc failed · Enter to view", "/rc disconnected", "\x1b[7m/rc failed\x1b[27m", "control this session from your phone · /remote-…"])("holds a send under %j with no paste and no Enter", async indicator => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = "first line\nsecond line\nlast line";
    underRemoteControl(f, text, indicator);
    const result = await f.send("remote-control-near-miss", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_unknown" });
    expect(f.submissions).toEqual([]);
    expect(f.writes.filter(write => write.startsWith("paste:") || write.startsWith("keys:"))).toEqual([]);
  });

  // D04 at full width (Claude 2.1.322 and 2.1.323, 200x50, as banked): the paste hint and the auto-update failure share
  // the footer row under an empty input box, before any paste of ours.
  const wideFooter = `  paste again to expand${" ".repeat(97)}✘ Auto-update failed · Try claude doctor or npm i -g @anthropic-ai/claude-code`;
  const underWideFooter = (f: ReturnType<typeof fixture>) => vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
    const snapshot = frame(f.bodies.a ?? "");
    snapshot.screen = snapshot.screen.replace("? for shortcuts\n", `${wideFooter}\n`);
    return snapshot;
  });

  it("delivers once to an empty input box under the full-width paste hint and auto-update failure row", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    underWideFooter(f);
    const result = await f.send("wide-footer", "next work", { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual(["next work"]);
  });

  it("still holds a person's draft under the same full-width footer row", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "a person's draft";
    underWideFooter(f);
    expect(await f.send("wide-footer-draft", "next work")).toMatchObject({ outcome: "retained", sent: false, inputPhase: "not_reached" });
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe("a person's draft");
  });

  it.each(Array.from({ length: nativePaste.afterSamples }, (_, i) => i + 1))("submits its retained native paste across the footer change (sample %i)", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = Array.from({ length: 71 }, (_, i) => `delivery line ${i}`).join("\n");
    let readsAfterPaste = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      f.bodies.a === text && readsAfterPaste++ > 0 ? nativePaste.after : nativePaste.before);
    expect(await f.send("native-footer", text, { verify: false })).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
    expect(f.writes).toHaveLength(2); // One paste, one Enter; no retry.
  });

  it.each(["person's draft", "menu", "changed occupant", "changed target"])("keeps %s protected during a paste-hint transition", async condition => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = Array(71).fill("delivery").join("\n");
    let readsAfterPaste = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      if (condition === "person's draft") return frame("unfinished note");
      if (f.bodies.a !== text || readsAfterPaste++ === 0) return nativePaste.before;
      return condition === "menu" ? frame("1. Yes") : nativePaste.after;
    });
    f.hooks.sleep = ms => {
      if (ms !== 200) return;
      if (condition === "changed occupant") f.db.exec("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('next','a',2,'replacement','fresh')");
      if (condition === "changed target") f.db.exec("UPDATE bindings SET tmux_pane='%3' WHERE node_id='a'");
    };
    const result = await f.send("native-footer-control", text, { verify: false });
    expect(result).toMatchObject(condition === "person's draft" ? { outcome: "retained", sent: false } : { ok: false });
    expect(f.submissions).toEqual([]);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    if (condition === "person's draft") expect(f.writes).toEqual([]);
  });

  it("does not submit a person's replacement paste after recording its own label", async () => {
    const f = fixture(); await f.enable();
    const text = "first line\nsecond line\nlast line", draft = "different first\ndifferent second\ndifferent last";
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      return body == null ? null : frame(body === text ? "[Pasted text #1 +2 lines]" : body === draft ? "[Pasted text #2 +2 lines]" : body);
    });
    // A person attached directly replaces the draft; no broker humanInput call updates the epoch.
    f.hooks.sleep = ms => { if (ms === 200) f.bodies.a = draft; };
    expect(await f.send("replacement-label", text, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed" });
    expect(f.submissions).toEqual([]);
    expect(f.writes).toHaveLength(1);
    expect(f.bodies.a).toBe(draft);
  });

  it.each(["wrong count", "moved cursor", "changed composer", "human input"])("does not submit a delayed label after %s", async condition => {
    const f = fixture(); await f.enable();
    const text = "first line\nsecond line\nlast line";
    let readsAfterPaste = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body !== text) return body == null ? null : frame(body);
      if (readsAfterPaste++ === 0) return frame("");
      const snapshot = frame(condition === "wrong count" ? "[Pasted text #1 +9 lines]" : "[Pasted text #1 +2 lines]");
      if (condition === "moved cursor") snapshot.cursor.x--;
      if (condition === "changed composer") snapshot.cursor.width--;
      return snapshot;
    });
    if (condition === "human input") f.hooks.sleep = async ms => {
      if (ms === 200) await f.guard.humanInput("worker@test", async () => {});
    };
    const result = await f.send("unowned-label", text, { verify: false });
    expect(result).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed" });
    expect(result.error).toContain("Enter was not sent");
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe(text);
    expect(f.writes).toHaveLength(1);
  });

  it("retains the next wake behind an uncertain native Enter without submitting or replaying the leftover", async () => {
    const f = fixture(); await f.enable();
    const enter = vi.spyOn(f.tmux, "sendKeys").mockResolvedValueOnce({ ok: false, code: "tmux_error", message: "lost Enter result" });
    const first = await f.send("uncertain-enter");
    expect(first).toMatchObject({ ok: false, reason: "submit_failed" });
    expect(first.error).toContain("submission outcome is unconfirmed");
    expect(f.outbox.getById(first.outboxIds![0]!)!.deliveryState).toBe("indeterminate");
    expect(await f.send("next-wake")).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(enter).toHaveBeenCalledTimes(1);
    expect(f.writes).toHaveLength(1);
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe("incoming message");
  });

  // #2429: Claude may still be redrawing a fresh paste when the guard reads before Enter; this frame has no composer yet.
  const redrawing = (): ComposerSnapshot => ({ screen: "Ready\n❯ [Pasted text #1 +2 lines]\n", cursor: { x: 27, y: 1, width: 240, height: 60 }, inMode: false });

  it("re-reads its own paste once when it can't read the input before Enter, then submits it (#2429)", async () => {
    const f = fixture(); await f.enable();
    const text = "first line\nsecond line\nlast line";
    let entering = false, readsBeforeEnter = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body === text && entering && readsBeforeEnter++ === 0) return redrawing();
      return body == null ? null : frame(body === text ? "[Pasted text #1 +2 lines]" : body);
    });
    f.hooks.sleep = ms => { if (ms === 200) entering = true; };
    expect(await f.send("redrawn-paste", text, { verify: false })).toMatchObject({ ok: true, sent: true });
    expect(readsBeforeEnter).toBe(2);
    expect(f.submissions).toEqual([text]);
  });

  it.each([["its recorded collapsed label", "first line\nsecond line\nlast line"], ["its visible text", "one line"]])(
    "submits its own unreadable leftover, shown as %s, before the next wake (#2429)", async (_shown, text) => {
    const f = fixture(); await f.enable();
    let unreadable = false;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body === text) return unreadable ? redrawing() : frame(text.includes("\n") ? "[Pasted text #1 +2 lines]" : text);
      return body == null ? null : frame(body);
    });
    f.hooks.sleep = ms => { if (ms === 200 && f.bodies.a === text) unreadable = true; };
    const first = await f.send("unreadable-paste", text, { verify: false });
    expect(first).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown",
      inputReadFailure: { status: "unknown", reason: "unrecognized_composer", cursor: { present: true, valid: true, atEnd: null } } });
    expect(first.error).toContain("Enter was not sent");
    unreadable = false;
    expect(await f.send("next-wake", "next work", { verify: false })).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text, "next work"]);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toHaveLength(2);
    expect(f.bodies.a).toBe("");
  });

  // A wake whose Enter was refused on an unreadable input, leaving its paste behind.
  async function leaveOwnPaste(f: ReturnType<typeof fixture>, text: string) {
    let unreadable = false;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body === text) return unreadable ? redrawing() : frame(text);
      return body == null ? null : frame(body);
    });
    f.hooks.sleep = ms => { if (ms === 200 && f.bodies.a === text) unreadable = true; };
    expect(await f.send("unreadable-paste", text, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown" });
    unreadable = false;
  }

  it("submits the leftover only after this send's own checks pass: a check that refuses after buffer preparation sends no key (#2429)", async () => {
    const f = fixture(); await f.enable();
    await leaveOwnPaste(f, "one line");
    let prepared = false;
    f.hooks.load = () => { prepared = true; };
    // The caller's own check passes until the send's buffer is prepared, then refuses (as a cancellation would).
    const next = await f.send("next-wake", "next work", { verify: false, beforeWrite: () => { if (prepared) throw new Error("fixture: the caller went away"); } });
    expect(next.sent).not.toBe(true);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe("one line");
  });

  it("submits nothing when this send's own check goes invalid during the re-read before the leftover's Enter, and keeps the record (#2429)", async () => {
    const f = fixture(); await f.enable();
    await leaveOwnPaste(f, "one line");
    let prepared = false, readsAfterPrepare = 0, valid = true;
    f.hooks.load = () => { prepared = true; };
    const capture = vi.mocked(f.tmux.captureComposerSnapshot).getMockImplementation()!;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      // The second read after the buffer is prepared is the re-read after this send's checks passed: the caller goes away then.
      if (prepared && ++readsAfterPrepare === 2) valid = false;
      return capture(name);
    });
    const next = await f.send("next-wake", "next work", { verify: false, beforeWrite: () => { if (!valid) throw new Error("fixture: the caller went away"); } });
    expect(next.sent).not.toBe(true);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe("one line");
    // The record is kept, so a later ordinary wake still submits the leftover first.
    expect(await f.send("later-wake", "later work", { verify: false })).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual(["one line", "later work"]);
  });

  it("a send that needs an idle seat leaves the leftover and is held, so it never types into the turn the leftover would start (#2429)", async () => {
    const f = fixture(); await f.enable();
    await leaveOwnPaste(f, "one line");
    expect(await f.send("idle-wake", "next work", { verify: false, waitForIdleMs: 60000 })).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe("one line");
  });

  it("says it submitted the leftover even when its own text then isn't sent (#2429)", async () => {
    const f = fixture(); await f.enable();
    await leaveOwnPaste(f, "one line");
    // The caller goes away after the leftover's Enter, before this send's own paste.
    const next = await f.send("next-wake", "next work", { verify: false, beforeWrite: () => { if (f.submissions.length) throw new Error("fixture: the caller went away"); } });
    expect(next).toMatchObject({ ownPasteSubmitted: true, warning: expect.stringContaining("earlier paste") });
    expect(next.sent).not.toBe(true);
    expect(f.submissions).toEqual(["one line"]);
    expect(f.bodies.a).toBe("");
  });

  // A prompt that opens while a message is typed must not take its Enter (#5318), but the screen isn't read for it again
  // on a seat the readiness check read idle. The guard's Enter on its own leftover starts a turn after that reading, and
  // the turn can open a permission prompt: here Claude Code 2.1.316 draws one in place of the input box as this message
  // is pasted. The send then says so, as for a busy seat, and its message stays the guard's own paste, kept as any paste
  // whose Enter the guard withheld is: named by its facts in the result and the receipt, and the guard's record names this
  // delivery. Once the prompt is gone, the next delivery submits it first, once, instead of being held behind it, and the
  // receipt says it was submitted.
  it("a prompt that opens as the next message is pasted, after the guard submitted its own leftover, gets no Enter, and the next delivery submits it (#2429)", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    await leaveOwnPaste(f, "one line");
    let prompt = false;
    f.hooks.paste = () => { prompt = true; };
    const snapshot = vi.mocked(f.tmux.captureComposerSnapshot).getMockImplementation()!;
    const pane = vi.mocked(f.tmux.capturePaneContent).getMockImplementation()!;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async (...args) => prompt
      ? { screen: permissionFrames["2.1.316"], cursor: { x: 0, y: 0, width: 240, height: 60 }, inMode: false } : snapshot(...args));
    vi.mocked(f.tmux.capturePaneContent).mockImplementation(async (...args) => prompt ? permissionFrames["2.1.316"] : pane(...args));
    const readiness = vi.spyOn(f.transport as never as { classifySendReadiness: () => Promise<{ state: string }> }, "classifySendReadiness");
    const next = await f.send("next-wake", "next work", { verify: false });
    expect(readiness).toHaveBeenCalled();
    for (const reading of readiness.mock.results) expect(await reading.value).toMatchObject({ state: "idle" });
    expect(f.submissions).toEqual(["one line"]);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toHaveLength(1);
    expect(next).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "target_needs_input", ownPasteSubmitted: true,
      activity: { state: "needs_input", reason: "permission_prompt" } });
    const id = next.outboxIds![0]!;
    const receipt = () => JSON.parse((f.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string }).guard_delivery);
    // Its facts, never its text, under the attempt id the send's delivery evidence carries.
    expect(next.withheldPaste).toMatchObject({ reason: "target_needs_input", sha256: createHash("sha256").update("next work").digest("hex"),
      bytes: Buffer.byteLength("next work"), newlines: 0 });
    expect(next.error).toContain(`The input holds OpenRig's unsubmitted message ${id} since `);
    expect(receipt().withheldPaste).toEqual(next.withheldPaste);
    const evidence = JSON.parse((f.db.prepare("SELECT payload FROM events WHERE type='transport.delivery_evidence' ORDER BY rowid DESC LIMIT 1")
      .get() as { payload: string }).payload);
    expect(evidence).toMatchObject({ attemptId: next.withheldPaste!.attemptId });
    // The guard's record names this delivery, so the bounded follow-up can try it and the seat shows what its input holds.
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ outboxIds: [id], disowned: false,
      withheld: { attemptId: next.withheldPaste!.attemptId }, admission: expect.anything() });
    expect(f.repo.withheldPasteSeats()).toEqual([expect.objectContaining({ session: "worker@test" })]);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toBe(`input holds OpenRig's unsubmitted message ${id} since ${next.withheldPaste!.pastedAt}`);
    expect(f.repo.withheldPasteFinding("worker@test")?.text).toContain("withheld Enter because a prompt opened there before it was submitted.");
    readiness.mockRestore();
    prompt = false; f.hooks.paste = undefined;
    expect(f.bodies.a).toBe("next work");
    const later = await f.send("later-wake", "later work", { verify: false });
    expect(later).toMatchObject({ ok: true, sent: true, ownPasteSubmitted: true });
    expect(f.submissions).toEqual(["one line", "next work", "later work"]);
    expect(f.bodies.a).toBe("");
    expect(receipt().withheldResolved).toMatchObject({ how: "submitted" });
    expect(f.transport.withheldPasteRecord("worker@test")).toBeNull();
  });

  it.each(["a different label", "human input", "an unrecorded label"])("keeps the next wake held when its unreadable leftover isn't provably its own: %s (#2429)", async condition => {
    const f = fixture(); await f.enable();
    const text = "first line\nsecond line\nlast line", other = "other first\nother second\nother last";
    let unreadable = condition === "an unrecorded label";
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body === text) return unreadable ? redrawing() : frame("[Pasted text #1 +2 lines]");
      return body == null ? null : frame(body === other ? "[Pasted text #2 +2 lines]" : body);
    });
    f.hooks.sleep = ms => { if (ms === 200 && f.bodies.a === text) unreadable = true; };
    expect(await f.send("unreadable-paste", text, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown" });
    unreadable = false;
    // A person attached directly replaces the paste, or types through OpenRig.
    if (condition === "a different label") f.bodies.a = other;
    if (condition === "human input") await f.guard.humanInput("worker@test", async () => {});
    expect(await f.send("next-wake", "next work", { verify: false })).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(f.submissions).toEqual([]);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe(condition === "a different label" ? other : text);
  });

  it("tries a current request after the person's draft clears, without replaying a saved prerequisite", async () => {
    const f = fixture(); await f.enable(); f.bodies.a = "a person's draft";
    const oldPrerequisite = vi.fn();
    expect(await f.send("draft-cleared", "current request", { beforeWrite: oldPrerequisite })).toMatchObject({ outcome: "retained", sent: false });
    expect(f.submissions).toEqual([]);
    f.bodies.a = "";
    // The held request goes once the input is clear, so the sender's resend waits behind it rather than overtaking it, and
    // both go in order. Neither replays the first attempt's prerequisite.
    expect(await f.send("draft-cleared", "current request")).toMatchObject({ outcome: "retained", sent: false, reason: DRAFT_HELD_BEHIND_EARLIER });
    expect(f.submissions).toEqual([]);
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions).toEqual(["current request", "current request"]);
    expect(oldPrerequisite).not.toHaveBeenCalled();
  });

  it("at queue-only, a deliberate send never types over a person's draft and is delivered once the input is empty; OpenRig's own notice is held (#3076)", async () => {
    const f = fixture(); await f.guard.set("a", { mode: "queue-only" }, "human@test", "a person types here");
    f.bodies.a = "a person's draft";
    // The first is held for the draft; the same sender's next one waits behind it, as wherever held messages are typed.
    for (const [urgent, reason] of [[undefined, "draft_input_busy"], [{ by: "lead@test" }, DRAFT_HELD_BEHIND_EARLIER]] as const) {
      expect(await f.send(`qo-draft-${urgent ? "urgent" : "plain"}`, "deliberate send", { verify: false, ...(urgent ? { urgent } : {}) }))
        .toMatchObject({ outcome: "retained", sent: false, reason });
    }
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe("a person's draft");
    f.bodies.a = "";
    // Once the input is empty, a new send from that sender goes after its held ones, which are typed in order.
    expect(await f.send("qo-empty", "deliberate send", { verify: false })).toMatchObject({ outcome: "retained", sent: false, reason: DRAFT_HELD_BEHIND_EARLIER });
    expect(f.submissions).toEqual([]);
    expect(await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("done");
    expect(f.submissions).toEqual(["deliberate send", "Urgent (marked by lead@test):\ndeliberate send", "deliberate send"]);
    const notice = await f.send("qo-notice", "OpenRig notice", { verify: false, openrigNotice: true, urgent: { by: "OpenRig" } });
    // Held for the seat, not refused nor failed: retained in its outbox, nothing written.
    expect(notice).toMatchObject({ ok: true, outcome: "retained", sent: false, reason: "typing_guard_enabled", outboxIds: ["qo-notice"] });
    expect(f.submissions).toHaveLength(3);
  });

  it("delivers at an ordinary empty prompt when receipt bookkeeping is unavailable", async () => {
    const f = fixture(); await f.enable();
    f.db.exec("CREATE TRIGGER fail_delivery_receipt BEFORE UPDATE OF guard_delivery ON outbox_entries BEGIN SELECT RAISE(ABORT, 'fixture receipt unavailable'); END;");
    const result = await f.send("no-receipt", "arrives despite bookkeeping");
    expect(f.submissions).toEqual(["arrives despite bookkeeping"]);
    expect(result).toMatchObject({ ok: true, sent: true });
    expect(result.warning).toMatch(/bookkeeping|receipt/i);
  });

  it("keeps the MCP adapter's principal on the outbox row a draft-aware send writes", async () => {
    const f = fixture(); await f.enable();
    const principal = JSON.stringify({ source: "file", id: "alice" });
    expect(await f.send("with-principal", "for alice", { identityProvenance: "principal:v1", identityPrincipal: principal })).toMatchObject({ ok: true, sent: true });
    expect(f.db.prepare("SELECT identity_provenance AS p, identity_principal AS who FROM outbox_entries WHERE body = 'for alice'").all())
      .toEqual([{ p: "principal:v1", who: principal }]);
  });

  it("protects a human draft without claiming custody when its record cannot be saved", async () => {
    const f = fixture(); await f.enable(); f.bodies.a = "unfinished human input";
    f.db.exec("CREATE TRIGGER fail_held_receipt BEFORE UPDATE OF guard_delivery ON outbox_entries BEGIN SELECT RAISE(ABORT, 'fixture receipt unavailable'); END;");
    const result = await f.send("unsaved-held", "incoming message");
    expect(result).toMatchObject({ ok: false, sent: false, outcome: "failed", reason: "draft_input_busy" });
    expect(result.warning).toMatch(/bookkeeping/);
    expect(result.outboxIds).toBeUndefined();
    expect(f.bodies.a).toBe("unfinished human input"); expect(f.writes).toEqual([]);
  });

  it("a callback throwing null stays an uncertain delivery result", async () => {
    const f = fixture(); await f.enable();
    expect(await f.send("null-callback", "current request", { beforeWrite: () => { throw null; } }))
      .toMatchObject({ ok: false, outcome: "failed", reason: "delivery_indeterminate" });
    expect(f.submissions).toEqual([]);
  });

  it("completes a successful send without requested verification without claiming render proof", async () => {
    const f = fixture(); await f.enable();
    const result = await f.send("no-verify", "message", { verify: false });
    expect(result).toMatchObject({ ok: true, sent: true });
    expect(result.verified).toBeUndefined();
    expect(f.outbox.getById(result.outboxIds![0]!)!.deliveryState).toBe("delivered");
    await f.send("no-verify", "message", { verify: false });
    expect(f.submissions).toEqual(["message", "message"]);
  });

  it("keeps unconfirmed verification honest while allowing a current request", async () => {
    const f = fixture(); await f.enable();
    vi.mocked(f.tmux.capturePaneContent).mockResolvedValue("no render evidence");
    expect(await f.send("not-confirmed")).toMatchObject({ ok: true, sent: true, verified: false });
    await f.send("not-confirmed");
    expect(f.db.prepare("SELECT delivery_state FROM outbox_entries").all()).toEqual([{ delivery_state: "indeterminate" }, { delivery_state: "indeterminate" }]);
    expect(f.submissions).toHaveLength(2);
  });

  // With no authoritative idle hook, a Claude seat's readiness comes from its screen, so the lease-free idle wait would read a draft as
  // needs-input, or an unreadable screen as unknown until the deadline, before the draft-aware check ran. A draft-aware seat keeps the
  // check's immediate result instead.
  it.each(["draft", "unknown"])("a Claude seat with no idle hook returns the exact %s refusal and original ID immediately with wait-for-idle", async condition => {
    const f = fixture(undefined, { runtime: "claude-code", idleHook: false }); await f.enable();
    f.bodies.a = condition === "unknown" ? null : "unfinished human request";
    const reason = condition === "unknown" ? "draft_input_unknown" : "draft_input_busy";
    const sleep = vi.fn((ms: number) => f.advance(ms)); f.hooks.sleep = sleep; // a wait, if any, reaches its deadline
    const held = await f.send("held-claude", "incoming message", { waitForIdleMs: 60000, verify: false });
    expect(held).toMatchObject({ outcome: "retained", sent: false, reason, outboxIds: [expect.any(String)] });
    // An unknown composer and a real draft summarize exactly as before: no input-read detail is added.
    expect(f.guarded.lookup(held.outboxIds![0]!)).toEqual({ id: held.outboxIds![0], state: "held", reason });
    expect(sleep).not.toHaveBeenCalled();
    expect(f.writes).toEqual([]);
    expect(f.outbox.heldForNode("a").items[0]).toMatchObject({ body: "incoming message", deliveryState: "retained" });
  });

  it("a Claude seat with no idle hook and an empty input box takes a wait-for-idle send once", async () => {
    const f = fixture(undefined, { runtime: "claude-code", idleHook: false }); await f.enable();
    expect(await f.send("empty-claude", "incoming message", { waitForIdleMs: 60000, verify: false })).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual(["incoming message"]);
  });

  it.each([false, true])("preserves old uncertainty but allows a current request (generic recovery first: %s)", async genericFirst => {
    const first = fixture(); await first.enable(); first.bodies.a = "draft"; await first.send("crash");
    first.db.exec("UPDATE outbox_entries SET delivery_state='sending',guard_delivery=json_remove(guard_delivery,'$.result');");
    const resumed = fixture(first.db.serialize());
    const interrupted = resumed.outbox.listForSender("human@test")[0]!.outboxId;
    expect(resumed.guarded.lookup(interrupted)).toMatchObject({ state: "sending", reason: "delivery_in_progress" });
    if (genericFirst) resumed.outbox.reconcileAbandonedSending("crash");
    resumed.guarded.recover();
    expect(resumed.guarded.lookup(interrupted)).toMatchObject({ state: "indeterminate", reason: "interrupted_write" });
    expect(await resumed.send("crash")).toMatchObject({ ok: true, sent: true });
    expect(resumed.submissions).toEqual(["incoming message"]);
    expect(resumed.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE delivery_state='indeterminate'").get()).toEqual({ n: 1 });
  });

  it("serializes current requests and waits for active input on shutdown", async () => {
    const f = fixture(); await f.enable(); const entered = signal(), release = signal();
    f.hooks.paste = async () => { entered.release(); await release.ready; };
    const sending = f.send("concurrent"); await entered.ready;
    const second = f.send("concurrent");
    let stopped = false; const stopping = f.guarded.stop().then(() => { stopped = true; });
    await Promise.resolve(); expect(stopped).toBe(false);
    release.release(); await Promise.all([sending, second, stopping]);
    expect(f.submissions).toEqual(["incoming message", "incoming message"]);
  });

  it("leaves human edits visible and never replays an already-pasted message", async () => {
    const f = fixture(); await f.enable();
    f.hooks.sleep = ms => { if (ms === 200) f.bodies.a += " plus a human draft"; };
    expect(await f.send("late")).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed" });
    expect(f.bodies.a).toBe("incoming message plus a human draft");
    await f.send("late"); expect(f.writes).toHaveLength(1); expect(f.submissions).toEqual([]);
  });

  it.each([false, true])("does not claim no write for an unknown native result (wait mode: %s)", async wait => {
    const f = fixture(); await f.enable();
    f.hooks.paste = () => { f.bodies.a = "incoming message"; throw new Error("lost native result after dispatch"); };
    const opts = wait ? { waitForIdleMs: 1000 } : {};
    const result = await f.send("unknown-write", "incoming message", opts);
    expect(result).toMatchObject({ ok: false });
    expect(result.sent).toBeUndefined();
    await f.send("unknown-write", "incoming message", opts);
    expect(f.submissions).toEqual([]);
  });

  it("reports actual delivered input when a final ledger update fails", async () => {
    const f = fixture(); await f.enable();
    const finalize = vi.spyOn(OutboxHandler.prototype, "finalizeDelivery").mockImplementationOnce(() => { throw new Error("ledger failure"); });
    try {
      const result = await f.send("ledger-failure");
      expect(result).toMatchObject({ ok: true, sent: true, verified: true });
      expect(result.warning).toMatch(/bookkeeping/);
      await f.send("ledger-failure");
      expect(f.submissions).toEqual(["incoming message", "incoming message"]);
    } finally { finalize.mockRestore(); }
  });


  it("reports current input without requiring a historical receipt read", async () => {
    const f = fixture(); await f.enable();
    const prepare = f.db.prepare.bind(f.db);
    let finalized = false;
    const finalize = OutboxHandler.prototype.finalizeDelivery;
    const finalizer = vi.spyOn(OutboxHandler.prototype, "finalizeDelivery").mockImplementation(function (this: OutboxHandler, id, state) {
      const result = finalize.call(this, id, state); finalized = true; return result;
    });
    const reader = vi.spyOn(f.db, "prepare").mockImplementation((sql: string) => {
      if (finalized && sql === "SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?") throw new Error("receipt unavailable");
      return prepare(sql);
    });
    try {
      const result = await f.send("lost-receipt");
      expect(result).toMatchObject({ ok: true, sent: true });
      expect(f.submissions).toHaveLength(1);
    } finally { reader.mockRestore(); finalizer.mockRestore(); }
    expect(await f.send("lost-receipt")).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toHaveLength(2);
  });

  it("does not serialize or replay a live prerequisite", async () => {
    const f = fixture(); await f.enable(); f.bodies.a = "draft"; const beforeWrite = vi.fn();
    expect(await f.send("live", "message", { beforeWrite })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    // The resend waits behind the held message (same sender), and both go in order; the live prerequisite never runs.
    f.bodies.a = ""; expect(await f.send("live", "message")).toMatchObject({ outcome: "retained", reason: DRAFT_HELD_BEHIND_EARLIER });
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(beforeWrite).not.toHaveBeenCalled(); expect(f.submissions).toEqual(["message", "message"]);
  });
});

describe("supported seat and queue integration", () => {
  it.each(["failed", "indeterminate", "sending"])("startup recovery attempts a still-current %s queue wake", async state => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const id = "wake-intent-" + item.qitemId;
    const original = f.outbox.getById(id)!;
    f.db.prepare("UPDATE outbox_entries SET delivery_state=? WHERE outbox_id=?").run(state, id);
    const reopened = fixture(f.db.serialize());
    reopened.repo.reconcileAbandonedWakeIntents();
    await reopened.repo.drainPendingWakeIntents();
    expect(reopened.submissions).toHaveLength(1);
    expect(reopened.submissions[0]).toContain(original.body);
    expect(reopened.submissions[0]).toMatch(/may (?:repeat|be repeated)/i);
    expect(reopened.outbox.getById(id)!.body).toBe(original.body);
    expect(reopened.outbox.getById(id)!.deliveryState).toBe("delivered");
    expect(reopened.repo.getById(item.qitemId)!.state).toBe("pending");
    expect(reopened.db.prepare("SELECT count(*) AS n FROM queue_items").get()).toEqual({ n: 1 });
    expect(reopened.bodies.b).toBe("");
    await reopened.repo.drainPendingWakeIntents();
    expect(reopened.submissions).toHaveLength(1);
  });

  it.each(["delivered", "retained", "retired"])("startup recovery leaves a %s queue wake alone", async state => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const id = "wake-intent-" + item.qitemId;
    f.db.prepare("UPDATE outbox_entries SET delivery_state=? WHERE outbox_id=?").run(state, id);
    const reopened = fixture(f.db.serialize());
    reopened.repo.reconcileAbandonedWakeIntents();
    await reopened.repo.drainPendingWakeIntents();
    expect(reopened.writes).toEqual([]);
    expect(reopened.outbox.getById(id)!.deliveryState).toBe(state);
  });

  it.each(["closed", "claimed", "reassigned", "absent-pane", "replacement"].flatMap(state =>
    [false, true].map(draftAware => ({ state, draftAware }))))("recovery does not paste for $state work (draft-aware: $draftAware)", async ({ state, draftAware }) => {
    const f = fixture(undefined, { runtime: "claude-code" }); if (draftAware) await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const id = "wake-intent-" + item.qitemId;
    f.db.prepare("UPDATE outbox_entries SET delivery_state='indeterminate' WHERE outbox_id=?").run(id);
    if (state === "closed") f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId);
    if (state === "claimed") f.repo.claim({ qitemId: item.qitemId, destinationSession: "worker@test" });
    if (state === "reassigned") f.db.prepare("UPDATE queue_items SET destination_session='sibling@test' WHERE qitem_id=?").run(item.qitemId);
    if (state === "absent-pane") f.db.prepare("UPDATE sessions SET status='exited' WHERE node_id='a'").run();
    if (state === "replacement") f.db.exec("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('next-a','a',2,'replacement-a','fresh')");
    const reopened = fixture(f.db.serialize());
    if (state === "absent-pane") vi.mocked(reopened.tmux.probeSession).mockResolvedValue({ state: "absent" });
    reopened.repo.reconcileAbandonedWakeIntents();
    await reopened.repo.drainPendingWakeIntents();
    expect(reopened.writes).toEqual([]);
  });

  it("tries a failed recovery once per pass even when the native result stays unknown", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const id = "wake-intent-" + item.qitemId;
    f.db.prepare("UPDATE outbox_entries SET delivery_state='indeterminate' WHERE outbox_id=?").run(id);
    let attempts = 0;
    f.hooks.paste = () => { attempts++; throw new Error("native result unavailable"); };
    await f.repo.drainPendingWakeIntents();
    expect(attempts).toBe(1);
    expect(f.outbox.getById(id)!.deliveryState).toBe("indeterminate");
    expect(f.repo.getById(item.qitemId)!.lastNudgeWireResult).toMatch(/^indeterminate:/);
  });

  it("keeps earlier uncertainty when a recovery fails before input", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work", nudge: false });
    const id = "wake-intent-" + item.qitemId;
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    f.db.prepare("UPDATE outbox_entries SET delivery_state='indeterminate' WHERE outbox_id=?").run(id);
    vi.spyOn(f.tmux, "probeSession").mockResolvedValue({ state: "absent" });
    expect(await f.repo.drainPendingWakeIntents()).toMatchObject({ indeterminate: 1, failed: 0 });
    expect(f.writes).toEqual([]);
    expect(f.outbox.getById(id)!.deliveryState).toBe("indeterminate");
    expect(f.repo.getById(item.qitemId)!.lastNudgeWireResult).toMatch(/^indeterminate:/);
  });

  it("does not describe an earlier attempt for a never-attempted pending wake", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    await f.repo.drainPendingWakeIntents();
    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).not.toContain("earlier unconfirmed attempt");
  });

  it("reads current recovery candidates without visiting historical uncertain notifications", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    const old = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "old work", nudge: false });
    f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(old.qitemId);
    f.db.transaction(() => { for (let i = 0; i < 600; i++) f.outbox.record({ outboxId: `wake-intent-history-${i}`, senderSession: "sender@test", destinationSession: "worker@test", body: "historical", auditPointer: old.qitemId }); })();
    f.db.exec("UPDATE outbox_entries SET delivery_state='indeterminate' WHERE outbox_id LIKE 'wake-intent-history-%'");
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "current work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const reads = vi.spyOn(f.outbox, "getById");
    await f.repo.drainPendingWakeIntents();
    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).toContain(item.qitemId);
    expect(reads.mock.calls.length).toBeLessThan(10);
  });

  it.each(["draft_input_changed", "delivery_indeterminate", "submit_failed", "send_failed"])(
    "keeps a committed wake's %s outcome indeterminate in the queue", async reason => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId;
      f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      if (reason === "draft_input_changed") f.hooks.sleep = ms => { if (ms === 200) f.bodies.a += " plus a human draft"; };
      if (reason === "delivery_indeterminate") f.hooks.sleep = () => { throw new Error("interrupted after the paste"); };
      if (reason === "submit_failed") vi.spyOn(f.tmux, "sendKeys").mockResolvedValue({ ok: false, code: "tmux_error", message: "lost Enter result" });
      if (reason === "send_failed") f.hooks.paste = () => { f.bodies.a = "possibly pasted"; throw new Error("lost native paste result"); };

      await f.repo.drainPendingWakeIntents();
      const receipt = JSON.parse((f.db.prepare("SELECT guard_delivery AS value FROM outbox_entries WHERE outbox_id=?").get(id) as { value: string }).value);
      expect(receipt.result).toMatchObject({ ok: false, reason });
      expect(receipt.result.delivery).toBeUndefined();
      expect(f.repo.getById(item.qitemId)!.lastNudgeWireResult).toMatch(/^indeterminate:/);
      expect(f.outbox.getById(id)!.deliveryState).toBe("indeterminate");
      expect(f.submissions).toEqual([]);
    },
  );

  it.each(["ladder", "legacy-boot"])("delivers a %s nudge without a precommitted outbox entry", async path => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    if (path === "ladder") await f.repo.maybeNudge(item.qitemId, "worker@test", true, "sender@test");
    else await f.repo.recoverLostNudge(item.qitemId, "worker@test", "sender@test");
    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).toContain(item.qitemId);
    expect(f.bodies.b).toBe("");
    expect(f.repo.getById(item.qitemId)!.lastNudgeWireResult).toBe("verified");
  });

  it.each(["current", "closed", "reassigned"])("checks the %s queue facts without saved delivery bookkeeping", async state => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.db.exec("CREATE TRIGGER unavailable_nudge_receipt BEFORE UPDATE OF guard_delivery ON outbox_entries BEGIN SELECT RAISE(ABORT, 'fixture receipt unavailable'); END;");
    f.hooks.load = () => {
      if (state === "closed") f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId);
      if (state === "reassigned") f.db.prepare("UPDATE queue_items SET destination_session='sibling@test' WHERE qitem_id=?").run(item.qitemId);
    };
    await f.repo.maybeNudge(item.qitemId, "worker@test", true, "sender@test");
    expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries").get()).toEqual({ n: 0 });
    if (state === "current") {
      expect(f.submissions).toHaveLength(1);
      expect(f.submissions[0]).toContain(item.qitemId);
      expect(f.repo.getById(item.qitemId)!.lastNudgeWireResult).toBe("verified");
    } else expect(f.writes).toEqual([]);
    expect(f.bodies.b).toBe("");
  });

  it("exposes exact held reasons, audit identity and retirement through HTTP", async () => {
    const f = fixture(); f.bodies.a = "draft";
    expect((await f.post("/api/seat/set-typing-guard/worker@test", { mode: "draft-aware", actor: "spoof", reason: "draft" })).status).toBe(200);
    expect(f.db.prepare("SELECT actor FROM seat_delivery_guards").get()).toEqual({ actor: "human@test" });
    const response = await f.post("/api/transport/send", { session: "worker@test", text: "http message", deliveryId: "http", actorSession: "spoof", verify: true });
    const held = await response.json();
    expect(held).toMatchObject({ outcome: "retained", reason: "draft_input_busy", outboxIds: [expect.any(String)] });
    const id = held.outboxIds[0];
    const page = await (await f.app.request("/api/seat/held-messages/worker@test")).json();
    expect(page.items[0]).toMatchObject({ senderSession: "human@test", body: "http message", delivery: { state: "held", reason: "draft_input_busy" } });
    expect(f.db.prepare("SELECT identity_provenance FROM outbox_entries").get()).toEqual({ identity_provenance: "transport:v1" });
    expect(await (await f.app.request("/api/seat/status/worker@test")).json()).toMatchObject({ typingGuard: { effectiveMode: "draft-aware", heldCount: 1 } });
    expect((await f.post(`/api/seat/retire-held-message/sibling@test/${id}`, { reason: "read" })).status).toBe(404);
    expect((await f.post(`/api/seat/retire-held-message/worker@test/${id}`, { reason: "read" })).status).toBe(200);
    expect(await (await f.app.request(`/api/seat/held-messages/worker@test?id=${id}`)).json()).toMatchObject({ entry: { deliveryState: "retired" }, delivery: { state: "held", reason: "message_retired" } });
    expect(f.writes).toEqual([]); // Retirement itself did not type anything.
    f.bodies.a = ""; expect(await f.send("http", "http message")).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual(["http message"]);
  });

  it.each(["typed", "native"])("%s route retention alone does not project a delivery attempt through HTTP", async route => {
    const f = fixture();
    await f.guard.set("a", { mode: "hold" }, "human@test", "quiet seat");
    f.db.prepare("UPDATE nodes SET input_route=? WHERE id='a'").run(route);
    const result = await f.send("route-only", "held by level");
    expect(result).toMatchObject({ outcome: "retained", sent: false, reason: "typing_guard_enabled" });
    const id = result.outboxIds![0]!;
    expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "retained", body: "held by level" });
    expect(f.outbox.inputRoute(id)).toBe(route);
    expect(f.guarded.lookup(id)).toBeNull();
    const page = await (await f.app.request("/api/seat/held-messages/worker@test")).json();
    expect(page.items[0].delivery).toBeUndefined();
    const detail = await (await f.app.request(`/api/seat/held-messages/worker@test?id=${id}`)).json();
    expect(detail.delivery).toBeUndefined();
    expect(f.writes).toEqual([]);
  });

  it("native admission and lost receiver ownership remain visible in delivery history", () => {
    const f = fixture();
    const input = { outboxId: "native-attempt", senderSession: "human@test", destinationSession: "worker@test", body: "native input" };
    f.outbox.retain(input, f.guard.target("worker@test"));
    f.outbox.admitRunner({ ...input, nodeId: "a", runId: "projection-run", kind: "input", inputRoute: "native", payload: { text: input.body } });
    expect(f.guarded.lookup(input.outboxId)).toMatchObject({ state: "sending", reason: "delivery_in_progress" });
    f.outbox.updateRunner("a", "projection-run", input.outboxId, 1, "offered");
    f.outbox.forgetRunnerMap("a", "projection-run");
    expect(f.guarded.lookup(input.outboxId)).toMatchObject({ state: "indeterminate", reason: "interrupted_write" });
    expect(f.outbox.runnerReceipt(input.outboxId)).toMatchObject({ reconciliation: "receiver_state_lost" });
    expect(f.writes).toEqual([]);
  });

  it("attempts each explicit HTTP request despite a reused caller ID", async () => {
    const f = fixture(); await f.enable();
    const send = () => f.post("/api/transport/send", { session: "worker@test", text: "http success", deliveryId: "http-success", verify: true });
    expect(await (await send()).json()).toMatchObject({ ok: true, verified: true });
    expect(await (await send()).json()).toMatchObject({ ok: true, verified: true });
    expect(f.submissions).toEqual(["http success", "http success"]);
  });

  it("broadcast preserves one original record per recipient", async () => {
    const f = fixture(); await f.enable();
    expect(await (await f.post("/api/transport/broadcast", { sessions: ["worker@test", "sibling@test"], text: "broadcast message", verify: true })).json()).toMatchObject({ sent: 2, failed: 0 });
    expect(f.db.prepare("SELECT count(*) n FROM outbox_entries").get()).toEqual({ n: 2 });
    expect(f.submissions).toEqual(["broadcast message", "broadcast message"]);
  });

  it("rejects invalid modes, ambiguous controls and obsolete retry settings", async () => {
    const f = fixture();
    for (const body of [{ enabled: true, mode: "draft-aware", reason: "ambiguous" }, { reason: "missing" }, { enabled: "true", reason: "type" },
      { mode: "automatic", reason: "old mode" }, { mode: "draft-aware", maxAttempts: 3, reason: "obsolete" },
      { mode: "draft-aware", holdSeconds: 60, reason: "obsolete" }, { mode: "hold" }]) {
      expect((await f.post("/api/seat/set-typing-guard/worker@test", body)).status).toBe(400);
    }
  });

  it("hold keeps messages indefinitely while a sibling still receives sends", async () => {
    const f = fixture(); await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    expect(await f.send("inbox")).toMatchObject({ outcome: "retained", reason: "typing_guard_enabled" });
    expect(await f.transport.send("sibling@test", "sibling message", { verify: true })).toMatchObject({ ok: true });
    await f.enable(); expect(await f.send("inbox")).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual(["sibling message", "incoming message"]);
  });

  // Queue wakes go to an agent seat: a wake to a terminal seat types nothing before any draft check (gateway-destination-routing covers it).
  it("a held queue wake remains on the existing queue recovery path without a second scheduler", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    const id = "wake-intent-" + item.qitemId;
    expect(f.guarded.lookup(id)).toMatchObject({ state: "held", reason: "draft_input_busy" });
    f.bodies.a = ""; await f.repo.drainPendingWakeIntents();
    expect(f.outbox.getById(id)!.deliveryState).toBe("retained");
    expect(f.repo.getById(item.qitemId)!.state).toBe("pending"); expect(f.writes).toEqual([]);
  });

  /** Idle reports far enough apart to be distinct tries: each one past the quiet interval of the one before. */
  const spacedIdleReports = async (f: ReturnType<typeof fixture>, n: number) => {
    // Starts a minute back, so every try's time is past once the real clock returns (the ladder reads times after it).
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() - 60_000);
    try {
      for (let i = 0; i < n; i++) { await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle"); vi.setSystemTime(Date.now() + 5_000); }
    } finally { vi.useRealTimers(); }
  };

  // #48: the seat's idle report retries a draft-held wake through the same guarded delivery, within the wake retry cap.
  it("delivers a draft-held queue wake on the seat's next idle report once the draft has cleared", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    f.bodies.a = "";
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");
    expect(f.outbox.getById("wake-intent-" + item.qitemId)!.deliveryState).toBe("delivered");
    expect(f.submissions.some(s => s.includes(item.qitemId))).toBe(true);
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).not.toMatch(/^retained:/);
  });

  it("keeps a draft-held wake held while the draft stays, one bounded attempt per idle report, never typing over it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    // Distinct idle reports, each past the quiet interval: reports within it are one burst and one try (below).
    await spacedIdleReports(f, 5);
    expect(f.outbox.getById("wake-intent-" + item.qitemId)!.deliveryState).toBe("retained");
    expect(f.writes).toEqual([]);
    const attempts = f.repo.listTransitions(item.qitemId).filter(t => t.transitionNote?.startsWith("wake-attempt:"));
    expect(attempts.map(t => t.transitionNote)).toEqual([1, 2, 3].map(n => `wake-attempt: ${n}/3 outcome=retained:draft_aware trigger=seat-idle`));
  });

  it("never retries a hold-mode wake, and a running report retries nothing", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    const held = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(held.qitemId)!.lastNudgeResult).toBe("retained:typing_guard"));
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");
    expect(f.outbox.getById("wake-intent-" + held.qitemId)!.deliveryState).toBe("retained");

    const g = fixture(undefined, { runtime: "claude-code" }); await g.enable(); g.bodies.a = "draft";
    const drafted = await g.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(g.repo.getById(drafted.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    g.bodies.a = "";
    await g.repo.retryDraftHeldWakesOnIdle("worker@test", "running");
    expect(g.outbox.getById("wake-intent-" + drafted.qitemId)!.deliveryState).toBe("retained");
    expect([...f.writes, ...g.writes]).toEqual([]);
  });

  // #48: past the bound (draft-aware) or the window (hold), the owner's escalation and the sender's notice go out once
  // per held episode, and nothing is typed into the held seat.
  const heldLadder = async (f: ReturnType<typeof fixture>, window: number) => {
    const { runWakeLadderTick } = await import("../src/domain/queue-wake-ladder.js");
    return async () => {
      // A zero retry interval: the ladder acts on these rows without waiting out the interval after their last attempt.
      const result = await runWakeLadderTick({ db: f.db, queueRepo: f.repo, retryCap: 3, retryIntervalSeconds: 0, unconfirmedWindowMinutes: window,
        resolveOrchestrator: () => "orch@test", attemptWake: async () => "verified" });
      expect(result).not.toMatchObject({ outcome: "failed" });
      return result;
    };
  };
  const notes = (f: ReturnType<typeof fixture>, qitemId: string, prefix: string) =>
    f.repo.listTransitions(qitemId).map(t => t.transitionNote ?? "").filter(n => n.startsWith(prefix));
  const typedInto = (f: ReturnType<typeof fixture>, node: string) => f.writes.filter(w => w.startsWith(`paste:${node}:`) || w.startsWith(`keys:${node}:`));

  it("tells the owner and the sender once when a draft-held wake is still held at the retry cap, typing nothing into the held seat", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    f.db.prepare("UPDATE nodes SET runtime='claude-code' WHERE id='b'").run();
    const item = await f.repo.create({ sourceSession: "sibling@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    const tick = await heldLadder(f, 30);
    await tick();
    expect(notes(f, item.qitemId, "escalation-rung:")).toEqual([]);
    await spacedIdleReports(f, 3);
    await tick(); await tick();
    expect(notes(f, item.qitemId, "escalation-rung: orchestrator -> orch@test")).toHaveLength(1);
    expect(notes(f, item.qitemId, "escalation-rung:")[0]).toMatch(/held by worker@test's draft-aware guard for \d+ min \(3 retries\): each try stopped before typing anything/);
    expect(notes(f, item.qitemId, "held-sender-notice: sibling@test outcome=")).toHaveLength(1);
    expect(f.submissions.filter(s => s.includes(`Your queue row ${item.qitemId} to worker@test is still held after`) && s.includes("(3 retries)"))).toHaveLength(1);
    expect(typedInto(f, "a")).toEqual([]);
    expect(f.repo.getById(item.qitemId)).toMatchObject({ state: "pending", lastNudgeResult: "retained:draft_aware" });
  });

  it("tells the owner and the sender once about a hold-mode wake past the window, typing nothing into the held seat", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    f.db.prepare("UPDATE nodes SET runtime='claude-code' WHERE id='b'").run();
    const item = await f.repo.create({ sourceSession: "sibling@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:typing_guard"));
    const tick = await heldLadder(f, 30);
    await tick();
    expect(notes(f, item.qitemId, "escalation-rung:")).toEqual([]);
    f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.now() - 45 * 60_000).toISOString(), item.qitemId);
    await tick(); await tick();
    expect(notes(f, item.qitemId, "escalation-rung: orchestrator -> orch@test")).toHaveLength(1);
    expect(notes(f, item.qitemId, "escalation-rung:")[0]).toContain("read it with rig seat held-messages worker@test");
    expect(notes(f, item.qitemId, "held-sender-notice: sibling@test outcome=")).toHaveLength(1);
    const told = f.submissions.filter(s => s.includes(`Your queue row ${item.qitemId} to worker@test is held, not lost`));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("rig seat held-messages worker@test");
    expect(typedInto(f, "a")).toEqual([]);
    expect(f.outbox.getById("wake-intent-" + item.qitemId)!.deliveryState).toBe("retained");
  });

  it("tells the owner and the sender once when a draft left in the box gives no idle report, once the window passes", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    f.db.prepare("UPDATE nodes SET runtime='claude-code' WHERE id='b'").run();
    const item = await f.repo.create({ sourceSession: "sibling@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    const tick = await heldLadder(f, 30);
    await tick();
    expect(notes(f, item.qitemId, "escalation-rung:")).toEqual([]);
    f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.now() - 45 * 60_000).toISOString(), item.qitemId);
    await tick(); await tick();
    expect(notes(f, item.qitemId, "escalation-rung: orchestrator -> orch@test")).toHaveLength(1);
    expect(notes(f, item.qitemId, "escalation-rung:")[0]).toContain("held by worker@test's draft-aware guard for 45 min (0 retries)");
    expect(notes(f, item.qitemId, "held-sender-notice: sibling@test outcome=")).toHaveLength(1);
    expect(f.submissions.filter(s => s.includes(`Your queue row ${item.qitemId} to worker@test is still held after 45 min (0 retries)`))).toHaveLength(1);
    expect(notes(f, item.qitemId, "wake-attempt:")).toEqual([]);
    expect(typedInto(f, "a")).toEqual([]);
  });

  it("never retries a draft-held wake once the seat has left draft-aware mode: switching modes replays nothing", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    await f.guard.set("a", { mode: "off" }, "human@test", "guard off");
    f.bodies.a = "";
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");
    expect(f.outbox.getById("wake-intent-" + item.qitemId)!.deliveryState).toBe("retained");
    expect(notes(f, item.qitemId, "wake-attempt:")).toEqual([]);
    expect(typedInto(f, "a")).toEqual([]);
  });

  // #4041: handing work over is how it ordinarily reaches a seat, so a handoff successor held for a draft has the same one
  // retry owner as a created row: the seat's idle report and the sweep's offer, not also the ladder's timer.
  it("gives a handoff successor's draft-held wake the idle retry and the sweep's offer, and the ladder doesn't retry it too", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const src = await f.repo.create({ sourceSession: "sender@test", destinationSession: "sibling@test", body: "queued work", nudge: false });
    const { created } = await f.repo.handoff({ qitemId: src.qitemId, fromSession: "sibling@test", toSession: "worker@test" });
    const id = created.qitemId;
    await vi.waitFor(() => expect(f.repo.getById(id)!.lastNudgeResult).toBe("retained:draft_aware"));
    expect(f.repo.getById(id)!.handedOffFrom).toBe(src.qitemId);
    const tick = await heldLadder(f, 30);
    await tick();   // inside the cap and the window, with a zero retry interval: the ladder's timer leaves it alone
    expect(notes(f, id, "wake-attempt:")).toEqual([]);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() - 60_000);
    try {
      const t0 = Date.now();
      f.bodies.a = ""; f.hooks.clients = () => `0|${Math.floor(t0 / 1000)}\n`;   // the person's Enter, this second
      await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // the activity path's try, held by the quiet window
      expect(notes(f, id, "wake-attempt:")).toEqual(["wake-attempt: 1/3 outcome=retained:draft_aware trigger=seat-idle"]);
      const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) });
      attachDraftHeldReoffer(structural, f.repo, () => "idle", { quietUntil: name => f.guard.inputQuietUntil(name) });
      vi.setSystemTime(t0 + 4_600);   // no new report: only the sweep's offer
      await structural.pollAllRunningTmuxSeats(f.db);
      await vi.waitFor(() => expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("delivered"));
    } finally { vi.useRealTimers(); }
    expect(f.submissions.filter(s => s.includes(id))).toHaveLength(1);
  });

  // A successor held for a draft that the person then deletes, or walks away from, gives no activity report. It still gets
  // the sweep's one offer, timed from when its wake was held, so it goes instead of waiting for the owner's escalation.
  it("offers a held successor with no try yet from the sweep once its draft is cleared with no report, and it goes once", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const src = await f.repo.create({ sourceSession: "sender@test", destinationSession: "sibling@test", body: "queued work", nudge: false });
    const { created } = await f.repo.handoff({ qitemId: src.qitemId, fromSession: "sibling@test", toSession: "worker@test" });
    const id = created.qitemId;
    await vi.waitFor(() => expect(f.repo.getById(id)!.lastNudgeResult).toBe("retained:draft_aware"));
    expect(notes(f, id, "wake-attempt:")).toEqual([]);   // the handoff's own held wake isn't a try
    const heldAt = Date.parse(f.repo.getById(id)!.lastNudgeAttempt!);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      f.bodies.a = ""; f.hooks.clients = () => `0|${Math.floor(heldAt / 1000)}\n`;   // the draft cleared then; no report
      const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) });
      attachDraftHeldReoffer(structural, f.repo, () => "idle", { quietUntil: name => f.guard.inputQuietUntil(name) });
      vi.setSystemTime(heldAt + 4_600);   // past the interval and the terminal's quiet window
      await structural.pollAllRunningTmuxSeats(f.db);
      await vi.waitFor(() => expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("delivered"));
    } finally { vi.useRealTimers(); }
    expect(f.submissions.filter(s => s.includes(id))).toHaveLength(1);
    expect(notes(f, id, "wake-attempt:")).toHaveLength(1);   // the offer's one try, which delivered it
  });

  it("sends no typed notice to a sender who is a person; the owner's escalation still goes out", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    const item = await f.repo.create({ sourceSession: "human@kernel", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:typing_guard"));
    f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.now() - 45 * 60_000).toISOString(), item.qitemId);
    const tick = await heldLadder(f, 30);
    await tick(); await tick();
    expect(notes(f, item.qitemId, "escalation-rung: orchestrator -> orch@test")).toHaveLength(1);
    expect(notes(f, item.qitemId, "held-sender-notice:")).toEqual([]);
    expect(f.submissions.filter(s => s.includes(`Your queue row ${item.qitemId}`))).toEqual([]);
  });

  // #48: the sender's notice is in the outbox before the owner's rung is marked, so neither a restart between the two nor a
  // send that definitely wrote nothing loses it or marks it told; a send that may have landed is never repeated.
  const heldPastWindow = async (f: ReturnType<typeof fixture>) => {
    await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    f.db.prepare("UPDATE nodes SET runtime='claude-code' WHERE id='b'").run();
    const item = await f.repo.create({ sourceSession: "sibling@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:typing_guard"));
    return item;
  };
  const toRung = async (f: ReturnType<typeof fixture>, qitemId: string, tick: () => Promise<unknown>) => {
    await tick();
    f.db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(new Date(Date.now() - 45 * 60_000).toISOString(), qitemId);
    for (let i = 0; i < 3 && notes(f, qitemId, "escalation-rung: orchestrator").length === 0; i++) await tick();
    expect(notes(f, qitemId, "escalation-rung: orchestrator -> orch@test")).toHaveLength(1);
  };
  const toldOf = (f: ReturnType<typeof fixture>, qitemId: string) =>
    f.submissions.filter(s => s.includes(`Your queue row ${qitemId} to worker@test is held, not lost`));

  it("a restart between the owner's rung and the sender's notice leaves the notice owed, and the next daemon sends it once", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    const item = await heldPastWindow(f);
    const { runWakeLadderTick } = await import("../src/domain/queue-wake-ladder.js");
    const tickWith = (repo: QueueRepository) => runWakeLadderTick({ db: f.db, queueRepo: repo, retryCap: 3, retryIntervalSeconds: 0,
      unconfirmedWindowMinutes: 30, resolveOrchestrator: () => "orch@test", attemptWake: async () => "verified" });
    // The daemon that stops: the same database and outbox, and it never gets to send (no transport).
    const stopped = new QueueRepository(f.db, new EventBus(f.db), { loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    stopped.attachOutbox(f.outbox);
    await toRung(f, item.qitemId, () => tickWith(stopped));
    expect(notes(f, item.qitemId, "held-sender-notice:")).toEqual([]);
    expect(toldOf(f, item.qitemId)).toEqual([]);
    expect(f.repo.listOwedHeldSenderNotices()).toEqual([expect.objectContaining({ sender: "sibling@test", qitemId: item.qitemId, state: "pending" })]);
    // The daemon after the restart.
    await tickWith(f.repo); await tickWith(f.repo);
    expect(toldOf(f, item.qitemId)).toHaveLength(1);
    expect(notes(f, item.qitemId, "held-sender-notice: sibling@test outcome=")).toHaveLength(1);
    expect(f.repo.listOwedHeldSenderNotices()).toEqual([]);
    expect(typedInto(f, "a")).toEqual([]);
  });

  it("a sender notice that definitely wrote nothing is recorded as failed, stays owed and goes again; the owner's escalation stands", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    const item = await heldPastWindow(f);
    // The sender's seat can't be reached on the first try, before anything is typed (the transport's own no-write shape).
    vi.spyOn(f.transport, "send").mockImplementationOnce(async (session: string) =>
      ({ ok: false, sessionName: session, sent: false, inputPhase: "not_reached", reason: "session_missing", error: "No text was sent." }) as never);
    const tick = await heldLadder(f, 30);
    await toRung(f, item.qitemId, tick);
    expect(notes(f, item.qitemId, "held-sender-notice: sibling@test outcome=")).toEqual([expect.stringContaining("outcome=failed:")]);
    const [owed] = f.repo.listOwedHeldSenderNotices();
    expect(owed).toMatchObject({ sender: "sibling@test", qitemId: item.qitemId, state: "failed" });
    expect(toldOf(f, item.qitemId)).toEqual([]);
    await tick();
    expect(toldOf(f, item.qitemId)).toHaveLength(1);
    expect(notes(f, item.qitemId, "held-sender-notice: sibling@test outcome=")).toHaveLength(2);
    expect(f.outbox.getById(owed!.outboxId)!.deliveryState).not.toMatch(/^(pending|failed|sending)$/);
    await tick();
    expect(toldOf(f, item.qitemId)).toHaveLength(1);
    expect(notes(f, item.qitemId, "escalation-rung: orchestrator -> orch@test")).toHaveLength(1);
    expect(typedInto(f, "a")).toEqual([]);
  });

  it("an owed notice behind more than a page of capped ones is still reached and sent once; the capped ones keep their evidence", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    const item = await heldPastWindow(f);
    const { runWakeLadderTick } = await import("../src/domain/queue-wake-ladder.js");
    const { lastMeaningfulTransition } = await import("../src/domain/queue-waiting.js");
    const tickWith = (repo: QueueRepository) => runWakeLadderTick({ db: f.db, queueRepo: repo, retryCap: 3, retryIntervalSeconds: 0,
      unconfirmedWindowMinutes: 30, resolveOrchestrator: () => "orch@test", attemptWake: async () => "verified" });
    // The owed notice: staged at the owner's rung by a daemon that stopped before it could send.
    const stopped = new QueueRepository(f.db, new EventBus(f.db), { loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    stopped.attachOutbox(f.outbox);
    await toRung(f, item.qitemId, () => tickWith(stopped));
    const [owed] = f.repo.listOwedHeldSenderNotices();
    expect(owed).toMatchObject({ qitemId: item.qitemId, state: "pending" });
    // Ahead of it, 51 older notices whose rows are still held in their episode and whose tries reached the cap (3).
    const ladder = f.repo.listTransitions(item.qitemId).find(t => t.transitionNote?.startsWith("escalation-rung:"))!.actorSession;
    const { ts_dispatched } = f.db.prepare("SELECT ts_dispatched FROM outbox_entries WHERE outbox_id = ?").get(owed!.outboxId) as { ts_dispatched: string };
    const older = new Date(Date.parse(ts_dispatched) - 60_000).toISOString();
    const capped: string[] = [];
    for (let i = 0; i < 51; i++) {
      const row = await f.repo.create({ sourceSession: item.sourceSession, destinationSession: item.destinationSession, body: `older work ${i}`, nudge: false });
      f.db.prepare("UPDATE queue_items SET last_nudge_result = 'retained:typing_guard' WHERE qitem_id = ?").run(row.qitemId);
      const id = f.repo.stageHeldSenderNotice(row.qitemId, lastMeaningfulTransition(f.db, row.qitemId)!.id, item.sourceSession, "older notice")!;
      f.db.prepare("UPDATE outbox_entries SET delivery_state = 'failed', ts_dispatched = ? WHERE outbox_id = ?").run(older, id);
      for (let n = 0; n < 3; n++) f.repo.transitionLog.append({ qitemId: row.qitemId, state: "pending", actorSession: ladder,
        transitionNote: `held-sender-notice: ${item.sourceSession} outcome=failed:session_missing` });
      capped.push(id);
    }
    expect(f.repo.listOwedHeldSenderNotices().map(o => o.outboxId)).not.toContain(owed!.outboxId);
    await tickWith(f.repo); await tickWith(f.repo); await tickWith(f.repo);
    expect(toldOf(f, item.qitemId)).toHaveLength(1);
    expect(notes(f, item.qitemId, `held-sender-notice: ${item.sourceSession} outcome=`)).toHaveLength(1);
    expect(capped.map(id => f.outbox.getById(id)!.deliveryState)).toEqual(capped.map(() => "failed"));
    expect(f.submissions.filter(s => s.includes("older notice"))).toEqual([]);
  });

  it("rechecks queue applicability before paste", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
    await f.repo.drainPendingWakeIntents();
    expect(f.guarded.lookup(id)).toMatchObject({ state: "failed", reason: "draft_wake_superseded" });
    expect(f.writes).toEqual([]);
  });

  it("a wake refused as no longer applicable takes no held message's place: the sender's earlier held message stays held", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    f.outbox.retain({ outboxId: "held-earlier", senderSession: "sender@test", destinationSession: "worker@test", body: "earlier held request" }, f.guard.target("worker@test"));
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
    await f.repo.drainPendingWakeIntents();
    expect(f.guarded.lookup(id)).toMatchObject({ state: "failed", reason: "draft_wake_superseded" });
    expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retained", body: "earlier held request" });
    expect(f.outbox.coalescedInto(id)).toEqual([]);
  });

  describe("a queue wake that is no longer applicable when the input is busy or the write is refused", () => {
    const senderOf = (i: number) => `other${i}@test`;
    /** A handoff's notice to the seat's holder, staged by a repository with no transport so that nothing sends it yet. The row is canceled,
     *  the notice is from orch@test, and an unrelated message from the same sender is held at the seat, older or newer than the notice. */
    const stagedNotice = async (f: ReturnType<typeof fixture>, order: "unrelated-older" | "unrelated-newer") => {
      const unrelated = () => f.outbox.retain({ outboxId: "held-unrelated", senderSession: "orch@test", destinationSession: "worker@test", body: "unrelated request" }, f.guard.target("worker@test"));
      const staging = new QueueRepository(f.db, new EventBus(f.db), { loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
      staging.attachOutbox(f.outbox);
      const item = await staging.create({ sourceSession: "orch@test", destinationSession: "worker@test", body: "carry the potato", nudge: false });
      staging.update({ qitemId: item.qitemId, actorSession: "other@test", state: "canceled", transitionNote: "set to canceled" });
      if (order === "unrelated-older") unrelated();
      staging.recordKeptHandoff({ source: staging.getById(item.qitemId)!, fromSession: "orch@test", toSession: "flatseat", successorId: "qitem-successor-1", hostId: "vps-b", receiver: "", boundary: 0 });
      if (order === "unrelated-newer") unrelated();
      const [notice] = f.db.prepare("SELECT outbox_id AS id FROM outbox_entries WHERE outbox_id LIKE 'wake-intent-claim-overridden-%'").all() as Array<{ id: string }>;
      expect(f.outbox.getById(notice!.id)).toMatchObject({ deliveryState: "pending" });
      const scrub = () => eraseQueue(f.db, { scope: { kind: "ids", entries: [{ qitemId: item.qitemId, action: "scrub" }] }, apply: true, nowIso: "2026-12-03T00:00:00.000Z" });
      return { noticeId: notice!.id, qitemId: item.qitemId, scrub };
    };

    it.each(["unrelated-older", "unrelated-newer"] as const)("a scrubbed handoff notice meeting a busy input does not coalesce with the sender's other held message (%s)", async order => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, order);
      f.bodies.a = "a draft in progress";
      let scrubbed = false;
      // The scrub lands after the send claimed the notice and before the guard's answer: as the guard reads the composer.
      const spy = vi.spyOn(f.tmux, "captureComposerSnapshot");
      const read = spy.getMockImplementation()!;
      spy.mockImplementation(async (...args) => {
        const claimed = (f.db.prepare("SELECT delivery_state AS s FROM outbox_entries WHERE outbox_id = ?").get(staged.noticeId) as { s: string }).s === "sending";
        if (claimed && !scrubbed) { scrubbed = true; await staged.scrub(); }
        return read(...args);
      });
      await f.repo.drainPendingWakeIntents();
      expect(scrubbed).toBe(true);
      expect(f.writes).toEqual([]);
      // The unrelated message is still held as it was, retired into nothing; the notice went back to be written again from its record.
      expect(f.outbox.getById("held-unrelated")).toMatchObject({ deliveryState: "retained", body: "unrelated request" });
      expect(f.outbox.coalescedInto("held-unrelated")).toEqual([]);
      expect(f.outbox.coalescedInto(staged.noticeId)).toEqual([]);
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "pending" });
      // The next pass, with the input clear, writes it from the record: the successor, and not the name the scrub removed.
      f.bodies.a = "";
      await f.repo.drainPendingWakeIntents();
      expect(f.submissions).toHaveLength(1);
      expect(f.submissions[0]).toContain("qitem-successor-1");
      expect(f.submissions[0]).not.toContain("flatseat");
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "delivered" });
      expect(f.outbox.getById(staged.noticeId)!.tags ?? []).not.toContain("queue:wake-superseded");
      expect(f.outbox.getById("held-unrelated")).toMatchObject({ deliveryState: "retained", body: "unrelated request" });
    });

    it.each(["unrelated-older", "unrelated-newer"] as const)("a current handoff notice held for a busy input still coalesces with the sender's other held message, as any held wake does (%s)", async order => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, order);
      f.bodies.a = "a draft in progress";
      await f.repo.drainPendingWakeIntents();
      const newest = order === "unrelated-older" ? staged.noticeId : "held-unrelated";
      const oldest = order === "unrelated-older" ? "held-unrelated" : staged.noticeId;
      expect(f.outbox.getById(newest)).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.getById(oldest)).toMatchObject({ deliveryState: "retired" });
      expect(f.outbox.coalescedInto(newest)).toEqual([oldest]);
    });

    it("a handoff notice with its text, whose row reopened while the busy input was read, is ended and leaves the sender's earlier message held: the seat stays at 100", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const target = f.guard.target("worker@test");
      const staged = await stagedNotice(f, "unrelated-older");
      for (let i = 1; i < 100; i++) f.outbox.retain({ outboxId: `held-${i}`, senderSession: senderOf(i), destinationSession: "worker@test", body: `held ${i}` }, target);
      expect(f.outbox.heldCount("a")).toBe(100);
      f.bodies.a = "a draft in progress";
      // The row is open again as the guard reads the composer, after the notice was claimed: the notice no longer applies when the hold is recorded.
      let reopened = false;
      const spy = vi.spyOn(f.tmux, "captureComposerSnapshot");
      const read = spy.getMockImplementation()!;
      spy.mockImplementation(async (...args) => {
        const claimed = (f.db.prepare("SELECT delivery_state AS s FROM outbox_entries WHERE outbox_id = ?").get(staged.noticeId) as { s: string }).s === "sending";
        if (claimed && !reopened) { reopened = true; f.db.prepare("UPDATE queue_items SET state='pending' WHERE qitem_id=?").run(staged.qitemId); }
        return read(...args);
      });
      await f.repo.drainPendingWakeIntents();
      expect(reopened).toBe(true);
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById(staged.noticeId)!.tags).toContain("queue:wake-superseded");
      expect(f.outbox.getById("held-unrelated")).toMatchObject({ deliveryState: "retained", body: "unrelated request" });
      expect(f.outbox.coalescedInto(staged.noticeId)).toEqual([]);
      expect(f.outbox.heldCount("a")).toBe(100);
    });

    it("a scrubbed handoff notice written again from its record is delivered under openrig-urgent, as OpenRig's own send, with only that tag restored", async () => {
      const f = fixture(undefined, { runtime: "claude-code" });
      await f.guard.set("a", { mode: "openrig-urgent" }, "human@test", "quiet");
      const staged = await stagedNotice(f, "unrelated-newer");
      expect(f.outbox.getById(staged.noticeId)!.tags).toEqual(["queue:wake-trigger:openrig"]);
      await staged.scrub();
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ body: "", tags: null });
      // The input is clear. At openrig-urgent an agent's wake is held on purpose; OpenRig's own notice is typed.
      await f.repo.drainPendingWakeIntents();
      expect(f.submissions).toHaveLength(1);
      expect(f.submissions[0]).toContain("qitem-successor-1");
      expect(f.submissions[0]).not.toContain("flatseat");
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "delivered" });
      expect(f.outbox.getById(staged.noticeId)!.tags).toEqual(["queue:wake-trigger:openrig"]);
    });

    it("a scrubbed handoff notice written again from its record is held and folded, not typed, at queue-only, keeping its trigger tag", async () => {
      const f = fixture(undefined, { runtime: "claude-code" });
      await f.guard.set("a", { mode: "queue-only" }, "human@test", "a person types here");
      const staged = await stagedNotice(f, "unrelated-newer");
      await staged.scrub();
      await f.repo.drainPendingWakeIntents();
      // OpenRig's own routine notice is not typed at this level; had the rebuild lost its tag, it would be read as an agent's wake.
      expect(f.submissions).toEqual([]);
      expect(f.writes).toEqual([]);
      // The rebuilt notice is current, so it is held and folded into the sender's other held message, with its text and tag.
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retired", retirementReason: "coalesced into held-unrelated", tags: ["queue:wake-trigger:openrig"] });
      expect(f.outbox.getById(staged.noticeId)!.body).toContain("qitem-successor-1");
      expect(f.outbox.getById("held-unrelated")).toMatchObject({ deliveryState: "retained" });
    });

    it("an obsolete wake admitted at a full quota by discounting its sender's earlier message is settled, not kept: the seat stays at 100", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const target = f.guard.target("worker@test");
      f.outbox.retain({ outboxId: "held-earlier", senderSession: "sender@test", destinationSession: "worker@test", body: "earlier held request" }, target);
      for (let i = 1; i < 100; i++) f.outbox.retain({ outboxId: `held-${i}`, senderSession: senderOf(i), destinationSession: "worker@test", body: `held ${i}` }, target);
      expect(f.outbox.heldCount("a")).toBe(100);
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      // The row is closed after the wake was admitted, before the write.
      f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.heldCount("a")).toBe(100);
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById(id)!.tags).toContain("queue:wake-superseded");
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retained", body: "earlier held request" });
    });

    const fillTo100 = (f: ReturnType<typeof fixture>) => {
      const target = f.guard.target("worker@test");
      f.outbox.retain({ outboxId: "held-earlier", senderSession: "sender@test", destinationSession: "worker@test", body: "earlier held request" }, target);
      for (let i = 1; i < 100; i++) f.outbox.retain({ outboxId: `held-${i}`, senderSession: senderOf(i), destinationSession: "worker@test", body: `held ${i}` }, target);
      expect(f.outbox.heldCount("a")).toBe(100);
    };
    const closeRow = (f: ReturnType<typeof fixture>, qitemId: string) => { f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(qitemId); }; };

    it("the recovery nudge's own entry, held although its row closed before input, is settled too: the seat stays at 100", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      closeRow(f, item.qitemId);
      await f.repo.recoverLostNudge(item.qitemId, "worker@test", "sender@test");
      expect(f.writes).toEqual([]);
      expect(f.outbox.heldCount("a")).toBe(100);
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retained", body: "earlier held request" });
      const [nudge] = f.db.prepare("SELECT outbox_id AS id FROM outbox_entries WHERE audit_pointer = ?").all(item.qitemId) as Array<{ id: string }>;
      expect(f.outbox.getById(nudge!.id)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById(nudge!.id)!.tags).toContain("queue:wake-superseded");
    });

    it("a direct recovery nudge the guard ended as superseded leaves no held-wake result on a row that is open again", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
      const real = f.outbox.getById.bind(f.outbox);
      let reopened = false;
      vi.spyOn(f.outbox, "getById").mockImplementation((outboxId: string) => {
        if (outboxId.startsWith("guard-") && !reopened && real(outboxId)?.deliveryState === "failed") { reopened = true; f.db.prepare("UPDATE queue_items SET state='pending' WHERE qitem_id=?").run(item.qitemId); }
        return real(outboxId);
      });
      await f.repo.recoverLostNudge(item.qitemId, "worker@test", "sender@test");
      expect(reopened).toBe(true);
      const row = f.db.prepare("SELECT last_nudge_result AS r FROM queue_items WHERE qitem_id=?").get(item.qitemId) as { r: string | null };
      expect(row.r ?? "").not.toBe("retained:draft_aware");
    });

    it("a wake whose row a transfer fenced stays held exactly as it did before, not ended as superseded, and the sender's earlier message is untouched", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.hooks.load = () => {
        vi.spyOn(f.repo, "transferFence").mockImplementation(qitemId => qitemId === item.qitemId
          ? { fenced: true as const, destinationHostId: "host-b", archiveDigest: "a".repeat(64), reconciledAt: null } : undefined);
      };
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.getById(id)!.tags ?? []).not.toContain("queue:wake-superseded");
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retained", body: "earlier held request" });
    });

    it("two wakes sent together, one whose row closed: the closed one is settled, the other is held and folds in the sender's earlier message, and the seat stays at 100", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const ids: string[] = []; const rows: string[] = [];
      for (let i = 0; i < 2; i++) {
        const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work " + i, nudge: false });
        f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
        const id = "wake-intent-" + item.qitemId; ids.push(id); rows.push(item.qitemId);
        f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:return:common"]), id);
      }
      closeRow(f, rows[0]!);
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(ids[0]!)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById(ids[0]!)!.tags).toContain("queue:wake-superseded");
      expect(f.outbox.getById(ids[1]!)).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retired" });
      expect(f.outbox.coalescedInto(ids[1]!)).toEqual(["held-earlier"]);
      expect(f.outbox.heldCount("a")).toBe(100);
    });

    it.each(["fenced-older", "fenced-newer"])("three wakes sent together, one closed, one fenced, one current (%s): the closed one ends, the fenced one stays held apart, the current one folds only the earlier message", async (order) => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const ids: string[] = []; const rows: string[] = [];
      for (let i = 0; i < 3; i++) {
        const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work " + i, nudge: false });
        f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
        ids.push("wake-intent-" + item.qitemId); rows.push(item.qitemId);
        f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:return:common"]), "wake-intent-" + item.qitemId);
      }
      // [closed, fenced, current] or [closed, current, fenced], by dispatch order
      const fencedRow = order === "fenced-older" ? rows[1]! : rows[2]!;
      const currentId = order === "fenced-older" ? ids[2]! : ids[1]!; const fencedId = order === "fenced-older" ? ids[1]! : ids[2]!;
      f.hooks.load = () => {
        f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(rows[0]!);
        vi.spyOn(f.repo, "transferFence").mockImplementation(qitemId => qitemId === fencedRow
          ? { fenced: true as const, destinationHostId: "host-b", archiveDigest: "a".repeat(64), reconciledAt: null } : undefined);
      };
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(ids[0]!)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById(fencedId)).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.getById(currentId)).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retired" });
      expect(f.outbox.coalescedInto(currentId)).toEqual(["held-earlier"]);
      expect(f.outbox.coalescedInto(fencedId)).toEqual([]);
    });

    it("a wake the guard ended as superseded leaves no held-wake result on its row, even when the row is open again by the time the queue records the send", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
      const real = f.outbox.getById.bind(f.outbox);
      let reopened = false;
      vi.spyOn(f.outbox, "getById").mockImplementation((outboxId: string) => {
        // the first read after the send is the queue's own: the row is open again by then
        if (outboxId === id && !reopened && real(id)?.deliveryState === "failed") { reopened = true; f.db.prepare("UPDATE queue_items SET state='pending' WHERE qitem_id=?").run(item.qitemId); }
        return real(outboxId);
      });
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      const row = f.db.prepare("SELECT last_nudge_result AS r FROM queue_items WHERE qitem_id=?").get(item.qitemId) as { r: string | null };
      expect(row.r ?? "").not.toBe("retained:draft_aware");
    });

    it("a wake that already carries the superseded mark and ends again is marked once", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:wake-superseded"]), id);
      f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(id)!.tags!.filter((t: string) => t === "queue:wake-superseded")).toHaveLength(1);
    });

    it("a blocker wake whose row was erased while it waited is settled too, and the settlement is not undone: the seat stays at 100", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:auto-unpark:blocker", "queue:auto-unpark:blocker-ref:blocker-1"]), id);
      f.hooks.load = () => { f.db.pragma("foreign_keys = OFF"); f.db.prepare("DELETE FROM queue_items WHERE qitem_id=?").run(item.qitemId); };
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.heldCount("a")).toBe(100);
    });

    it.each(["other-older", "other-newer"] as const)("a scrubbed handoff notice held blank is not folded by another send from its sender, nor does it fold one (%s)", order => {
      const f = fixture(undefined, { runtime: "claude-code" });
      const target = f.guard.target("worker@test");
      const notice = () => f.outbox.retain({ outboxId: "wake-intent-claim-overridden-77", senderSession: "orch@test", destinationSession: "worker@test", body: "" }, target);
      const other = () => f.outbox.retain({ outboxId: "held-other", senderSession: "orch@test", destinationSession: "worker@test", body: "another request" }, target);
      if (order === "other-older") { other(); notice(); } else { notice(); other(); }
      expect(f.outbox.getById("wake-intent-claim-overridden-77")).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.getById("held-other")).toMatchObject({ deliveryState: "retained", body: "another request" });
      expect(f.outbox.coalescedInto("held-other")).toEqual([]);
      expect(f.outbox.coalescedInto("wake-intent-claim-overridden-77")).toEqual([]);
    });

    it("a handoff notice held for a busy input and scrubbed after that send finished is written again in place, and does not use up the seat", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, "unrelated-older");
      f.bodies.a = "a draft in progress";
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retained" });
      await staged.scrub();
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ body: "" });
      await f.repo.drainPendingWakeIntents();
      const mended = f.outbox.getById(staged.noticeId)!;
      expect(mended.deliveryState).toBe("retained");
      expect(mended.body).toContain("qitem-successor-1");
      expect(mended.body).not.toContain("flatseat");
    });

    it("a scrubbed handoff notice held for a row a transfer fenced is left blank and held, not written again, so no later send can fold it", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, "unrelated-older");
      f.bodies.a = "a draft in progress";
      await f.repo.drainPendingWakeIntents();
      await staged.scrub();
      vi.spyOn(f.repo, "transferFence").mockImplementation(qitemId => qitemId === staged.qitemId
        ? { fenced: true as const, destinationHostId: "host-b", archiveDigest: "a".repeat(64), reconciledAt: null } : undefined);
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
      f.outbox.retain({ outboxId: "held-later", senderSession: "orch@test", destinationSession: "worker@test", body: "a later request" }, f.guard.target("worker@test"));
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
    });

    it("a blank handoff notice held for the seat that no record can write again is retired, so it leaves the seat's quota", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      f.outbox.retain({ outboxId: "wake-intent-claim-overridden-9001", senderSession: "orch@test", destinationSession: "worker@test", body: "", auditPointer: "qitem-gone" }, f.guard.target("worker@test"));
      expect(f.outbox.heldCount("a")).toBe(1);
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById("wake-intent-claim-overridden-9001")).toMatchObject({ deliveryState: "retired" });
      expect(f.outbox.heldCount("a")).toBe(0);
    });

    // A held notice whose delivery record is present but can't be read (#4691): the source is still canceled, failed or denied, and the
    // daemon's own record for this notice is in its history, but its note no longer parses or lacks a required field.
    const heldBlankWithRecord = async (f: ReturnType<typeof fixture>) => {
      const staged = await stagedNotice(f, "unrelated-older");
      f.bodies.a = "a draft in progress";
      await f.repo.drainPendingWakeIntents();
      await staged.scrub();
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
      const id = Number(staged.noticeId.slice("wake-intent-claim-overridden-".length));
      const note = (f.db.prepare("SELECT transition_note AS n FROM queue_transitions WHERE transition_id = ?").get(id) as { n: string }).n;
      const write = (text: string, actor?: string) => f.db.prepare("UPDATE queue_transitions SET transition_note = ?, actor_session = COALESCE(?, actor_session) WHERE transition_id = ?").run(text, actor ?? null, id);
      return { ...staged, note, write };
    };

    it.each([
      ["JSON that doesn't parse", (note: string) => note.slice(0, note.length - 2)],
      ["a required field missing", (note: string) => note.replace(/,"receiver":"[^"]*"/, "")],
      ["a field of the wrong type", (note: string) => note.replace('"late":false', '"late":"no"')],
    ] as const)("a blank held notice whose delivery record is present but unreadable (%s) stays held and blank, is reported, and is written again once the record is repaired", async (_name, damage) => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const held = await heldBlankWithRecord(f);
      const damaged = damage(held.note);
      expect(damaged).not.toBe(held.note);
      held.write(damaged);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      cleanup.push(async () => { warn.mockRestore(); });
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(held.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(held.noticeId));
      // Nothing was typed, and a later pass with the record still damaged leaves it as it is.
      expect(f.writes).toEqual([]);
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(held.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
      held.write(held.note);
      await f.repo.drainPendingWakeIntents();
      const mended = f.outbox.getById(held.noticeId)!;
      expect(mended.deliveryState).toBe("retained");
      expect(mended.body).toContain("qitem-successor-1");
    });

    it("a blank notice a scrub blanked before any send, whose record can't be read, stays pending and unmarked, and is sent from the record once it is repaired", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, "unrelated-older");
      await staged.scrub();
      const id = Number(staged.noticeId.slice("wake-intent-claim-overridden-".length));
      const note = (f.db.prepare("SELECT transition_note AS n FROM queue_transitions WHERE transition_id = ?").get(id) as { n: string }).n;
      const write = (text: string) => f.db.prepare("UPDATE queue_transitions SET transition_note = ? WHERE transition_id = ?").run(text, id);
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "pending", body: "" });
      write(note.slice(0, note.length - 2));
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      cleanup.push(async () => { warn.mockRestore(); });
      f.bodies.a = "";
      const tally = await f.repo.drainPendingWakeIntents();
      expect(f.submissions).toEqual([]);
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "pending", body: "" });
      expect(f.outbox.getById(staged.noticeId)!.tags ?? []).not.toContain("queue:wake-superseded");
      expect(tally.failed).toBe(0);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("left as it is"));
      write(note);
      await f.repo.drainPendingWakeIntents();
      expect(f.submissions).toHaveLength(1);
      expect(f.submissions[0]).toContain("qitem-successor-1");
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "delivered" });
    });

    it.each([
      ["the source was reopened", (f: ReturnType<typeof fixture>, qitemId: string) => { f.db.prepare("UPDATE queue_items SET state = 'pending' WHERE qitem_id = ?").run(qitemId); }],
      ["the source moved to another seat", (f: ReturnType<typeof fixture>, qitemId: string) => { f.db.prepare("UPDATE queue_items SET destination_session = 'other@test' WHERE qitem_id = ?").run(qitemId); }],
      ["the source was redirected after the record", (f: ReturnType<typeof fixture>, qitemId: string) => {
        f.db.prepare("INSERT INTO queue_transitions (qitem_id, ts, state, transition_note, actor_session) VALUES (?, '2026-12-09T00:00:00.000Z', 'canceled', 'rerouted', 'system:queue-fallback')").run(qitemId);
      }],
    ] as const)("a blank held notice whose record can't be read is still retired when its delivery is obsolete (%s)", async (_name, obsolete) => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const held = await heldBlankWithRecord(f);
      held.write(held.note.slice(0, held.note.length - 2));
      obsolete(f, held.qitemId);
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(held.noticeId)).toMatchObject({ deliveryState: "retired" });
    });

    it.each([
      ["written by another actor", (note: string) => [note.slice(0, note.length - 2), "someone@test"] as const],
      ["a note of the daemon's own that is not a delivery record at all", () => ["a note the daemon wrote for something else", undefined] as const],
    ] as const)("a blank held notice whose note is not an unreadable delivery record (%s) is not held for one, and is retired", async (_name, lookalike) => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const held = await heldBlankWithRecord(f);
      held.write(...lookalike(held.note));
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(held.noticeId)).toMatchObject({ deliveryState: "retired" });
    });

    it("a drain that runs while the send of a scrubbed notice is still settling leaves the blank notice to that send, which sends it back", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, "unrelated-older");
      f.bodies.a = "a draft in progress";
      let scrubbed = false;
      const spy = vi.spyOn(f.tmux, "captureComposerSnapshot");
      const read = spy.getMockImplementation()!;
      spy.mockImplementation(async (...args) => {
        const claimed = (f.db.prepare("SELECT delivery_state AS s FROM outbox_entries WHERE outbox_id = ?").get(staged.noticeId) as { s: string }).s === "sending";
        if (claimed && !scrubbed) { scrubbed = true; await staged.scrub(); }
        return read(...args);
      });
      // The guard has held the notice (blank, retained) and the send has not yet recorded its outcome: a second drain begins here.
      let overlapped = false; let nested: Promise<unknown> | undefined;
      const check = (f.repo as unknown as { keptNoticeScrubbedSinceClaim: (id: string) => boolean }).keptNoticeScrubbedSinceClaim;
      vi.spyOn(f.repo as unknown as { keptNoticeScrubbedSinceClaim: (id: string) => boolean }, "keptNoticeScrubbedSinceClaim").mockImplementation(function (this: unknown, id: string) {
        const entry = f.outbox.getById(staged.noticeId);
        if (!overlapped && scrubbed && entry?.deliveryState === "retained" && entry.body === "") { overlapped = true; nested = f.repo.drainPendingWakeIntents(); }
        return check.call(this, id);
      });
      await f.repo.drainPendingWakeIntents();
      await nested;
      expect(scrubbed).toBe(true);
      expect(overlapped).toBe(true);
      // The first send saw the blank it had left and sent the notice back; the overlapping drain did not write it first.
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "pending", body: "" });
      expect(f.writes).toEqual([]);
      f.bodies.a = "";
      await f.repo.drainPendingWakeIntents();
      expect(f.submissions).toHaveLength(1);
      expect(f.submissions[0]).toContain("qitem-successor-1");
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "delivered" });
    });

    it("a drain scoped to one rig's untouched notices leaves a blank held notice as it is, and an unscoped drain writes it again", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const staged = await stagedNotice(f, "unrelated-older");
      f.bodies.a = "a draft in progress";
      await f.repo.drainPendingWakeIntents();
      await staged.scrub();
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
      await f.repo.drainPendingWakeIntents({ eligible: entry => entry.deliveryState === "pending" });
      expect(f.outbox.getById(staged.noticeId)).toMatchObject({ deliveryState: "retained", body: "" });
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(staged.noticeId)!.body).toContain("qitem-successor-1");
    });

    it("a blocker wake the guard ended as superseded leaves no held delivery in the row's transition history", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:auto-unpark:blocker", "queue:auto-unpark:blocker-ref:blocker-1"]), id);
      f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
      const before = (f.db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id=?").get(item.qitemId) as { n: number }).n;
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      expect((f.db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id=? AND transition_note LIKE '%retained:draft_aware%'").get(item.qitemId) as { n: number }).n).toBe(0);
      expect((f.db.prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id=?").get(item.qitemId) as { n: number }).n).toBe(before);
    });

    it("an erasure that removed one wake's row and copy mid-send does not strand the other wake of its group in sending", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const ids: string[] = []; const rows: string[] = [];
      for (let i = 0; i < 2; i++) {
        const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work " + i, nudge: false });
        f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
        const id = "wake-intent-" + item.qitemId; ids.push(id); rows.push(item.qitemId);
        f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:return:common"]), id);
      }
      f.hooks.load = () => {
        f.db.pragma("foreign_keys = OFF");
        f.db.prepare("DELETE FROM queue_items WHERE qitem_id=?").run(rows[0]!);
        f.db.prepare("DELETE FROM outbox_entries WHERE outbox_id=?").run(ids[0]!);
      };
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(ids[0]!)).toBeNull();
      // Refused with its group before input: it goes back to be tried again, not left claimed.
      expect(f.outbox.getById(ids[1]!)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.heldCount("a")).toBe(100);
    });

    it("a nudge for a closed row meeting a hold-mode seat is not kept, and the sender's other held message is left alone", async () => {
      const f = fixture(undefined, { runtime: "claude-code" });
      await f.guard.set("a", { mode: "hold" }, "human@test", "quiet");
      f.outbox.retain({ outboxId: "held-earlier", senderSession: "sender@test", destinationSession: "worker@test", body: "earlier held request" }, f.guard.target("worker@test"));
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId);
      await f.repo.maybeNudge(item.qitemId, "worker@test", true, "sender@test");
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retained", body: "earlier held request" });
      expect(f.outbox.heldCount("a")).toBe(1);
    });

    it("a nudge for a row that still waits meeting a hold-mode seat is held, as before", async () => {
      const f = fixture(undefined, { runtime: "claude-code" });
      await f.guard.set("a", { mode: "hold" }, "human@test", "quiet");
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      await f.repo.maybeNudge(item.qitemId, "worker@test", true, "sender@test");
      expect(f.writes).toEqual([]);
      expect(f.outbox.heldCount("a")).toBe(1);
    });

    it("two separate sends from one sender, each for a closed row, at a full quota: each is ended alone and the seat stays at 100", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      fillTo100(f);
      const rows: string[] = []; const ids: string[] = [];
      for (let i = 0; i < 2; i++) {
        const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work " + i, nudge: false });
        f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
        rows.push(item.qitemId); ids.push("wake-intent-" + item.qitemId);
      }
      f.hooks.load = () => { for (const r of rows) f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(r); };
      await f.repo.drainPendingWakeIntents();
      for (const id of ids) expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById("held-earlier")).toMatchObject({ deliveryState: "retained", body: "earlier held request" });
      expect(f.outbox.heldCount("a")).toBe(100);
    });

    it("a failed wake whose row a transfer fenced right after it was claimed goes back failed, still proving that nothing was written", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.db.prepare("UPDATE outbox_entries SET delivery_state='failed', tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:wake-pre-input-failure"]), id);
      const claim = f.outbox.claimForDelivery.bind(f.outbox);
      vi.spyOn(f.outbox, "claimForDelivery").mockImplementation((outboxId: string) => {
        const claimed = claim(outboxId);
        vi.spyOn(f.repo, "transferFence").mockImplementation(qitemId => qitemId === item.qitemId
          ? { fenced: true as const, destinationHostId: "host-b", archiveDigest: "a".repeat(64), reconciledAt: null } : undefined);
        return claimed;
      });
      await f.repo.drainPendingWakeIntents();
      expect(f.writes).toEqual([]);
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      expect(f.outbox.getById(id)!.tags).toContain("queue:wake-pre-input-failure");
    });

    it("the drain reports a wake it settled as superseded as failed, not retained", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      closeRow(f, item.qitemId);
      const tally = await f.repo.drainPendingWakeIntents();
      expect(tally).toMatchObject({ failed: 1, retained: 0 });
    });

    it("an obsolete wake refused at the write below the quota is also settled, and a wake that is still applicable stays held", async () => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const target = f.guard.target("worker@test");
      for (let i = 1; i < 99; i++) f.outbox.retain({ outboxId: `held-${i}`, senderSession: senderOf(i), destinationSession: "worker@test", body: `held ${i}` }, target);
      expect(f.outbox.heldCount("a")).toBe(98);
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
      const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      f.hooks.load = () => { f.db.prepare("UPDATE queue_items SET state='done' WHERE qitem_id=?").run(item.qitemId); };
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.heldCount("a")).toBe(98);
      expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "failed" });
      // A wake whose row still waits, held for the draft, keeps its slot.
      const live = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "more work", nudge: false });
      f.repo.stageWakeIntent(live.qitemId, "sender@test", "worker@test", null, true);
      f.hooks.load = undefined; f.bodies.a = "a draft in progress";
      await f.repo.drainPendingWakeIntents();
      expect(f.outbox.getById("wake-intent-" + live.qitemId)).toMatchObject({ deliveryState: "retained" });
      expect(f.outbox.heldCount("a")).toBe(99);
    });
  });

  it("a wake whose row a transfer fenced while it waited is not settled as superseded: the transfer settles it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    const id = "wake-intent-" + item.qitemId; f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    f.hooks.load = () => {
      vi.spyOn(f.repo, "transferFence").mockImplementation(qitemId => qitemId === item.qitemId
        ? { fenced: true as const, destinationHostId: "host-b", archiveDigest: "a".repeat(64), reconciledAt: null } : undefined);
    };
    await f.repo.drainPendingWakeIntents();
    expect(f.writes).toEqual([]);
    expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "retained" });
  });

  it.each([false, true])("coalesced wakes preserve every original ID and body (held: %s)", async held => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); if (held) f.bodies.a = "draft"; const ids: string[] = [];
    for (let i = 0; i < 2; i++) {
      const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "work " + i, nudge: false });
      f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
      const id = "wake-intent-" + item.qitemId; ids.push(id);
      f.db.prepare("UPDATE outbox_entries SET tags=? WHERE outbox_id=?").run(JSON.stringify(["queue:return:common"]), id);
    }
    const original = ids.map(id => f.outbox.getById(id)!.body);
    await f.repo.drainPendingWakeIntents();
    expect(f.guarded.lookup(ids[1]!)).toEqual(f.guarded.lookup(ids[0]!));
    f.bodies.a = ""; await f.repo.drainPendingWakeIntents();
    expect(f.submissions).toHaveLength(held ? 0 : 1);
    ids.forEach((id, i) => expect(f.outbox.getById(id)).toMatchObject({ body: original[i], deliveryState: held ? "retained" : "delivered" }));
    expect(f.db.prepare("SELECT count(*) n FROM outbox_entries").get()).toEqual({ n: 2 });
  });
});


describe("deliberate override preserves existing input", () => {
  const override = { dangerouslyInteract: true, reason: "fixture interaction", verify: false };
  it("records an explicit OMP arrow once when the bound pane has no recognized selector", async () => {
    const f = fixture(undefined, { runtime: "omp-tui", idleHook: false });
    f.bodies.a = null;
    const result = await f.send("omp-arrow", "\x1b[B", override);
    expect(result).toMatchObject({ ok: true, sent: true, verified: false, warning: expect.stringContaining("No Enter") });
    expect(f.writes).toHaveLength(1);
    expect(f.writes[0]).toMatch(/^keys:a:.*send-keys.*%1.*Down/);
    expect(f.submissions).toEqual([]);
    expect(f.db.prepare("SELECT payload FROM events WHERE type='transport.prompt_override'").all()).toHaveLength(1);
  });

  it("keeps explicit terminal interaction draft protection with a native input preference", async () => {
    const f = fixture();
    f.db.prepare("UPDATE nodes SET input_route='native' WHERE id='a'").run();
    f.bodies.a = "person draft";
    expect(await f.send("override-native", "incoming", override)).toMatchObject({ ok: false, sent: false,
      reason: "override_input_present", existingInput: { classification: "typed_or_pasted" } });
    expect(f.writes).toEqual([]);
  });

  it.each(["off", "draft-aware", "hold", "openrig-urgent", "urgent-only", "sends-only", "queue-only"])("stops and shows typed input under %s without retaining it", async mode => {
    const f = fixture();
    await f.guard.set("a", { mode }, "human@test", "fixture policy");
    const draft = "私の下書き😀\n  second line U3-private";
    // Arrives during buffer preparation, so a check before calling the adapter would be too early.
    f.hooks.load = () => { f.bodies.a = draft; };
    const res = await f.post("/api/transport/send", { session: "worker@test", text: "incoming override", ...override });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ ok: false, sent: false, reason: "override_input_present", existingInput: {
      classification: "typed_or_pasted", rows: draft.split("\n"), suggestionRows: [], fullContentsVisible: true,
      target: { nodeId: "a", occupant: "g1", pane: "%1" }, cursor: expect.objectContaining({ y: 3 }),
    } });
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe(draft);
    expect(f.db.prepare("SELECT count(*) n FROM outbox_entries").get()).toEqual({ n: 0 });
    expect(f.db.serialize().includes(Buffer.from("U3-private"))).toBe(false);
    expect(f.observations).toEqual([]);
  });

  it("stops on a collapsed paste and shows only its label", async () => {
    const f = fixture(); f.bodies.a = "[Pasted text #4 +18 lines]";
    const result = await f.send("override", "incoming", override);
    expect(result).toMatchObject({ ok: false, sent: false, existingInput: { classification: "typed_or_pasted", fullContentsVisible: false } });
    expect(f.writes).toEqual([]);
  });

  it("delivers on unreadable input and reports it as unreadable, never empty", async () => {
    const f = fixture(); f.bodies.a = null;
    const result = await f.send("override", "incoming", override);
    expect(result).toMatchObject({ ok: true, sent: true, existingInput: { classification: "unreadable", fullContentsVisible: false, cleared: false } });
    expect(result.warning).toContain("Input could not be read and was not cleared; this send may join or submit existing text.");
    expect(f.writes).toEqual(["paste:a:incoming"]);
    expect(f.submissions).toEqual([]); // Unreadable input cannot prove the answer staged for Enter.
  });

  it.each(["", "typed"])("separates the suggestion from %j and never stores either", async typed => {
    const f = fixture(); const suggestion = " U3 suggestion private";
    vi.mocked(f.tmux.captureComposerSnapshot).mockResolvedValue({ ...frame(`${typed}\x1b[2m${suggestion}\x1b[22m`),
      cursor: { x: 2 + typed.length, y: 2, width: 240, height: 60 } });
    const result = await f.send("override", "incoming", override);
    expect(result).toMatchObject({ sent: typed === "" ? true : false, existingInput: {
      classification: typed ? "typed_or_pasted" : "suggestion_only", rows: [typed], suggestionRows: [suggestion],
    } });
    expect(f.writes).toEqual(typed ? [] : ["paste:a:incoming"]); // Static suggestion frame never proves this answer staged for Enter.
    expect(f.db.serialize().includes(Buffer.from(suggestion))).toBe(false);
  });

  it("the explicit unchecked option can drive unreadable input without clearing or retaining", async () => {
    const f = fixture(); await f.guard.set("a", { mode: "hold" }, "human@test", "fixture quiet");
    vi.mocked(f.tmux.captureComposerSnapshot).mockResolvedValue(null);
    const result = await f.send("unchecked", "incoming", { ...override, typeWithoutChecking: true } as SendOpts);
    expect(result).toMatchObject({ ok: true, sent: true, existingInput: { classification: "not_checked", cleared: false } });
    expect(f.tmux.captureComposerSnapshot).not.toHaveBeenCalled();
    expect(f.writes).toEqual(["paste:a:incoming"]);
    expect(f.submissions).toEqual([]); // Unreadable input cannot prove the answer staged for Enter.
  });

  it.each(["R1-existing-draft", ""])("broadcast wait plus override checks current input before typing: %j", async draft => {
    const f = fixture(); await f.guard.set("a", { mode: "hold" }, "human@test", "fixture quiet");
    f.bodies.a = draft;
    const response = await f.post("/api/transport/broadcast", { sessions: ["worker@test"], text: "outgoing", ...override, verify: true, waitForIdleMs: 100 });
    expect(response.status).toBe(200);
    const { results } = await response.json();
    expect(results[0]).toMatchObject(draft
      ? { ok: false, sent: false, reason: "override_input_present", existingInput: { rows: [draft], classification: "typed_or_pasted" } }
      : { ok: true, sent: true, existingInput: { classification: "empty" } });
    expect(f.writes).toEqual(draft ? [] : ["paste:a:outgoing"]);
    expect(f.submissions).toEqual([]); // Terminal fixture cannot prove a native answer staged for Enter.
    expect(f.observations).toEqual([]);
    expect(f.db.serialize().includes(Buffer.from("R1-existing-draft"))).toBe(false);
  });

  it("a broadcast override with no reason is recorded at the input check as having no reason", async () => {
    const f = fixture();
    const response = await f.post("/api/transport/broadcast", { sessions: ["worker@test"], text: "outgoing", dangerouslyInteract: true, verify: false });
    expect(response.status).toBe(200);
    const { results } = await response.json();
    expect(results[0]).toMatchObject({ ok: true, sent: true, existingInput: { classification: "empty" } });
    expect(results[0].warning).toContain("No reason was given for --dangerously-interact.");
    const audit = (f.db.prepare("SELECT payload FROM events WHERE type='transport.prompt_override'").all() as Array<{ payload: string }>)
      .map(row => JSON.parse(row.payload) as Record<string, unknown>);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorSession: "human@test", overrideReason: null, noReasonGiven: true, input: { choice: "inspect", outcome: "proceed" } });
  });

  it("a broadcast override with no reason keeps its no-reason note when the record can't be written at the input check", async () => {
    const f = fixture();
    const emit = EventBus.prototype.emit;
    const failing = vi.spyOn(EventBus.prototype, "emit").mockImplementation(function (this: EventBus, event) {
      if (event.type === "transport.prompt_override") throw new Error("fixture audit failure");
      return emit.call(this, event);
    });
    try {
      const response = await f.post("/api/transport/broadcast", { sessions: ["worker@test"], text: "outgoing", dangerouslyInteract: true, verify: false });
      expect(response.status).toBe(200);
      const { results } = await response.json();
      expect(results[0]).toMatchObject({ ok: true, sent: true, existingInput: { classification: "empty" } });
      expect(results[0].warning).toContain("No reason was given for --dangerously-interact.");
      expect(results[0].warning).toContain("prompt-override: audit unavailable (audit_persist_failed).");
      expect(f.writes).toEqual(["paste:a:outgoing"]);
    } finally {
      failing.mockRestore();
    }
  });

  it("unchecked API requests require explicit interaction and a reason", async () => {
    const f = fixture();
    for (const [route, dangerouslyInteract] of [["send", false], ["broadcast", true]] as const) {
      const response = await f.post(`/api/transport/${route}`, { dangerouslyInteract, session: "worker@test", sessions: ["worker@test"], text: "ordinary", typeWithoutChecking: true });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ reason: "invalid_dangerously_interact" });
    }
    expect(f.writes).toEqual([]);
  });

  it("a recognised native prompt keeps its existing audited interaction", async () => {
    const f = fixture(undefined, { idleHook: false, runtime: "codex" });
    await f.guard.set("a", { mode: "hold" }, "human@test", "fixture quiet");
    vi.mocked(f.tmux.capturePaneContent).mockResolvedValue("Codex update available.\n\n› 1. Update now\n  2. Skip this version\n  3. Remind me later\n\n  gpt-5.5 high · Context [████ ] · ~/example");
    expect(await f.send("native-prompt", "y", override)).toMatchObject({ ok: true, sent: true });
    expect(f.writes).toEqual(["paste:a:y"]);
    const audit = f.db.prepare("SELECT payload FROM events WHERE type='transport.prompt_override'").get() as { payload: string };
    expect(JSON.parse(audit.payload)).not.toHaveProperty("input");
    expect(f.observations).toEqual([]);
  });
});

// #2430 in draft-aware, the mode the issue describes: a seat holds one message per sender, and a draft-aware attempt
// takes its sender's place only once it settles as held.
describe("draft-aware at a full held quota (#2430)", () => {
  const fill = (f: ReturnType<typeof fixture>, sender: string) => {
    const target = f.guard.target("worker@test");
    f.outbox.retain({ outboxId: "older", senderSession: sender, destinationSession: "worker@test", body: "older message" }, target);
    for (let i = 1; i < 100; i++) f.outbox.retain({ outboxId: `filler-${i}`, senderSession: `filler-${i}@test`, destinationSession: "worker@test", body: "held" }, target);
    expect(f.outbox.retentionUsage("a").count).toBe(100);
  };

  it("a queue notification is staged when its sender holds a message there, and takes its place when it's held", async () => {
    // An agent seat: a queue wake is never typed into a terminal seat.
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "unfinished note";
    fill(f, "sender@test");
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "next work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    await f.repo.drainPendingWakeIntents();

    const id = `wake-intent-${item.qitemId}`;
    expect(f.outbox.getById(id)!.deliveryState).toBe("retained");
    expect(f.outbox.coalescedInto(id)).toEqual(["older"]);
    expect(f.outbox.getById("older")).toMatchObject({ deliveryState: "retired", body: "older message" });
    expect(f.outbox.retentionUsage("a").count).toBe(100);
    expect(f.submissions).toEqual([]);
  });

  it("a queue notification from a sender that holds nothing there is still refused at a full quota", async () => {
    const f = fixture(); await f.enable(); f.bodies.a = "unfinished note";
    fill(f, "sender@test");
    const item = await f.repo.create({ sourceSession: "newcomer@test", destinationSession: "worker@test", body: "other work", nudge: false });
    expect(() => f.repo.stageWakeIntent(item.qitemId, "newcomer@test", "worker@test", null, true)).toThrow(/quota/i);
    expect(f.outbox.getById("older")!.deliveryState).toBe("retained");
  });

  it("a send that's held takes its sender's place; one that's delivered never absorbs held messages", async () => {
    const f = fixture(); await f.enable();
    fill(f, "human@test");

    expect(await f.send("delivered")).toMatchObject({ ok: true, sent: true });
    expect(f.outbox.getById("older")!.deliveryState).toBe("retained");
    expect(f.outbox.coalescedInto("delivered")).toEqual([]);

    f.bodies.a = "unfinished note";
    const held = await f.send("held");
    expect(held).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(f.outbox.coalescedInto(held.outboxIds![0]!)).toEqual(["older"]);
    expect(f.outbox.retentionUsage("a").count).toBe(100);
  });
});


// #4272: a person attached to a seat who scrolled back left its pane in tmux copy mode. The guard leaves an idle copy
// mode, as deliver() does, and reads the input; while a writable client is active it keeps the person's place.
describe("#4272: a pane left in tmux copy mode", () => {
  const inCopyMode = (f: ReturnType<typeof fixture>) => {
    const mode = { inMode: true, left: 0 };
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId]; return body == null ? null : { ...frame(body), inMode: mode.inMode };
    });
    vi.spyOn(f.tmux, "cancelPaneMode").mockImplementation(async () => { mode.left++; mode.inMode = false; return { ok: true }; });
    return mode;
  };
  const pasted = (f: ReturnType<typeof fixture>) => f.writes.filter(w => w.startsWith("paste:"));

  it("leaves an idle copy mode, reads the empty input and delivers", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const mode = inCopyMode(f);
    vi.spyOn(f.tmux, "lastClientActivity").mockImplementation(async () => Date.now() - 120_000);
    expect(await f.send("idle-copy", "Wake timer fired.", { openrigNotice: true, verify: false })).toMatchObject({ ok: true });
    expect(mode).toEqual({ inMode: false, left: 1 });
    expect(f.submissions).toEqual(["Wake timer fired."]);
  });

  it("keeps a person's copy mode while a writable client is active: held, the mode and the input untouched", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const mode = inCopyMode(f);
    vi.spyOn(f.tmux, "lastClientActivity").mockImplementation(async () => Date.now() - 1000);
    expect(await f.send("busy-copy", "Wake timer fired.", { openrigNotice: true, verify: false }))
      .toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(mode).toEqual({ inMode: true, left: 0 });
    expect(pasted(f)).toEqual([]);
    expect(f.submissions).toEqual([]);
  });

  // A person scrolling into copy mode between OpenRig's paste and its Enter: leaving the mode completes that delivery,
  // so it's left whatever the activity reads, and the paste is submitted once rather than stranded as a "draft".
  it.each([
    ["recent", async () => Date.now() - 1000],
    ["unreadable", async (): Promise<number | null> => { throw new Error("PRIVATE_DETAIL command timed out"); }],
  ] as const)("submits OpenRig's own paste when copy mode starts between its paste and Enter (activity %s)", async (_label, activity) => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const mode = inCopyMode(f);
    mode.inMode = false;
    vi.spyOn(f.tmux, "lastClientActivity").mockImplementation(async () => Date.now() - 120_000);
    f.hooks.paste = async () => { mode.inMode = true; vi.mocked(f.tmux.lastClientActivity).mockImplementation(activity); };
    expect(await f.send("copy-after-paste", "Wake timer fired.", { openrigNotice: true, verify: false })).toMatchObject({ ok: true });
    expect(mode).toEqual({ inMode: false, left: 1 });
    expect(f.submissions).toEqual(["Wake timer fired."]);
  });

  it("keeps copy mode when the clients' activity can't be read: held as unreadable, as at the paste", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const mode = inCopyMode(f);
    vi.spyOn(f.tmux, "lastClientActivity").mockRejectedValue(new Error("PRIVATE_DETAIL command timed out"));
    expect(await f.send("unreadable-copy", "Wake timer fired.", { openrigNotice: true, verify: false })).toMatchObject({
      sent: false, reason: "draft_input_unknown", inputReadFailure: { reason: "client_activity_unavailable" } });
    expect(mode).toEqual({ inMode: true, left: 0 });
    expect(pasted(f)).toEqual([]);
  });
});

describe("#3076: a draft typed between the guard's read and the paste", () => {
  const draft = "Please send it to the team. Also";
  const notice = "[OpenRig watchdog scheduler · policy: periodic-reminder · job: j]\nWake timer fired.";
  const pasted = (f: ReturnType<typeof fixture>) => f.writes.filter(w => w.startsWith("paste:"));
  const setActivity = (f: ReturnType<typeof fixture>, at: () => number | null) => {
    vi.spyOn(f.tmux, "lastClientActivity").mockImplementation(async () => at());
  };

  it("is seen by the re-read after the settle wait: the notice is held and nothing is pasted into the person's input", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const waits: number[] = [];
    // The person starts typing during the guard's wait right before the paste (the first read saw an empty input).
    f.hooks.settle = ms => { waits.push(ms); if (!pasted(f).length) f.bodies.a = draft; };
    const result = await f.send("watchdog-wake", notice, { openrigNotice: true, verify: false });
    expect(result).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(waits[0]).toBe(300);
    expect(pasted(f)).toEqual([]);
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe(draft);
  });

  it("holds on recent writable-client activity, also activity during the wait, and a later attempt delivers once quiet", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    let last: number | null = Date.now() - 1000;
    setActivity(f, () => last);
    const busy = await f.send("wake-1", "Wake timer fired.", { openrigNotice: true, verify: false });
    expect(busy).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });

    last = Date.now() - 60_000;
    f.hooks.settle = () => { last = Date.now(); };   // activity during the settle wait, nothing drawn yet
    f.advance();
    const during = await f.send("wake-2", "Wake timer fired again.", { openrigNotice: true, verify: false });
    expect(during).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(pasted(f)).toEqual([]);

    last = Date.now() - 60_000;
    f.hooks.settle = undefined;
    f.advance();
    const sent = await f.send("wake-3", "Wake timer fired a third time.", { openrigNotice: true, verify: false });
    expect(sent).toMatchObject({ ok: true });
    expect(f.submissions).toHaveLength(1);
  });

  it("counts the quiet window from the end of the whole second tmux reports: 3.5 s ago still holds, 4.5 s ago delivers", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    let last = Date.now() - 3500;   // activity at N.999 s reads as N: it may have been 2.5 s ago
    setActivity(f, () => last);
    const held = await f.send("whole-second", "Wake timer fired.", { openrigNotice: true, verify: false });
    expect(held).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    last = Date.now() - 4500;
    f.advance();
    const sent = await f.send("whole-second-later", "Wake timer fired again.", { openrigNotice: true, verify: false });
    expect(sent).toMatchObject({ ok: true });
  });

  it("holds as unreadable when tmux can't report recent writable-client activity; with no writable client it delivers", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    vi.spyOn(f.tmux, "lastClientActivity").mockRejectedValue(new Error("PRIVATE_DETAIL command timed out"));
    const held = await f.send("activity-unreadable", notice, { openrigNotice: true, verify: false });
    // The hold carries its own reason, so a caller that keeps the last diagnostic it was given never keeps an older one.
    expect(held).toMatchObject({ sent: false, reason: "draft_input_unknown", inputReadFailure: {
      check: "draft-aware", status: "unknown", confidence: null, reason: "client_activity_unavailable", timedOut: null,
      cursor: { present: false, valid: null, atEnd: null } } });
    expect(JSON.stringify(held.inputReadFailure)).not.toContain("PRIVATE_DETAIL");
    expect(pasted(f)).toEqual([]);
    setActivity(f, () => null);
    f.advance();
    const sent = await f.send("no-client", "Wake timer fired again.", { openrigNotice: true, verify: false });
    expect(sent).toMatchObject({ ok: true });
  });

  it("holds as unreadable when the input can't be read after the wait", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    f.hooks.settle = () => { if (!pasted(f).length) f.bodies.a = null; };
    const result = await f.send("unreadable", notice, { openrigNotice: true, verify: false });
    expect(result).toMatchObject({ sent: false, reason: "draft_input_unknown" });
    expect(pasted(f)).toEqual([]);
  });

  it("runs the send's own waiting checks before the guard's last read, so a draft typed while they wait is seen", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    // A conditional send's checks await (a conversation lookup); the person types meanwhile. The adapter returns the
    // guard's refusal as its result.
    const result = await f.guard.operation("worker@test", () =>
      f.tmux.sendText("worker@test", notice, undefined, { beforePaste: async () => { f.bodies.a = draft; } }));
    expect(result).toMatchObject({ ok: false, code: "draft_input_busy" });
    expect(pasted(f)).toEqual([]);
    expect(f.bodies.a).toBe(draft);
  });

  it("applies to every automatic input under draft-aware, a deliberate send included, as the empty check already did", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    f.hooks.settle = () => { if (!pasted(f).length) f.bodies.a = draft; };
    const result = await f.send("deliberate", "a message from another seat", { verify: false });
    expect(result).toMatchObject({ sent: false, reason: "draft_input_busy" });
    expect(pasted(f)).toEqual([]);
    expect(f.bodies.a).toBe(draft);
  });

  it("the remaining gap: typing after the final check and before the paste leaves the notice beside the draft, never submitted or deleted", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    let typed = false;
    // The person types between the guard's last check and tmux's paste: the paste lands after their text.
    f.hooks.paste = () => { if (!typed) { typed = true; f.bodies.a = draft; } };
    const result = await f.send("final-boundary", notice, { openrigNotice: true, verify: false });
    // Contamination: exactly one paste, and the input is the person's text followed by it, nothing removed.
    expect(pasted(f)).toHaveLength(1);
    const staged = pasted(f)[0]!.slice("paste:a:".length);
    expect(f.bodies.a).toBe(draft + staged);
    // Submission: none. No key at all reached the pane (no Enter, C-m or C-u), and the guard says why.
    expect(f.writes.filter(w => w.startsWith("keys:a"))).toEqual([]);
    expect(f.submissions).toEqual([]);
    expect(result).toMatchObject({ ok: false });
    expect(JSON.stringify(result)).toContain("draft_input_changed");
  });

  it("checks the activity again after the final read: activity that appears at that read holds the paste", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    let last: number | null = Date.now() - 60_000;
    setActivity(f, () => last);
    const real = f.tmux.captureComposerSnapshot.getMockImplementation()!;
    let armed = false;
    f.hooks.settle = () => { armed = true; };
    // The composer still reads empty at the final read, but a writable client has activity right then.
    vi.spyOn(f.tmux, "captureComposerSnapshot").mockImplementation(async (name: string) => {
      const shot = await real(name);
      if (armed) { armed = false; last = Date.now(); }
      return shot;
    });
    const result = await f.send("activity-at-final-read", notice, { openrigNotice: true, verify: false });
    expect(result).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(pasted(f)).toEqual([]);
  });

  it("reads tmux's real list-clients output end to end: an attach in this second holds, a quiet client delivers", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const now = () => Math.floor(Date.now() / 1000);
    f.hooks.clients = () => `1|${now()}\n0|${now()}\n`;   // a viewer tile and a writable client attached this second
    const held = await f.send("attach-now", notice, { openrigNotice: true, verify: false });
    expect(held).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(pasted(f)).toEqual([]);
    f.hooks.clients = () => `1|${now()}\n0|${now() - 10}\n`;   // only the read-only tile is active
    f.advance();
    const sent = await f.send("attach-quiet", "Wake timer fired again.", { openrigNotice: true, verify: false });
    expect(sent).toMatchObject({ ok: true });
  });

  it("re-reads the input after the Enter's own waiting checks, so a draft typed while they wait is not submitted with the notice", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const typed = " PERSONDRAFT-k7";
    const result = await f.guard.operation("worker@test", async () => {
      expect(await f.tmux.sendText("worker@test", notice)).toMatchObject({ ok: true });
      // A conditional Enter awaits its own checks (a conversation lookup); the person types after the pasted notice.
      return f.tmux.sendKeys("worker@test", ["Enter"], undefined, { beforeKeys: async () => { f.bodies.a += typed; } });
    });
    expect(result).toMatchObject({ ok: false, code: "draft_input_changed" });
    expect(f.submissions).toEqual([]);
    expect(f.writes.filter(w => w.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe(notice + typed);
  });

  it("still presses the Enter when the input stays as pasted while the Enter's checks wait", async () => {
    const f = fixture(undefined, { runtime: "claude-code", appendPaste: true });
    await f.enable();
    const result = await f.guard.operation("worker@test", async () => {
      expect(await f.tmux.sendText("worker@test", notice)).toMatchObject({ ok: true });
      return f.tmux.sendKeys("worker@test", ["Enter"], undefined, { beforeKeys: async () => {} });
    });
    expect(result).toEqual({ ok: true });
    expect(f.submissions).toEqual([notice]);
    expect(f.bodies.a).toBe("");
  });
});

// #2429: does the guard recognize its own paste once Claude Code has collapsed it? The labels and footer notices below
// are the strings Claude Code 2.1.326 builds (read from its bundle, not from a pane capture): a paste with N line breaks
// shows `[Pasted text #K +N lines]`, and one with none (a single line over 800 characters) shows `[Pasted text #K]`;
// the paste hint takes the mode bar's place for 8 s while the footer's right side keeps its notices, such as the context
// warning (`N% until auto-compact`, `auto-compact is next`, `N% context used`, `Context low (N% remaining)`).
describe("#2429: the guard's own paste after Claude Code collapses it", () => {
  const collapsedUnder = (f: ReturnType<typeof fixture>, text: string, label: string, hint = "paste again to expand", modeBar = "⏵⏵ bypass permissions on (shift+tab to cycle)") =>
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      const staged = f.bodies.a === text;
      const snapshot = frame(staged ? label : f.bodies.a ?? "");
      snapshot.screen = snapshot.screen.replace("? for shortcuts\n", `${staged ? hint : modeBar}\n`);
      return snapshot;
    });

  it("submits its own multi-line envelope collapsed to [Pasted text #1 +N lines]", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = wrapPaneEnvelope("sender@test", "worker@test", "Body line one.\nBody line two.");
    collapsedUnder(f, text, `[Pasted text #1 +${text.split("\n").length - 1} lines]`);
    const result = await f.send("collapsed-envelope", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
  });

  it("submits its own single-line paste collapsed to [Pasted text #1], with no line count", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = `reminder: ${"x".repeat(1190)}`;
    collapsedUnder(f, text, "[Pasted text #1]");
    const result = await f.send("collapsed-one-line", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
    expect(f.bodies.a).toBe("");
  });

  // A scheduler reminder is its header line plus the message, so a one-paragraph reminder has exactly one line break.
  it("submits its own one-paragraph reminder collapsed to [Pasted text #1 +1 line]", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = `[OpenRig watchdog scheduler · policy: periodic-reminder · job: j]\n${"x".repeat(900)}`;
    collapsedUnder(f, text, "[Pasted text #1 +1 line]");
    const result = await f.send("collapsed-one-break", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
    expect(f.bodies.a).toBe("");
  });

  // The label carries only its paste ID, so one drawn after notePasted's read could be a person's replacement single
  // line: it is held, as on main, while a counted label drawn late is still recognized (the delayed-label test above).
  it("holds a count-less label first drawn after notePasted's read, with no Enter", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = `reminder: ${"x".repeat(1190)}`;
    let readsAfterPaste = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
      frame(f.bodies.a === text ? (readsAfterPaste++ === 0 ? "" : "[Pasted text #1]") : f.bodies.a ?? ""));
    const result = await f.send("late-count-less", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed" });
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe(text);
  });

  // A count-less label beside literal text is a person's single-line paste, not ours: our own single line collapses to the
  // bare label, and an inline paste draws no label. The text after it matching our head proves nothing, whether the
  // composite is first drawn after notePasted's read or already at it.
  it.each([["after notePasted's read", true], ["at notePasted's read", false]])(
    "holds an unrecorded count-less label followed by our own text, drawn %s, with no Enter", async (_case, late) => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const text = `reminder: ${"x".repeat(24)}`;
      let readsAfterPaste = 0;
      vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () =>
        frame(f.bodies.a === text ? (late && readsAfterPaste++ === 0 ? text : `[Pasted text #2] ${text}`) : f.bodies.a ?? ""));
      const result = await f.send("count-less-composite", text, { verify: false });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed" });
      expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
      expect(f.submissions).toEqual([]);
    });

  it("submits its own inline text that spells out a count-less label", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = `see [Pasted text #2] in the reminder ${"x".repeat(24)}`;
    const result = await f.send("quotes-a-label", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
  });

  it.each([["a single-line label for a multi-line paste", "one\ntwo\nthree", "[Pasted text #1]"],
    ["a counted label for a single-line paste", `reminder: ${"x".repeat(1190)}`, "[Pasted text #1 +2 lines]"],
    ["a singular label for a paste with two line breaks", "one\ntwo\nthree", "[Pasted text #1 +1 line]"]])(
    "does not submit %s", async (_case, text, label) => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      collapsedUnder(f, text, label);
      expect(await f.send("collapsed-mismatch", text, { verify: false })).toMatchObject({ ok: false, sent: true });
      expect(f.submissions).toEqual([]);
    });

  it.each(["12% until auto-compact", "auto-compact is next", "40% context used", "Context low (8% remaining)",
    "Context low (8% remaining) · /compact to free up space"])(
    "submits its own collapsed paste when the hint shares the footer with the context notice %s", async notice => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const text = "first line\nsecond line\nlast line";
      collapsedUnder(f, text, "[Pasted text #1 +2 lines]", `paste again to expand${" ".repeat(60)}${notice}`,
        `⏵⏵ bypass permissions on (shift+tab to cycle)${" ".repeat(40)}${notice}`);
      const result = await f.send("context-notice", text, { verify: false });
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
      expect(f.submissions).toEqual([text]);
    });

  it.each(["12% until auto-compact soon", "Context low (8% remaining) · run /compact", "12 % until auto-compact"])(
    "still holds its paste under an unknown notice beside the hint: %s", async notice => {
      const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
      const text = "first line\nsecond line\nlast line";
      collapsedUnder(f, text, "[Pasted text #1 +2 lines]", `paste again to expand  ${notice}`);
      expect(await f.send("unknown-notice", text, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown" });
      expect(f.submissions).toEqual([]);
    });

  // The issue's shape: a periodic reminder longer than the input, collapsed with its line count, while a notice the
  // reader knows on its own row sits at the footer's right.
  const reminder = Array.from({ length: 7 }, (_, i) => `reminder line ${i + 1}: ${"x".repeat(60)}`).join("\n");
  const knownNotices = ["Update available! Run: brew upgrade claude-code", "current: 2.1.326 · latest: 2.1.330 ✔ Update installed · Restart to update",
    "You've used 80% of your weekly limit · resets 4pm (UTC)", "new task? /clear to save 12.3k tokens"];

  it.each(knownNotices)("submits its own pasted reminder when the hint shares the footer with the status notice %s", async notice => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsedUnder(f, reminder, "[Pasted text #1 +6 lines]", `paste again to expand${" ".repeat(40)}${notice}`,
      `⏵⏵ bypass permissions on (shift+tab to cycle)${" ".repeat(40)}${notice}`);
    const result = await f.send("status-notice", reminder, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([reminder]);
  });

  // A count-less label is ours only when notePasted recorded it, so this one needs the hint's frame readable at once.
  it("submits its own single-line reminder collapsed to [Pasted text #1] beside the update banner", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const text = `reminder: ${"x".repeat(1190)}`;
    collapsedUnder(f, text, "[Pasted text #1]", "paste again to expand  Update available! Run: npm i -g @anthropic-ai/claude-code");
    const result = await f.send("status-notice-one-line", text, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([text]);
  });

  // A notice the reader doesn't know keeps the hint's frame unreadable until the hint goes back to the mode bar. Reads
  // while staged: notePasted's, the Enter's first, then one per re-read; re-read 27 is the last (27 waits of 300 ms, about
  // 8.1 s with the reads).
  it.each([1, 7, 27])("submits its own paste when an unknown notice's hint gives way to the mode bar on re-read %i", async clearsOn => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    let stagedReads = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      const staged = f.bodies.a === reminder;
      const snapshot = frame(staged ? "[Pasted text #1 +6 lines]" : f.bodies.a ?? "");
      const hint = staged && stagedReads++ < clearsOn + 1;
      snapshot.screen = snapshot.screen.replace("? for shortcuts\n", `${hint ? "paste again to expand  ✦ a notice no list has" : "⏵⏵ bypass permissions on (shift+tab to cycle)"}\n`);
      return snapshot;
    });
    const result = await f.send("hint-clears", reminder, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([reminder]);
    expect(stagedReads).toBe(clearsOn + 2);
  });

  // Past the first re-read, a late counted label could be a person's own paste of the same line count at the terminal,
  // which no OpenRig input shows. The same cell with no client activity is re-read 7 above.
  it("holds a same-count label the hint gives way to on re-read 7 when a terminal client was active since the paste", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    let stagedReads = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      const staged = f.bodies.a === reminder;
      // Someone at the terminal is active once our paste is in.
      if (staged) f.hooks.clients = () => `0|${Math.floor(Date.now() / 1000)}\n`;
      const snapshot = frame(staged ? "[Pasted text #1 +6 lines]" : f.bodies.a ?? "");
      const hint = staged && stagedReads++ < 7 + 1;
      snapshot.screen = snapshot.screen.replace("? for shortcuts\n", `${hint ? "paste again to expand  ✦ a notice no list has" : "⏵⏵ bypass permissions on (shift+tab to cycle)"}\n`);
      return snapshot;
    });
    const result = await f.send("active-client", reminder, { verify: false });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown" });
    expect(result.error).toContain("a terminal client was active since it was pasted");
    // The hold says its own reason: the input was read, and the client activity is why it isn't taken as ours.
    expect(result).toMatchObject({ inputReadFailure: { check: "draft-aware", status: "text", confidence: null, reason: "client_activity_since_paste",
      timedOut: null, cursor: { present: true, valid: true, atEnd: true } } });
    expect(stagedReads).toBe(7 + 2);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe(reminder);
    // As when the input can't be read: the paste stays, and with no label recorded for it, the next wake holds it as a draft.
    f.advance();
    expect(await f.send("next-wake", "next work", { verify: false })).toMatchObject({ sent: false, reason: "draft_input_busy" });
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe(reminder);
  });

  it("stops re-reading after about 8 s and leaves its paste unsubmitted when the hint stays", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    let stagedReads = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      const staged = f.bodies.a === reminder;
      if (staged) stagedReads++;
      const snapshot = frame(staged ? "[Pasted text #1 +6 lines]" : f.bodies.a ?? "");
      snapshot.screen = snapshot.screen.replace("? for shortcuts\n", `${staged ? "paste again to expand  ✦ a notice no list has" : "⏵⏵ bypass permissions on (shift+tab to cycle)"}\n`);
      return snapshot;
    });
    expect(await f.send("hint-stays", reminder, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_unknown" });
    expect(stagedReads).toBe(2 + 27);
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.bodies.a).toBe(reminder);
  });

  it("does not paste into a person's draft shown above the hint and a known notice", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    f.bodies.a = "a person's unfinished draft";
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      const snapshot = frame(f.bodies.a ?? "");
      snapshot.screen = snapshot.screen.replace("? for shortcuts\n", "paste again to expand  Update available! Run: brew upgrade claude-code\n");
      return snapshot;
    });
    expect(await f.send("draft-under-hint", reminder, { verify: false })).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(f.writes).toEqual([]);
    expect(f.bodies.a).toBe("a person's unfinished draft");
  });

  it("sends no Enter when the hint gives way to someone else's text during the re-reads", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    let stagedReads = 0;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async () => {
      const staged = f.bodies.a === reminder;
      const hint = staged && stagedReads++ < 3;
      const snapshot = frame(staged ? (hint ? "[Pasted text #1 +6 lines]" : "someone else's words") : f.bodies.a ?? "");
      snapshot.screen = snapshot.screen.replace("? for shortcuts\n", `${hint ? "paste again to expand  ✦ a notice no list has" : "⏵⏵ bypass permissions on (shift+tab to cycle)"}\n`);
      return snapshot;
    });
    expect(await f.send("hint-gives-way", reminder, { verify: false })).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed" });
    expect(f.writes.filter(write => write.startsWith("keys:"))).toEqual([]);
    expect(f.submissions).toEqual([]);
  });
});

// A plain message held only for a draft in the input goes once the input is clear,
// through the same guarded delivery, each message with its own outcome and in order. Only messages first held under this
// behaviour qualify: older held messages, hold-mode messages and system senders' messages stay as they were.
describe("plain messages held for a draft", () => {
  const held = (f: ReturnType<typeof fixture>, sender = "pm@test") => f.db.prepare(
    "SELECT outbox_id, delivery_state, tags FROM outbox_entries WHERE sender_session = ? ORDER BY ts_dispatched, rowid",
  ).all(sender) as Array<{ outbox_id: string; delivery_state: string; tags: string | null }>;
  const tagged = (row: { tags: string | null }) => (JSON.parse(row.tags ?? "[]") as string[]).includes("delivery:draft-eligible");

  it("delivers two different held messages from one sender, each once and in order, when the draft clears", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const first = await f.transport.send("worker@test", "first request", { actorSession: "pm@test" });
    const second = await f.transport.send("worker@test", "second request", { actorSession: "pm@test" });
    expect(first.outcome).toBe("retained"); expect(second.outcome).toBe("retained");
    expect(first.warning).toContain("typed once the input is clear");
    expect(held(f).map(r => [r.delivery_state, tagged(r)])).toEqual([["retained", true], ["retained", true]]);
    f.bodies.a = "";
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(held(f).map(r => r.delivery_state)).toEqual(["delivered", "delivered"]);
    const order = f.submissions.map(s => s.includes("first request") ? 1 : s.includes("second request") ? 2 : 0).filter(Boolean);
    expect(order).toEqual([1, 2]);
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.filter(s => s.includes("first request") || s.includes("second request"))).toHaveLength(2);
  });

  // A freeze at the retry's buffer step (load-buffer, before any check or paste) types nothing: the message stays held
  // and eligible, the pass ends as uncertain rather than as a draft seen, and it goes once tmux answers again, once.
  it("keeps a held message held and eligible when tmux stops answering at its buffer step, then delivers it once", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    await f.transport.send("worker@test", "first request", { actorSession: "pm@test" });
    f.bodies.a = "";
    f.hooks.load = () => {
      throw Object.assign(new Error("tmux did not answer this call, nor a quick check, so its client was ended after 10 s. The command may still run when tmux answers again."),
        { [TMUX_DEADLINE_MARK]: 10_000, [TMUX_NOT_ANSWERING_MARK]: { since: "2026-12-25T06:00:00.000Z", cause: "tmux did not answer within 5 s" } });
    };
    expect(await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("unknown");
    expect(held(f).map(r => [r.delivery_state, tagged(r)])).toEqual([["retained", true]]);
    expect(f.writes).toEqual([]);
    f.hooks.load = undefined;
    expect(await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("done");
    expect(held(f).map(r => r.delivery_state)).toEqual(["delivered"]);
    expect(f.submissions.filter(s => s.includes("first request"))).toHaveLength(1);
  });

  it("keeps them held while the draft stays, typing nothing over it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    await f.transport.send("worker@test", "first request", { actorSession: "pm@test" });
    for (let i = 0; i < 3; i++) await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(held(f).map(r => [r.delivery_state, tagged(r)])).toEqual([["retained", true]]);
    expect(f.writes).toEqual([]);
  });

  it("leaves a message held before this behaviour alone (no tag), even with the input clear", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    await f.transport.send("worker@test", "older request", { actorSession: "pm@test" });
    f.db.prepare("UPDATE outbox_entries SET tags = NULL WHERE sender_session = 'pm@test'").run();
    f.bodies.a = "";
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(held(f).map(r => r.delivery_state)).toEqual(["retained"]);
    expect(f.writes).toEqual([]);
  });

  it("never delivers a hold-mode message, and doesn't tag it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    await f.transport.send("worker@test", "a request", { actorSession: "pm@test" });
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(held(f).map(r => [r.delivery_state, tagged(r)])).toEqual([["retained", false]]);
    expect(f.writes).toEqual([]);
  });

  it("tells the seat once when hold mode is released, and types none of the held messages", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.guard.set("a", { mode: "hold" }, "human@test", "manual terminal");
    await f.transport.send("worker@test", "a request", { actorSession: "pm@test" });
    const send = vi.spyOn(f.transport, "send");
    expect((await f.post("/api/seat/set-typing-guard/worker@test", { mode: "off", reason: "back at the keyboard" })).status).toBe(200);
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(String(send.mock.calls[0]![1])).toMatch(/^Automatic input is no longer held\. 1 held message was kept for this seat and not delivered: read it with rig seat held-messages /);
    expect(held(f).map(r => r.delivery_state)).toEqual(["retained"]);
    expect((await f.post("/api/seat/set-typing-guard/worker@test", { mode: "draft-aware", reason: "draft mode" })).status).toBe(200);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("doesn't tag a system sender's held message, which keeps its own schedule", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    await f.transport.send("worker@test", "reminder", { actorSession: "watchdog@system" });
    expect(held(f, "watchdog@system").map(r => [r.delivery_state, tagged(r)])).toEqual([["retained", false]]);
  });
});


describe("draft-held message accounting under changed conditions", () => {
  it("records legacy full-quota supersession per message instead of claiming the earlier one delivered", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const target = f.guard.target("worker@test");
    f.outbox.retain({ outboxId: "quota-earlier", senderSession: "pm@test", destinationSession: "worker@test", body: "earlier distinct request" }, target);
    for (let i = 1; i < 100; i++) f.outbox.retain({ outboxId: `quota-other-${i}`, senderSession: `other-${i}@test`, destinationSession: "worker@test", body: "held" }, target);
    const result = await f.transport.send("worker@test", "later distinct request", { actorSession: "pm@test" });
    const id = result.outboxIds![0]!;
    expect(result.outcome).toBe("retained");
    expect(f.outbox.getById("quota-earlier")).toMatchObject({ deliveryState: "retired", body: "earlier distinct request", retirementReason: `coalesced into ${id}` });
    expect(f.outbox.coalescedInto(id)).toEqual(["quota-earlier"]);
    expect(f.outbox.getById(id)).toMatchObject({ deliveryState: "retained", body: "later distinct request" });
    expect(f.outbox.retentionUsage("a").count).toBe(100);
    expect(f.submissions).toEqual([]);
  });

  it("does not report custody for the next distinct request when all quota entries are individually eligible", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const target = f.guard.target("worker@test");
    for (let i=0; i<100; i++) f.outbox.retain({ outboxId: `eligible-${i}`, senderSession: "pm@test", destinationSession: "worker@test", body: `distinct request ${i}`, tags: ["delivery:draft-eligible"] }, target, false, { coalesce: false });
    const result=await f.transport.send("worker@test", "one request too many", {actorSession: "pm@test"});
    expect(result).toMatchObject({ok:false,sent:false,outcome:"failed"});
    expect(result.outboxIds).toBeUndefined();
    expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE delivery_state='retained'").get()).toMatchObject({n:100});
    expect(f.db.prepare("SELECT count(*) AS n FROM outbox_entries WHERE delivery_state='retired'").get()).toMatchObject({n:0});
    expect(f.submissions).toEqual([]);
  });

  it("keeps earlier-occupant custody listed without blocking a later message for the current occupant", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const old = await f.transport.send("worker@test", "request for original occupant", { actorSession: "pm@test" });
    const oldId = old.outboxIds![0]!;
    f.db.exec("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('new-occupant','a',2,'new-generation','fresh')");
    const current = await f.transport.send("worker@test", "request for current occupant", { actorSession: "pm@test" });
    const currentId = current.outboxIds![0]!; f.bodies.a = "";
    const send = vi.spyOn(f.transport, "send");
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect([f.outbox.getById(oldId)!.deliveryState, f.outbox.getById(currentId)!.deliveryState]).toEqual(["retained", "delivered"]);
    expect(f.outbox.heldForNode("a").items.map(entry => entry.outboxId)).toContain(oldId);
    expect(send).toHaveBeenCalledTimes(1);
    expect(f.submissions.filter(text => text.includes("request for original occupant"))).toEqual([]);
    expect(f.submissions.filter(text => text.includes("request for current occupant"))).toHaveLength(1);
  });
});


describe("hold-release notice accounting", () => {
  it("emits one notice when two callers concurrently request the same release", async () => {
    const f=fixture(undefined,{runtime:"claude-code"});
    await f.guard.set("a",{mode:"hold"},"human@test","manual input");
    await f.transport.send("worker@test","held request",{actorSession:"pm@test"});
    const send=vi.spyOn(f.transport,"send");
    const responses=await Promise.all([
      f.post("/api/seat/set-typing-guard/worker@test",{mode:"off",reason:"release one"}),
      f.post("/api/seat/set-typing-guard/worker@test",{mode:"off",reason:"release retry"}),
    ]);
    expect(responses.map(r=>r.status)).toEqual([200,200]);
    expect(send.mock.calls.filter(call=>String(call[1]).startsWith("Automatic input is no longer held."))).toHaveLength(1);
    expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE sender_session='pm@test'").get()).toMatchObject({delivery_state:"retained"});
  });
});


describe("pending hold-release notice", () => {
  it("notifies after the effective release even when the API initially returns pending", async () => {
    const f=fixture(undefined,{runtime:"claude-code"});
    await f.guard.set("a",{mode:"hold"},"human@test","manual input");
    await f.transport.send("worker@test","held request",{actorSession:"pm@test"});
    let enter!:()=>void, release!:()=>void;
    const entered=new Promise<void>(resolve=>{enter=resolve;});
    const gate=new Promise<void>(resolve=>{release=resolve;});
    const running=f.guard.operation("worker@test",async()=>{},async()=>{enter();await gate;});
    await entered;
    const send=vi.spyOn(f.transport,"send");
    try {
      const response=await f.post("/api/seat/set-typing-guard/worker@test",{mode:"off",reason:"release while leased"});
      expect(response.status).toBe(202);
      expect(send).not.toHaveBeenCalled();
      release();await running;
      await vi.waitFor(()=>expect(send.mock.calls.filter(call=>String(call[1]).startsWith("Automatic input is no longer held."))).toHaveLength(1));
      expect(f.guard.preference("a")).toMatchObject({effectiveMode:"off",pending:false});
      expect(f.db.prepare("SELECT delivery_state FROM outbox_entries WHERE sender_session='pm@test'").get()).toMatchObject({delivery_state:"retained"});
    } finally {release();await running;}
  });
});


describe("draft-held retry guard and uncertainty controls", () => {
  it("honours a renewed native-input refusal before retrying a held message", async () => {
    const f=fixture(undefined,{runtime:"claude-code"});await f.enable();f.bodies.a="draft";
    const held=await f.transport.send("worker@test","retained request",{actorSession:"pm@test"});
    const id=held.outboxIds![0]!;f.bodies.a="";
    const before=vi.spyOn(f.guard,"beforeInput").mockRejectedValueOnce(new DeliveryGuardError("target_needs_input","fixture native input needs an answer"));
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test","idle");
    expect(before).toHaveBeenCalled();expect(f.submissions).toEqual([]);expect(f.writes).toEqual([]);
    expect(f.outbox.getById(id)!.deliveryState).toBe("retained");before.mockRestore();
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test","idle");
    expect(f.outbox.getById(id)!.deliveryState).toBe("delivered");
    expect(f.submissions.filter(s=>s.includes("retained request"))).toHaveLength(1);
  });

  it("does not request cold start when a plain message retry finds no receiver", async () => {
    const f=fixture(undefined,{runtime:"claude-code"});await f.enable();f.bodies.a="draft";
    const held=await f.transport.send("worker@test","retained request",{actorSession:"pm@test"});
    f.db.exec("UPDATE sessions SET status='exited' WHERE node_id='a'");f.bodies.a="";
    const notify=vi.fn();f.repo.attachWakeWithoutReceiverNotifier(notify);
    vi.spyOn(f.transport,"send").mockResolvedValueOnce({ok:false,sessionName:"worker@test",sent:false,inputPhase:"not_reached",reason:"session_missing"});
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test","idle");
    expect(f.outbox.getById(held.outboxIds![0]!)!.deliveryState).toBe("failed");
    expect(notify).not.toHaveBeenCalled();expect(f.submissions).toEqual([]);
  });

  it.each([false,true])("keeps an uncertain retry out of replay (thrown=%s)",async throws=>{
    const f=fixture(undefined,{runtime:"claude-code"});await f.enable();f.bodies.a="draft";
    const held=await f.transport.send("worker@test","retained request",{actorSession:"pm@test"});f.bodies.a="";
    const send=vi.spyOn(f.transport,"send");
    if(throws)send.mockRejectedValueOnce(new Error("fixture send ended without a receipt"));
    else send.mockResolvedValueOnce({ok:false,sessionName:"worker@test",sent:true,inputPhase:"written",reason:"delivery_indeterminate"});
    const retry=f.repo.deliverDraftHeldMessagesOnIdle("worker@test","idle");
    if(throws)await expect(retry).rejects.toThrow("fixture send ended without a receipt");else await retry;
    expect(f.outbox.getById(held.outboxIds![0]!)!.deliveryState).toBe("indeterminate");
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test","idle");expect(send).toHaveBeenCalledTimes(1);
  });
});


describe("draft-held recipient changes during a retry", () => {
  it.each([false, true])("restores unwritten custody if the recipient changes after selection (already failed=%s)", async alreadyFailed => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "request for original occupant", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!; f.bodies.a = "";
    const original = f.transport.send.bind(f.transport);
    const send = vi.spyOn(f.transport, "send").mockImplementationOnce(async (session, text, opts) => {
      f.db.exec("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('race-occupant','a',2,'race-generation','fresh')");
      // Conditional transports can finalize a positive pre-input refusal themselves before returning it.
      if (alreadyFailed) f.outbox.finalizeDelivery(id, "failed");
      return original(session, text, opts);
    });
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.outbox.getById(id)!.deliveryState).toBe("retained");
    expect(f.outbox.heldForNode("a").items.map(entry => entry.outboxId)).toContain(id);
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(send).toHaveBeenCalledTimes(1); expect(f.writes).toEqual([]); expect(f.submissions).toEqual([]);
  });
});


describe("draft-held delivery controls becoming active between messages", () => {
  it.each(["restore", "drain"])("stops before the next message when %s becomes pending during a send", async control => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const first = await f.transport.send("worker@test", "first retained request", { actorSession: "pm@test" });
    const second = await f.transport.send("worker@test", "second retained request", { actorSession: "pm@test" });
    let restorePending = false;
    const repo = new QueueRepository(f.db, new EventBus(f.db), { transport: f.transport,
      hasPendingPostCompactStage: () => restorePending, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    repo.attachOutbox(f.outbox);
    const drain = new RigDeliveryDrainStore(f.db), jobs = new WatchdogJobsRepository(f.db);
    const rigId = (f.db.prepare("SELECT rig_id FROM nodes WHERE id='a'").get() as { rig_id: string }).rig_id;
    f.bodies.a = "";
    const original = f.transport.send.bind(f.transport);
    vi.spyOn(f.transport, "send").mockImplementationOnce(async (session, text, opts) => {
      const result = await original(session, text, opts);
      if (control === "restore") restorePending = true;
      else drain.begin(rigId, { drainId: "fixture-mid-pass", owner: "human@test", reviewAt: new Date(Date.now() + 60_000).toISOString() }, jobs);
      return result;
    });
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect([first, second].map(result => f.outbox.getById(result.outboxIds![0]!)!.deliveryState)).toEqual(["delivered", "retained"]);
    expect(f.submissions.filter(text => text.includes("second retained request"))).toEqual([]);
    restorePending = false;
    if (control === "drain") drain.end(rigId, "fixture-mid-pass", jobs);
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.outbox.getById(second.outboxIds![0]!)!.deliveryState).toBe("delivered");
    expect(f.submissions.filter(text => text.includes("second retained request"))).toHaveLength(1);
  });
});


// The architecture round on #3991: one sender keeps at most DRAFT_HELD_PER_SENDER draft-held messages at a seat, past
// which its oldest is coalesced into its newest (#2430's recorded supersession); a full quota says so; OpenRig's own
// senders, the daemon included, are never draft-held.
describe("draft-held messages bounded per sender", () => {
  const rows = (f: ReturnType<typeof fixture>, sender: string) => f.db.prepare(
    "SELECT outbox_id, body, delivery_state, retirement_reason, tags FROM outbox_entries WHERE sender_session = ? ORDER BY ts_dispatched, rowid",
  ).all(sender) as Array<{ outbox_id: string; body: string; delivery_state: string; retirement_reason: string | null; tags: string | null }>;
  const tagged = (row: { tags: string | null }) => (JSON.parse(row.tags ?? "[]") as string[]).includes("delivery:draft-eligible");

  it("keeps one sender's newest messages, coalesces its older ones into the newest, and types only those once the draft clears", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const total = DRAFT_HELD_PER_SENDER + 2;
    const results = [];
    for (let i = 1; i <= total; i++) results.push(await f.transport.send("worker@test", `request ${i}`, { actorSession: "pm@test" }));
    await f.transport.send("worker@test", "another sender's request", { actorSession: "qa@test" });
    const pm = rows(f, "pm@test");
    // The send that took each older one past the bound names it to its sender; the earlier sends supersede nothing.
    expect(results.slice(0, DRAFT_HELD_PER_SENDER).every(r => !r.warning?.includes("supersedes"))).toBe(true);
    expect(results[DRAFT_HELD_PER_SENDER]!.warning).toContain(`This supersedes your earlier held message ${pm[0]!.outbox_id} here (past ${DRAFT_HELD_PER_SENDER} from one sender); it stays readable by ID and won't be typed.`);
    expect(results[DRAFT_HELD_PER_SENDER + 1]!.warning).toContain(`your earlier held message ${pm[1]!.outbox_id} here`);
    // Each older one is coalesced into the message whose arrival took it past the bound, and that message names it.
    expect(pm.slice(0, 2).map(r => [r.delivery_state, r.retirement_reason]))
      .toEqual([["retired", `${COALESCED_INTO}${pm[DRAFT_HELD_PER_SENDER]!.outbox_id}`], ["retired", `${COALESCED_INTO}${pm[DRAFT_HELD_PER_SENDER + 1]!.outbox_id}`]]);
    expect(f.outbox.coalescedInto(pm[DRAFT_HELD_PER_SENDER + 1]!.outbox_id)).toEqual([pm[1]!.outbox_id]);
    expect(pm.slice(2).every(r => r.delivery_state === "retained" && tagged(r))).toBe(true);
    expect(rows(f, "qa@test").map(r => [r.delivery_state, tagged(r)])).toEqual([["retained", true]]);
    f.bodies.a = "";
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    const typed = f.submissions.flatMap(text => [...text.matchAll(/request (\d+)/g)].map(m => Number(m[1])));
    expect(typed).toEqual(Array.from({ length: DRAFT_HELD_PER_SENDER }, (_, i) => i + 3));
    expect(f.submissions.filter(text => text.includes("another sender's request"))).toHaveLength(1);
  });

  it("names the quota when a new message can't be held because the seat's held quota is full", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const target = f.guard.target("worker@test");
    for (let i = 0; i < 100; i++) f.outbox.retain({ outboxId: `full-${i}`, senderSession: `other-${i}@test`, destinationSession: "worker@test", body: "held" }, target);
    const result = await f.transport.send("worker@test", "one more request", { actorSession: "pm@test" });
    expect(result).toMatchObject({ ok: false, sent: false, outcome: "failed" });
    expect(result.warning).toContain("held-message quota is full (100 messages or 8 MB)");
    expect(result.warning).toContain("rig seat held-messages worker@test");
    expect(result.warning).not.toContain("bookkeeping is unavailable");
    expect(f.submissions).toEqual([]);
  });

  it("doesn't promise to type a draft-held message later when its receipt couldn't be saved", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const finalize = vi.spyOn(OutboxHandler.prototype, "finalizeDelivery").mockImplementationOnce(() => { throw new Error("ledger failure"); });
    try {
      const result = await f.transport.send("worker@test", "request whose receipt fails", { actorSession: "pm@test" });
      expect(result).toMatchObject({ ok: false, sent: false, outcome: "failed" });
      expect(result.warning).toContain("bookkeeping is unavailable");
      expect(result.warning).not.toContain("typed once the input is clear");
      expect(f.submissions).toEqual([]);
    } finally { finalize.mockRestore(); }
  });

  it("at a full quota with a clear input, says the message was typed and doesn't ask for a retry", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "";
    const target = f.guard.target("worker@test");
    for (let i = 0; i < 100; i++) f.outbox.retain({ outboxId: `full-${i}`, senderSession: `other-${i}@test`, destinationSession: "worker@test", body: "held" }, target);
    const result = await f.transport.send("worker@test", "a request typed anyway", { actorSession: "pm@test" });
    expect(result).toMatchObject({ sent: true });
    expect(f.submissions.filter(text => text.includes("a request typed anyway"))).toHaveLength(1);
    expect(result.warning).toContain("held-message quota is full (100 messages or 8 MB), so no receipt was saved for this message, which was typed. Repeating it may duplicate input.");
    expect(result.warning).not.toContain("then retry");
  });

  it.each(["daemon@kernel", "system:health", "watchdog@system"])("never draft-holds a message from OpenRig's own sender %s", async (sender) => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const result = await f.transport.send("worker@test", "a notice", { actorSession: sender });
    expect(result.outcome).toBe("retained");
    expect(result.warning).not.toContain("typed once the input is clear");
    expect(rows(f, sender).map(r => tagged(r))).toEqual([false]);
  });
});


// How a draft-held message's retry joins the paths around it: it's offered again once a temporary condition passes, through
// the daemon's own wiring (the structural sweep) rather than a direct pass call; a sender's later message never overtakes its
// earlier held one; and a retry re-reads the mode, a drain and a restore under the delivery lease once it's its turn to type.
describe("draft-held retry integration", () => {
  const stateOf = (f: ReturnType<typeof fixture>, id: string) => f.outbox.getById(id)!.deliveryState;
  const order = (f: ReturnType<typeof fixture>, texts: string[]) =>
    f.submissions.map(s => texts.findIndex(t => s.includes(t))).filter(i => i >= 0);
  const nowSec = () => Math.floor(Date.now() / 1000);

  it("the sweep offers it again after the first try met recent typing, at the same idle state, and delivers it once", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "request held for the draft", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    // The daemon's wiring: the structural sweep drives the offer; the seat stays idle throughout.
    let clock = Date.now();
    const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) }, () => new Date(clock));
    const passes = vi.spyOn(f.repo, "deliverDraftHeldMessagesOnIdle");
    attachDraftHeldReoffer(structural, f.repo, () => "idle", { now: () => clock });
    // The person clears the draft; their writable client was active this second.
    f.bodies.a = "";
    f.hooks.clients = () => `0|${nowSec()}\n`;
    await structural.pollAllRunningTmuxSeats(f.db);
    await vi.waitFor(() => expect(passes).toHaveBeenCalledTimes(1));
    await passes.mock.results[0]!.value;
    expect(stateOf(f, id)).toBe("retained");
    expect(f.submissions).toEqual([]);
    // The same idle screen, inside the interval: no new offer.
    await structural.pollAllRunningTmuxSeats(f.db);
    expect(passes).toHaveBeenCalledTimes(1);
    // After the quiet interval, with no new activity transition, the next sweep offers it again: one delivery.
    f.hooks.clients = () => `0|${nowSec() - 10}\n`;
    clock += 4_500;
    await structural.pollAllRunningTmuxSeats(f.db);
    await vi.waitFor(() => expect(stateOf(f, id)).toBe("delivered"));
    for (let i = 0; i < 3; i++) { clock += 4_500; await structural.pollAllRunningTmuxSeats(f.db); }
    expect(f.submissions.filter(s => s.includes("request held for the draft"))).toHaveLength(1);
  });

  it("a draft that stays is read twice, then not again until the pane changes", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "a sitting draft";
    await f.transport.send("worker@test", "request behind a sitting draft", { actorSession: "pm@test" });
    let clock = Date.now();
    // As in the daemon, the sweep reads each window's last write time; this pane isn't written to again.
    const written = Math.floor(clock / 1000) - 60;
    const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20),
      readAllSessionWindows: async () => new Map([["worker@test", { activity: written, size: "80x24" }], ["sibling@test", { activity: written, size: "80x24" }]]) },
      () => new Date(clock));
    const passes = vi.spyOn(f.repo, "deliverDraftHeldMessagesOnIdle");
    attachDraftHeldReoffer(structural, f.repo, () => "idle", { now: () => clock });
    for (let i = 0; i < 5; i++) {
      await structural.pollAllRunningTmuxSeats(f.db);
      await Promise.all(passes.mock.results.map(r => r.value));
      clock += 4_500;
    }
    expect(passes).toHaveBeenCalledTimes(2);
    expect(f.writes).toEqual([]);
  });

  it("with A held and the input clear, a live send B from the same sender waits behind A, then A and B go in order", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const a = await f.transport.send("worker@test", "stale request A", { actorSession: "pm@test" });
    f.bodies.a = "";
    const b = await f.transport.send("worker@test", "correction B", { actorSession: "pm@test" });
    expect(b).toMatchObject({ outcome: "retained", sent: false, reason: DRAFT_HELD_BEHIND_EARLIER });
    expect(b.warning).toContain("typed right after it");
    expect(f.submissions).toEqual([]);
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect([a, b].map(r => stateOf(f, r.outboxIds![0]!))).toEqual(["delivered", "delivered"]);
    expect(order(f, ["stale request A", "correction B"])).toEqual([0, 1]);
  });

  it("interleaved senders: another sender isn't held behind, and a send arriving between A1 and A2 goes after A2", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const a1 = await f.transport.send("worker@test", "request A1", { actorSession: "pm@test" });
    const a2 = await f.transport.send("worker@test", "request A2", { actorSession: "pm@test" });
    f.bodies.a = "";
    const other = await f.transport.send("worker@test", "other sender C", { actorSession: "qa@test" });
    expect(other).toMatchObject({ ok: true });
    expect(order(f, ["other sender C"])).toEqual([0]);
    const original = f.transport.send.bind(f.transport);
    let late: Promise<unknown> | undefined;
    vi.spyOn(f.transport, "send").mockImplementationOnce(async (session, text, opts) => {
      const result = await original(session, text, opts);
      late = original("worker@test", "request B, sent between A1 and A2", { actorSession: "pm@test" });
      return result;
    });
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    await late;
    expect([a1, a2].map(r => stateOf(f, r.outboxIds![0]!))).toEqual(["delivered", "delivered"]);
    expect(order(f, ["other sender C", "request A1", "request A2", "request B, sent between A1 and A2"])).toEqual([0, 1, 2, 3]);
  });

  it("an off activation queued behind a held lease keeps the old body held; it goes once draft-aware is on again", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "old held body", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    f.bodies.a = "";
    let release!: () => void;
    const occupied = f.guard.exclusive("a", () => new Promise<void>(resolve => { release = resolve; }));
    const off = f.guard.set("a", { mode: "off" }, "human@test", "leaving draft-aware", 20);
    const pass = f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    await off; release(); await occupied;
    expect(await pass).toBe("paused");
    expect(stateOf(f, id)).toBe("retained");
    expect(f.writes).toEqual([]); expect(f.submissions).toEqual([]);
    await f.enable();
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(stateOf(f, id)).toBe("delivered");
    expect(f.submissions.filter(s => s.includes("old held body"))).toHaveLength(1);
  });

  it.each(["drain", "restore"])("a %s that starts while the retry waits for the lease keeps it held, nothing typed", async control => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "held through a control", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    let restorePending = false;
    const repo = new QueueRepository(f.db, new EventBus(f.db), { transport: f.transport,
      hasPendingPostCompactStage: () => restorePending, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    repo.attachOutbox(f.outbox);
    const drain = new RigDeliveryDrainStore(f.db), jobs = new WatchdogJobsRepository(f.db);
    const rigId = (f.db.prepare("SELECT rig_id FROM nodes WHERE id='a'").get() as { rig_id: string }).rig_id;
    f.bodies.a = "";
    let release!: () => void;
    const occupied = f.guard.exclusive("a", () => new Promise<void>(resolve => { release = resolve; }));
    const pass = repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    await new Promise(resolve => setTimeout(resolve, 10));
    if (control === "restore") restorePending = true;
    else drain.begin(rigId, { drainId: "fixture-while-waiting", owner: "human@test", reviewAt: new Date(Date.now() + 60_000).toISOString() }, jobs);
    release(); await occupied;
    expect(await pass).toBe("paused");
    expect(stateOf(f, id)).toBe("retained");
    expect(f.writes).toEqual([]); expect(f.submissions).toEqual([]);
    restorePending = false;
    if (control === "drain") drain.end(rigId, "fixture-while-waiting", jobs);
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(stateOf(f, id)).toBe("delivered");
  });

  // #3991 r5: the lease's admission check comes before awaited steps (the guard's re-reads and settle before the paste).
  // A control that starts during them is read again at the paste, so nothing is pasted.
  it.each(["drain", "restore"])("a %s that starts during the retry's awaited steps before its paste keeps it held, nothing pasted", async control => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "held through a late control", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    let restorePending = false;
    const repo = new QueueRepository(f.db, new EventBus(f.db), { transport: f.transport,
      hasPendingPostCompactStage: () => restorePending, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    repo.attachOutbox(f.outbox);
    const drain = new RigDeliveryDrainStore(f.db), jobs = new WatchdogJobsRepository(f.db);
    const rigId = (f.db.prepare("SELECT rig_id FROM nodes WHERE id='a'").get() as { rig_id: string }).rig_id;
    f.bodies.a = "";
    let started = false;
    f.hooks.settle = () => {
      if (started) return;
      started = true;
      if (control === "restore") restorePending = true;
      else drain.begin(rigId, { drainId: "fixture-before-paste", owner: "human@test", reviewAt: new Date(Date.now() + 60_000).toISOString() }, jobs);
    };
    expect(await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("paused");
    expect(started).toBe(true);
    expect(stateOf(f, id)).toBe("retained");
    expect(f.writes).toEqual([]); expect(f.submissions).toEqual([]);
    f.hooks.settle = undefined;
    restorePending = false;
    if (control === "drain") drain.end(rigId, "fixture-before-paste", jobs);
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(stateOf(f, id)).toBe("delivered");
    expect(f.submissions.filter(s => s.includes("held through a late control"))).toHaveLength(1);
  });

  // #3991 r6: a retry the hook bridge hands back for typing keeps its own admission. The fallback passes the drain check
  // at its handback; a drain that starts during the guard's settle before the paste is read there, and nothing is pasted.
  it("a drain that starts after the bridge hands a held retry back, before its paste, keeps it held; it's delivered once after the drain", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "held, then handed back by the bridge", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    const repo = new QueueRepository(f.db, new EventBus(f.db), { transport: f.transport, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    repo.attachOutbox(f.outbox);
    const jobs = new WatchdogJobsRepository(f.db);
    const rigId = (f.db.prepare("SELECT rig_id FROM nodes WHERE id='a'").get() as { rig_id: string }).rig_id;
    let clock = Date.now();
    const bridge = new HookBridge(f.db, { now: () => clock, lease: (node, fn) => f.guard.exclusive(node, fn), drained: name => repo.deliveryDrains.holds(name) });
    (f.transport as unknown as { hookBridge: unknown }).hookBridge = bridge;
    bridge.setPreference("a", true, "human@test", "wake at turn boundaries");
    const { armId } = bridge.arm({ nodeId: "a", sessionName: "worker@test", generation: "g1", hookEvent: "SessionStart" });
    // The draft clears: the pass's retry goes to the live bridge.
    f.bodies.a = "";
    expect(await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("done");
    expect(bridge.queued("a").map(row => row.outboxId)).toEqual([id]);
    // Its waiter goes; past the bound the sweep types it, under the seat's lease, with no drain at the handback.
    bridge.expired("a", "worker@test", armId);
    clock += HOOK_BRIDGE_LIVE_BOUND_MS;
    let started = false;
    f.hooks.settle = () => {
      if (started) return;
      started = true;
      repo.deliveryDrains.begin(rigId, { drainId: "fixture-after-handback", owner: "human@test", reviewAt: new Date(Date.now() + 60_000).toISOString() }, jobs);
    };
    await f.transport.sweepHookBridge();
    expect(started).toBe(true);
    expect(f.writes).toEqual([]); expect(f.submissions).toEqual([]);
    expect(bridge.queued("a")).toEqual([]);
    // Still owed: back on the held list, marked for its retry.
    expect(stateOf(f, id)).toBe("retained");
    expect(f.outbox.getById(id)!.tags).toContain("delivery:draft-eligible");
    f.hooks.settle = undefined;
    repo.deliveryDrains.end(rigId, "fixture-after-handback", jobs);
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(stateOf(f, id)).toBe("delivered");
    await f.transport.sweepHookBridge();
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.filter(s => s.includes("held, then handed back by the bridge"))).toHaveLength(1);
  });

  // #3991 r7: a retry already in the bridge was admitted by its pass. After that only a drain or a restore holds it, as the
  // bridge's own waiter would; the seat leaving draft-aware mode doesn't leave it in the bridge, untyped and off the held list.
  it("a held retry already in the bridge, when the seat leaves draft-aware mode and no waiter is live, is typed once by the fallback", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "held, then the seat left draft-aware", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    const repo = new QueueRepository(f.db, new EventBus(f.db), { transport: f.transport, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    repo.attachOutbox(f.outbox);
    let clock = Date.now();
    const bridge = new HookBridge(f.db, { now: () => clock, lease: (node, fn) => f.guard.exclusive(node, fn), drained: name => repo.deliveryDrains.holds(name) });
    (f.transport as unknown as { hookBridge: unknown }).hookBridge = bridge;
    bridge.setPreference("a", true, "human@test", "wake at turn boundaries");
    const { armId } = bridge.arm({ nodeId: "a", sessionName: "worker@test", generation: "g1", hookEvent: "SessionStart" });
    // The draft clears: the pass admits the retry, and it goes to the live bridge.
    f.bodies.a = "";
    expect(await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("done");
    expect(bridge.queued("a").map(row => row.outboxId)).toEqual([id]);
    // The person turns draft-aware delivery off. Its waiter goes, and past the bound the sweep types it.
    await f.guard.set("a", { mode: "off" }, "human@test", "leaving draft-aware");
    bridge.expired("a", "worker@test", armId);
    clock += HOOK_BRIDGE_LIVE_BOUND_MS;
    await f.transport.sweepHookBridge();
    expect(bridge.queued("a")).toEqual([]);
    expect(stateOf(f, id)).toBe("delivered");
    await f.transport.sweepHookBridge();
    await repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.filter(s => s.includes("held, then the seat left draft-aware"))).toHaveLength(1);
  });

  // #5722 on a draft-aware seat: a plain message the hook bridge handed back for typing, whose paste met a tmux server that
  // didn't answer at its buffer step, typed nothing. Its sender already has the bridge's receipt, so it's held for the
  // held-message pass, which types it once when tmux answers and the input is clear. Before, it was held with no retry.
  it("holds a handed-back message whose paste met a frozen tmux for the held-message pass, which delivers it once", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    let clock = Date.now();
    const bridge = new HookBridge(f.db, { now: () => clock, lease: (node, fn) => f.guard.exclusive(node, fn), drained: name => f.repo.deliveryDrains.holds(name) });
    (f.transport as unknown as { hookBridge: unknown }).hookBridge = bridge;
    bridge.setPreference("a", true, "human@test", "wake at turn boundaries");
    const { armId } = bridge.arm({ nodeId: "a", sessionName: "worker@test", generation: "g1", hookEvent: "SessionStart" });
    const queued = await f.transport.send("worker@test", "handed back, then tmux froze", { actorSession: "pm@test" });
    expect(queued.outcome).toBe("bridged");
    const id = queued.outboxIds![0]!;
    // Its waiter goes; past the bound the sweep hands it back for typing, and tmux doesn't answer at the paste's buffer step.
    bridge.expired("a", "worker@test", armId);
    clock += HOOK_BRIDGE_LIVE_BOUND_MS;
    f.hooks.load = () => {
      throw Object.assign(new Error("tmux did not answer this call, nor a quick check, so its client was ended after 10 s. The command may still run when tmux answers again."),
        { [TMUX_DEADLINE_MARK]: 10_000, [TMUX_NOT_ANSWERING_MARK]: { since: "2026-12-31T06:00:00.000Z", cause: "tmux did not answer within 5 s" } });
    };
    const [typed] = await f.transport.sweepHookBridge();
    expect(typed!.result).toMatchObject({ reason: "tmux_unavailable", sent: false, inputPhase: "not_reached", outcome: "retained" });
    expect(typed!.result.warning).toContain("tmux server didn't answer");
    expect(f.writes).toEqual([]);
    expect(stateOf(f, id)).toBe("retained");
    expect(f.outbox.getById(id)!.tags).toContain("delivery:draft-eligible");
    // tmux answers again: the pass delivers it once, and nothing types it again.
    f.hooks.load = undefined;
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(stateOf(f, id)).toBe("delivered");
    await f.transport.sweepHookBridge();
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.filter(s => s.includes("handed back, then tmux froze"))).toHaveLength(1);
  });

  // The same for a prompt or dialog: a plain message handed back for typing meets a permission prompt the agent reports, and
  // types nothing. It's held for the held-message pass, which types nothing while the prompt is open and types it once after
  // the prompt is gone. Before, it was held with no retry, so clearing the prompt didn't deliver it.
  it("holds a handed-back message refused at a prompt for the held-message pass, which delivers it once after the prompt is gone", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    let clock = Date.now();
    const bridge = new HookBridge(f.db, { now: () => clock, lease: (node, fn) => f.guard.exclusive(node, fn), drained: name => f.repo.deliveryDrains.holds(name) });
    (f.transport as unknown as { hookBridge: unknown }).hookBridge = bridge;
    bridge.setPreference("a", true, "human@test", "wake at turn boundaries");
    const { armId } = bridge.arm({ nodeId: "a", sessionName: "worker@test", generation: "g1", hookEvent: "SessionStart" });
    const queued = await f.transport.send("worker@test", "handed back at a prompt", { actorSession: "pm@test" });
    expect(queued.outcome).toBe("bridged");
    const id = queued.outboxIds![0]!;
    bridge.expired("a", "worker@test", armId);
    clock += HOOK_BRIDGE_LIVE_BOUND_MS;
    // The agent reports a permission prompt; the input box itself reads clear.
    let prompt = true;
    const transport = f.transport as unknown as { classifySendReadiness: (...args: unknown[]) => Promise<unknown> };
    const read = transport.classifySendReadiness.bind(f.transport);
    vi.spyOn(transport, "classifySendReadiness").mockImplementation(async (...args) => prompt
      ? { state: "needs_input", reason: "permission_prompt", evidenceSource: "runtime_hook", sampledAt: new Date().toISOString(), evidence: null }
      : read(...args));
    const [typed] = await f.transport.sweepHookBridge();
    expect(typed!.result).toMatchObject({ reason: "target_needs_input", sent: false, inputPhase: "not_reached", outcome: "retained" });
    expect(f.writes).toEqual([]);
    expect(stateOf(f, id)).toBe("retained");
    // While the prompt is open, neither the pass nor another sweep types it.
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    await f.transport.sweepHookBridge();
    expect(f.writes).toEqual([]);
    expect(stateOf(f, id)).toBe("retained");
    // The prompt is gone: the pass delivers it once, and nothing types it again.
    prompt = false;
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(stateOf(f, id)).toBe("delivered");
    await f.transport.sweepHookBridge();
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.filter(s => s.includes("handed back at a prompt"))).toHaveLength(1);
    expect(typed!.result.warning).toContain("the seat is at a prompt or dialog, so nothing was typed");
  });

  // #3991 r5: an activity read that fails is uncertainty, not a draft the guard saw, so it never stops the periodic offer.
  it("two failed activity reads on an unchanged pane don't stop the offers: once the reader recovers, the next offer delivers once", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const held = await f.transport.send("worker@test", "request held while the reader fails", { actorSession: "pm@test" });
    const id = held.outboxIds![0]!;
    f.bodies.a = "";
    let clock = Date.now();
    // The pane isn't written to again, as in the sitting-draft case above.
    const written = Math.floor(clock / 1000) - 60;
    const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20),
      readAllSessionWindows: async () => new Map([["worker@test", { activity: written, size: "80x24" }], ["sibling@test", { activity: written, size: "80x24" }]]) },
      () => new Date(clock));
    const passes = vi.spyOn(f.repo, "deliverDraftHeldMessagesOnIdle");
    attachDraftHeldReoffer(structural, f.repo, () => "idle", { now: () => clock });
    // tmux answers with a client row the guard can't read, so the activity read fails (client_activity_unavailable).
    let failing = true;
    f.hooks.clients = () => failing ? "unreadable client row\n" : `0|${nowSec() - 10}\n`;
    for (let i = 0; i < 3; i++) {
      await structural.pollAllRunningTmuxSeats(f.db);
      await Promise.all(passes.mock.results.map(r => r.value));
      clock += 4_500;
    }
    expect(passes).toHaveBeenCalledTimes(3);
    expect(await passes.mock.results[2]!.value).toBe("unknown");
    expect(stateOf(f, id)).toBe("retained");
    expect(f.writes).toEqual([]);
    // The reader recovers; nothing new is written to the pane and no new message arrives.
    failing = false;
    await structural.pollAllRunningTmuxSeats(f.db);
    await Promise.all(passes.mock.results.map(r => r.value));
    expect(stateOf(f, id)).toBe("delivered");
    for (let i = 0; i < 2; i++) { clock += 4_500; await structural.pollAllRunningTmuxSeats(f.db); }
    expect(f.submissions.filter(s => s.includes("request held while the reader fails"))).toHaveLength(1);
  });
});


// A handoff that arrives during a person's draft: the observations around their Enter can all land inside the guard's
// quiet window, after which an idle seat reports nothing new (the next report can be the agent's own idle notification,
// about a minute later). One burst is one try, and the seat-activity sweep gives each try one more offer after the window.
describe("draft-held queue wakes after the person's Enter", () => {
  const nowSec = () => Math.floor(Date.now() / 1000);
  const tries = (f: ReturnType<typeof fixture>, qitemId: string) =>
    f.repo.listTransitions(qitemId).map(t => t.transitionNote ?? "").filter(n => n.startsWith("wake-attempt:"));
  const heldWake = async (f: ReturnType<typeof fixture>) => {
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    return item.qitemId;
  };
  const sweepWiring = (f: ReturnType<typeof fixture>, clock: { at: number }) => {
    const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) }, () => new Date(clock.at));
    attachDraftHeldReoffer(structural, f.repo, () => "idle", { now: () => clock.at });
    return structural;
  };

  it("counts the observations around one Enter as one try", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    f.bodies.a = ""; f.hooks.clients = () => `0|${nowSec()}\n`;   // the person's Enter: their client was active this second
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // the agent's Stop
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // a pane change in the same moment
    expect(tries(f, id)).toEqual(["wake-attempt: 1/3 outcome=retained:draft_aware trigger=seat-idle"]);
    expect(f.writes).toEqual([]);
  });

  it("offers it once more from the sweep after the quiet window, with no new report, and it goes", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    f.bodies.a = ""; f.hooks.clients = () => `0|${nowSec()}\n`;
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");
    const clock = { at: Date.now() };
    const structural = sweepWiring(f, clock);
    const passes = vi.spyOn(f.repo, "retryDraftHeldWakesOnIdle");
    await structural.pollAllRunningTmuxSeats(f.db);   // inside the window: nothing offered
    expect(passes).not.toHaveBeenCalled();
    f.hooks.clients = () => `0|${nowSec() - 10}\n`; clock.at += 4_600;
    await structural.pollAllRunningTmuxSeats(f.db);
    await vi.waitFor(() => expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("delivered"));
    for (let i = 0; i < 3; i++) { clock.at += 4_600; await structural.pollAllRunningTmuxSeats(f.db); }
    expect(passes).toHaveBeenCalledTimes(1);
    expect(f.submissions.filter(s => s.includes(id))).toHaveLength(1);
  });

  it("gives a person who keeps typing one extra offer per try, not one per interval", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    // One clock for the sweep and the tries, as in the daemon.
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() - 60_000);
    try {
      await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // one idle report, still drafted
      const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) });
      attachDraftHeldReoffer(structural, f.repo, () => "idle");
      for (let i = 0; i < 5; i++) {
        vi.setSystemTime(Date.now() + 4_600);
        await structural.pollAllRunningTmuxSeats(f.db);
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    } finally { vi.useRealTimers(); }
    expect(tries(f, id)).toEqual([1, 2].map(n => `wake-attempt: ${n}/3 outcome=retained:draft_aware trigger=seat-idle`));
    expect(f.writes).toEqual([]);
  });
});


// Same-sender order across the routes and refusals around the draft-held pass: a hook bridge that has come live, a
// held message its retry has claimed, and a held message whose own paste is then refused.
describe("draft-held order across routes and refusals", () => {
  const order = (f: ReturnType<typeof fixture>, texts: string[]) =>
    f.submissions.map(s => texts.findIndex(t => s.includes(t))).filter(i => i >= 0);

  it("holds a sender's message behind its held one even when the hook bridge has come live, and the bridge gets them in order", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const a = await f.transport.send("worker@test", "request A", { actorSession: "pm@test" });
    expect(a.outcome).toBe("retained");
    f.bodies.a = "";
    const deposited: string[] = [];
    const bridge = { routes: () => true, live: () => true, queuedForTyping: () => [], unavailable: () => "off",
      handbackRefusal: () => null, wakeFenced: () => false, wakeApplicable: () => true,
      deposit: (_target: unknown, session: string, text: string, _opts: unknown, ids: string[]) => {
        deposited.push(text.includes("request A") ? "A" : text.includes("request B") ? "B" : "?");
        // HookBridge.deposit's own result: the bridge keeps custody until the seat's turn boundary hands it over.
        return { ok: true, sessionName: session, outcome: "bridged", sent: false, verified: false, inputPhase: "not_reached", outboxIds: ids };
      } };
    (f.transport as unknown as { hookBridge: unknown }).hookBridge = bridge;
    const b = await f.transport.send("worker@test", "request B", { actorSession: "pm@test" });
    expect(b).toMatchObject({ outcome: "retained", reason: DRAFT_HELD_BEHIND_EARLIER });
    expect(deposited).toEqual([]);
    const idA = a.outboxIds![0]!;
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(deposited).toEqual(["A"]);
    expect(f.outbox.getById(idA)!.deliveryState).toBe("sending");   // with the bridge, not yet handed over
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(deposited).toEqual(["A"]);   // B still waits behind A
    f.outbox.finalizeDelivery(idA, "delivered");   // the bridge hands A to the agent
    expect(f.outbox.getById(idA)!.deliveryState).toBe("delivered");
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(deposited).toEqual(["A", "B"]);
    expect(f.writes).toEqual([]);
  });

  it("holds a live send behind a held message its retry has claimed, and types it after", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const a = await f.transport.send("worker@test", "request A", { actorSession: "pm@test" });
    const idA = a.outboxIds![0]!;
    f.bodies.a = "";
    expect(f.outbox.reopenHeld(idA) && f.outbox.claimForDelivery(idA)).toBe(true);   // claimed, waiting for the lease
    const b = await f.transport.send("worker@test", "request B", { actorSession: "pm@test" });
    expect(b).toMatchObject({ outcome: "retained", reason: DRAFT_HELD_BEHIND_EARLIER });
    expect(f.submissions).toEqual([]);
    f.outbox.retainUnwritten(idA);   // that retry ended without writing
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(order(f, ["request A", "request B"])).toEqual([0, 1]);
  });

  it("stops owing a held message whose own paste is refused, and lets the sender's next message go", async () => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 }); f.bodies.a = "a person's draft";
    const a = await f.transport.send("worker@test", "tab\there", { actorSession: "pm@test", verify: false });
    const idA = a.outboxIds![0]!;
    const eligible = () => (JSON.parse((f.db.prepare("SELECT tags FROM outbox_entries WHERE outbox_id=?").get(idA) as { tags: string | null }).tags ?? "[]") as string[])
      .includes("delivery:draft-eligible");
    expect(a.outcome).toBe("retained"); expect(eligible()).toBe(true);   // held for the draft before its paste was read
    f.bodies.a = "";
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");   // its retry meets the paste refusal
    expect(f.outbox.getById(idA)!.deliveryState).toBe("retained"); expect(eligible()).toBe(false);
    const b = await f.transport.send("worker@test", "plain follow-up", { actorSession: "pm@test", verify: false });
    expect(b.outcome).not.toBe("retained");
    expect(f.submissions.some(s => s.includes("plain follow-up"))).toBe(true);
    expect(f.submissions.some(s => s.includes("tab"))).toBe(false);
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.some(s => s.includes("tab"))).toBe(false);
  });

  it("through the sweep's offers on an unchanged pane, a held follower goes once its earlier message's own paste is refused", async () => {
    const f = await codexDelivery("draft-aware", { width: 160, height: 45 }); f.bodies.a = "a person's draft";
    const nowSec = () => Math.floor(Date.now() / 1000);
    const eligible = (id: string) => (JSON.parse((f.db.prepare("SELECT tags FROM outbox_entries WHERE outbox_id=?").get(id) as { tags: string | null }).tags ?? "[]") as string[])
      .includes("delivery:draft-eligible");
    const a = await f.transport.send("worker@test", "tab\there", { actorSession: "pm@test", verify: false });
    const b = await f.transport.send("worker@test", "plain follow-up", { actorSession: "pm@test", verify: false });
    const [idA, idB] = [a.outboxIds![0]!, b.outboxIds![0]!];
    expect([a.outcome, b.outcome]).toEqual(["retained", "retained"]);   // both held while the person had a draft
    let clock = Date.now();
    const written = Math.floor(clock / 1000) - 60;   // the pane isn't written to again
    const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20),
      readAllSessionWindows: async () => new Map([["worker@test", { activity: written, size: "160x45" }]]) }, () => new Date(clock));
    const passes = vi.spyOn(f.repo, "deliverDraftHeldMessagesOnIdle");
    attachDraftHeldReoffer(structural, f.repo, () => "idle", { now: () => clock });
    const sweep = async () => { await structural.pollAllRunningTmuxSeats(f.db); await Promise.all(passes.mock.results.map(r => r.value)); };
    // The person clears the draft, active this second: the first offer meets the quiet window and holds A again.
    f.bodies.a = "";
    f.hooks.clients = () => `0|${nowSec()}\n`;
    await sweep();
    expect(passes).toHaveBeenCalledTimes(1);
    expect([idA, idB].map(id => f.outbox.getById(id)!.deliveryState)).toEqual(["retained", "retained"]);
    expect(eligible(idA)).toBe(true);
    // Past the quiet window, the next offer meets A's own paste refusal, which withdraws A; the same pass goes on to B.
    f.hooks.clients = () => `0|${nowSec() - 10}\n`;
    for (let i = 0; i < 4; i++) { clock += 4_500; await sweep(); }
    expect(f.outbox.getById(idB)!.deliveryState).toBe("delivered");
    expect(f.submissions.filter(s => s.includes("plain follow-up"))).toHaveLength(1);
    expect(f.outbox.getById(idA)!.deliveryState).toBe("retained"); expect(eligible(idA)).toBe(false);
    expect(f.submissions.some(s => s.includes("tab"))).toBe(false);
  });

  it("after a restart, a held message the hook bridge handed back for typing reads uncertain and holds nothing behind it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const a = await f.transport.send("worker@test", "request A", { actorSession: "pm@test" });
    const idA = a.outboxIds![0]!;
    const entry = f.outbox.getById(idA)!;
    // The real handback state: the bridge queues A, then hands it to a typed send, and the daemon stops before that send
    // writes its own receipt.
    const bridge = new HookBridge(f.db);
    expect(f.outbox.reopenHeld(idA)).toBe(true);
    expect(bridge.deposit(entry.guardBinding as never, "worker@test", entry.body, { actorSession: "pm@test" }, [idA])).toMatchObject({ outcome: "bridged" });
    expect(bridge.releaseForTyping(entry.guardBinding!.nodeId, "worker@test", idA, "typed fallback")).toBe(true);
    expect(f.db.prepare("SELECT delivery_state, guard_delivery FROM outbox_entries WHERE outbox_id=?").get(idA))
      .toEqual({ delivery_state: "sending", guard_delivery: null });
    f.guarded.recover();   // the daemon's next start
    expect(f.outbox.getById(idA)!.deliveryState).toBe("indeterminate");
    f.bodies.a = "";
    const b = await f.transport.send("worker@test", "request B", { actorSession: "pm@test" });
    expect(b.outcome).not.toBe("retained");
    expect(f.submissions.some(s => s.includes("request B"))).toBe(true);
    await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle");
    expect(f.submissions.some(s => s.includes("request A"))).toBe(false);   // never replayed
  });
});

// #4041 round 1: a person at the seat's own terminal moves the guard's quiet window with each key, an offer that couldn't
// try isn't spent, and a failed read after a pass is reported, not left as an unhandled rejection.
describe("draft-held queue wake offers: the terminal's quiet window, a paused offer and a failed re-read", () => {
  const sec = (ms: number) => Math.floor(ms / 1000);
  const settle = () => new Promise(resolve => setTimeout(resolve, 30));
  const tries = (f: ReturnType<typeof fixture>, qitemId: string) =>
    f.repo.listTransitions(qitemId).map(t => t.transitionNote ?? "").filter(n => n.startsWith("wake-attempt:"));
  const heldWake = async (f: ReturnType<typeof fixture>, sourceSession = "sender@test") => {
    const item = await f.repo.create({ sourceSession, destinationSession: "worker@test", body: "queued work" });
    await vi.waitFor(() => expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware"));
    return item.qitemId;
  };
  const sweep = (f: ReturnType<typeof fixture>) => {
    const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) });
    attachDraftHeldReoffer(structural, f.repo, () => "idle", { quietUntil: name => f.guard.inputQuietUntil(name) });
    return structural;
  };

  it("waits for the quiet window at the person's own terminal instead of trying inside it, then offers once and it goes", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() - 60_000);
    try {
      const t0 = Date.now();
      f.bodies.a = ""; f.hooks.clients = () => `0|${sec(t0)}\n`;   // the person's Enter at their terminal
      await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // the activity path's try, held by the window
      expect(tries(f, id)).toHaveLength(1);
      const structural = sweep(f);
      const passes = vi.spyOn(f.repo, "retryDraftHeldWakesOnIdle");
      // A key just before the offer's interval ends moves the window past it: the offer waits, with no try.
      const key = t0 + 4_600;
      vi.setSystemTime(key); f.hooks.clients = () => `0|${sec(key)}\n`;
      await structural.pollAllRunningTmuxSeats(f.db); await settle();
      vi.setSystemTime(key + 1_000);
      await structural.pollAllRunningTmuxSeats(f.db); await settle();
      expect(passes).not.toHaveBeenCalled();
      expect(tries(f, id)).toHaveLength(1);
      // The window ends: one offer, one try, and the wake goes.
      vi.setSystemTime(sec(key) * 1000 + 999 + 3_000 + 100);
      await structural.pollAllRunningTmuxSeats(f.db);
      await vi.waitFor(() => expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("delivered"));
      expect(passes).toHaveBeenCalledTimes(1);
    } finally { vi.useRealTimers(); }
    expect(f.submissions.filter(s => s.includes(id))).toHaveLength(1);
  });

  it("keeps the offer when a drain covers it, and the wake goes once the drain ends, with no new report", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    const drain = new RigDeliveryDrainStore(f.db), jobs = new WatchdogJobsRepository(f.db);
    const rigId = (f.db.prepare("SELECT rig_id FROM nodes WHERE id='a'").get() as { rig_id: string }).rig_id;
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() - 60_000);
    try {
      const t0 = Date.now();
      f.bodies.a = ""; f.hooks.clients = () => `0|${sec(t0)}\n`;
      await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");
      const structural = sweep(f);
      const passes = vi.spyOn(f.repo, "retryDraftHeldWakesOnIdle");
      drain.begin(rigId, { drainId: "fixture-offer", owner: "human@test", reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
      vi.setSystemTime(t0 + 4_600);
      await structural.pollAllRunningTmuxSeats(f.db); await settle();
      expect(passes).toHaveBeenCalledTimes(1);
      await expect(passes.mock.results[0]!.value).resolves.toBe("paused");
      expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("retained");
      drain.end(rigId, "fixture-offer", jobs);
      vi.setSystemTime(t0 + 9_200);
      await structural.pollAllRunningTmuxSeats(f.db);
      await vi.waitFor(() => expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("delivered"));
      expect(passes).toHaveBeenCalledTimes(2);
    } finally { vi.useRealTimers(); }
    expect(f.submissions.filter(s => s.includes(id))).toHaveLength(1);
  });

  /** Parks the row on a blocker row, then closes the blocker: the unpark's own wake goes to the seat. */
  const unpark = async (f: ReturnType<typeof fixture>, qitemId: string) => {
    const blocker = await f.repo.create({ sourceSession: "sender@test", destinationSession: "sibling@test", body: "blocker", nudge: false });
    f.repo.update({ qitemId, actorSession: "worker@test", state: "blocked", blockedOn: blocker.qitemId });
    f.repo.claim({ qitemId: blocker.qitemId, destinationSession: "sibling@test" });
    f.repo.update({ qitemId: blocker.qitemId, actorSession: "sibling@test", state: "done", closureReason: "no-follow-on" });
    void f.repo.drainPendingWakeIntents();
    const intent = () => f.db.prepare("SELECT outbox_id AS id, delivery_state AS state FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-blocker-%'")
      .get(qitemId) as { id: string; state: string } | undefined;
    await vi.waitFor(() => expect(intent()?.state).toBe("retained"));
    return intent()!.id;
  };

  // The ladder leaves a held wake of a row that wasn't handed off to the idle retry, so the retry has to find it whichever
  // intent holds it: here an unpark's, not the row's own.
  it("tries a held unpark wake, not only the row's own intent, and it goes once the draft is gone", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "parked work", nudge: false });
    const wake = await unpark(f, item.qitemId);
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("retained:draft_aware");
    f.bodies.a = "";
    await expect(f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle")).resolves.toBe("done");
    expect(f.outbox.getById(wake)!.deliveryState).toBe("delivered");
    expect(f.submissions.filter(s => s.includes(item.qitemId))).toHaveLength(1);
  });

  // A try from the row's earlier wake doesn't stand for a new hold that has had none: the offer is timed from the new hold.
  it("times a new hold from when it was held, not from a try of the row's earlier wake", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // a try of the first wake, held by the draft
    expect(tries(f, id)).toHaveLength(1);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() + 60_000);
    try {
      await unpark(f, id);   // a new wake of the same row, held, with no try of its own
      const heldAt = f.repo.getById(id)!.lastNudgeAttempt!;
      expect(f.repo.draftHeldWakeSeats()).toEqual([{ session: "worker@test", lastTry: heldAt }]);
    } finally { vi.useRealTimers(); }
  });

  // A drain that starts while an earlier row's delivery is under way covers the rest of the pass: no try is recorded for
  // a wake that wasn't sent, and the pass ends `paused`, so the offer is kept.
  it("stops the pass before a row a drain now covers: no try for it, and the offer is kept", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const first = await heldWake(f);
    // Another sender: one sender's held messages at a seat coalesce into its newest (#2430), which would leave one wake.
    const second = await heldWake(f, "pm@test");
    const drain = new RigDeliveryDrainStore(f.db), jobs = new WatchdogJobsRepository(f.db);
    const rigId = (f.db.prepare("SELECT rig_id FROM nodes WHERE id='a'").get() as { rig_id: string }).rig_id;
    f.bodies.a = "";
    let begun = false;
    const send = f.transport.send.bind(f.transport);
    vi.spyOn(f.transport, "send").mockImplementation(async (...args: Parameters<typeof f.transport.send>) => {
      if (!begun) {
        begun = true;   // the first row's send: a drain starts now
        drain.begin(rigId, { drainId: "fixture-mid-pass", owner: "human@test", reviewAt: new Date(Date.now() + 600_000).toISOString() }, jobs);
      }
      return send(...args);
    });
    await expect(f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle")).resolves.toBe("paused");
    expect(begun).toBe(true);
    expect(tries(f, second)).toEqual([]);
    expect(f.outbox.getById("wake-intent-" + second)!.deliveryState).toBe("retained");
    expect(f.outbox.getById("wake-intent-" + first)!.deliveryState).not.toBe("retained");   // the first row's wake was sent
  });

  // The seat's own idle report can record a try while the offer awaits the terminal's quiet read: that try keeps its own
  // interval and its one offer.
  it("leaves a try recorded during the offer's quiet read its own interval, and offers it once after", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable(); f.bodies.a = "draft";
    const id = await heldWake(f);
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(Date.now() - 60_000);
    try {
      const t0 = Date.now();
      await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle");   // try 1, held by the draft
      const structural = new SeatStructuralActivityService({ capturePaneContent: name => f.tmux.capturePaneContent(name, 20) });
      let raced = false;
      attachDraftHeldReoffer(structural, f.repo, () => "idle", { quietUntil: async () => {
        // The seat's own report, while the offer reads the quiet window: try 2, held by the draft.
        if (!raced) { raced = true; await f.repo.retryDraftHeldWakesOnIdle("worker@test", "idle"); }
        return null;
      } });
      vi.setSystemTime(t0 + 4_600);   // try 1's interval has passed: the sweep picks the seat
      const passes = vi.spyOn(f.repo, "retryDraftHeldWakesOnIdle");
      await structural.pollAllRunningTmuxSeats(f.db); await settle();
      expect(tries(f, id)).toHaveLength(2);
      expect(passes).toHaveBeenCalledTimes(1);   // the report's pass only: no offer inside try 2's interval
      f.bodies.a = "";   // the draft cleared, with no report
      vi.setSystemTime(t0 + 9_300);   // past try 2's interval
      await structural.pollAllRunningTmuxSeats(f.db);
      await vi.waitFor(() => expect(f.outbox.getById("wake-intent-" + id)!.deliveryState).toBe("delivered"));
    } finally { vi.useRealTimers(); }
    expect(f.submissions.filter(s => s.includes(id))).toHaveLength(1);
  });

  it("reports a failed read after a wake pass through onError, leaves no unhandled rejection, and keeps the seat eligible", async () => {
    const errors: unknown[] = [], unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);
    try {
      let at = Date.parse("2026-11-27T10:00:00.000Z");
      const lastTry = new Date(at - 10_000).toISOString();
      let failed = false;
      const deliverWakes = vi.fn(async () => "draft" as const);
      const offer = createDraftHeldReoffer({ heldSeats: () => [], deliver: async () => "done", paneActivity: () => undefined,
        // The first read after the first pass fails, however many reads came before it.
        heldWakeSeats: () => {
          if (!failed && deliverWakes.mock.calls.length === 1) { failed = true; throw new Error("database is locked"); }
          return [{ session: "worker@test", lastTry }];
        },
        deliverWakes, now: () => at, onError: error => { errors.push(error); } });
      offer(); await settle();
      expect(deliverWakes).toHaveBeenCalledTimes(1);
      expect(errors.map(e => (e as Error).message)).toEqual(["database is locked"]);
      at += 4_600; offer(); await settle();
      expect(deliverWakes).toHaveBeenCalledTimes(2);   // the error didn't mark the try offered
      at += 4_600; offer(); await settle();
      expect(deliverWakes).toHaveBeenCalledTimes(2);   // once read, the offer's try isn't offered again
      expect(unhandled).toEqual([]);
    } finally { process.off("unhandledRejection", onUnhandled); }
  });

  it("reports a failed re-read before the pass and still runs the seat's pass, every time it fails", async () => {
    const errors: unknown[] = [];
    let at = Date.parse("2026-11-27T10:00:00.000Z");
    const lastTry = new Date(at - 10_000).toISOString();
    let reads = 0;
    const deliverWakes = vi.fn(async () => "draft" as const);
    const offer = createDraftHeldReoffer({ heldSeats: () => [], deliver: async () => "done", paneActivity: () => undefined,
      // Each offer reads the seats for the sweep, again just before the pass, and after it: the one before the pass fails.
      heldWakeSeats: () => {
        if (++reads === 2) throw new Error("database is locked");
        return [{ session: "worker@test", lastTry }];
      },
      deliverWakes, now: () => at, onError: error => { errors.push(error); } });
    offer(); await settle();
    expect(deliverWakes).toHaveBeenCalledTimes(1);   // the failed read didn't postpone the pass
    expect(errors.map(e => (e as Error).message)).toEqual(["database is locked"]);
    reads = 0; at += 4_600; offer(); await settle();
    expect(deliverWakes).toHaveBeenCalledTimes(1);   // the try it made is offered once, as with a successful read
  });
});

// A wake's own paste can stay in its seat's input with the Enter withheld: when the Enter was due, the draft-aware guard
// found the input not holding only that paste (draft_input_changed). The guard now remembers that paste as its own, so a
// later delivery, or a bounded follow-up when nothing else arrives, submits it once the input shows exactly it; a paste it
// can't show is its own alone goes to someone who can look, never to the stuck seat. Nothing is typed over it, cleared,
// or submitted twice.
describe("a paste whose Enter the draft-aware guard withheld", () => {
  const multiLine = "first line\nsecond line\nlast line";
  const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");
  const nowSec = () => Math.floor(Date.now() / 1000);
  const keys = (f: ReturnType<typeof fixture>) => f.writes.filter(write => write.startsWith("keys:"));
  const receipt = (f: ReturnType<typeof fixture>, id: string) =>
    JSON.parse((f.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string }).guard_delivery);
  const heldMessages = async (f: ReturnType<typeof fixture>) =>
    await (await f.app.request("/api/seat/held-messages/worker@test")).json() as { inputHolds?: string };

  /** Claude draws a multi-line paste as its collapsed label, in a composer frame other than the one read before the paste
   *  (its width, here). `redraw`: notePasted's read records that label, but the read at the Enter catches a redraw, the
   *  cursor short of the label's end, so the guard can't show the input holds only its paste and withholds the Enter;
   *  later reads draw it whole. `late`: it draws the label only after notePasted's read, so none is recorded, and the guard
   *  can't tie the label to its paste, at the Enter or later. `whole`: the label, whole, at every read. */
  function collapsed(f: ReturnType<typeof fixture>, shape: "redraw" | "late" | "whole" = "redraw") {
    let reads = 0, redraw = shape === "redraw", redrawing = false;
    // The transport's wait between the paste and its Enter: the next read is the one at the Enter.
    f.hooks.sleep = ms => { if (ms === 200 && redraw && f.bodies.a?.includes("\n")) { redraw = false; redrawing = true; } };
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async name => {
      const body = f.bodies[f.guard.target(name).nodeId];
      if (body == null) return null;
      if (!body.includes("\n")) return frame(body);
      if (shape === "late" && reads++ === 0) return frame("");
      const snapshot = frame(`[Pasted text #1 +${body.split("\n").length - 1} lines]`);
      snapshot.cursor.width--;
      if (redrawing) { redrawing = false; snapshot.cursor.x--; }
      return snapshot;
    });
  }

  /** A queue row to the seat, and its wake delivered. */
  async function wake(f: ReturnType<typeof fixture>) {
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    await f.repo.deliverWakeForSuccessor(item.qitemId, "worker@test", true, "sender@test");
    return { item, id: `wake-intent-${item.qitemId}` };
  }

  /** The bounded follow-up as the daemon offers it, on a clock this test moves. `run` offers once and waits for its try. */
  function followUp(f: ReturnType<typeof fixture>) {
    const clock = { at: Date.now() };
    const tries = vi.fn((session: string) => f.repo.retryWithheldPaste(session));
    const offer = createDraftHeldReoffer({ heldSeats: () => [], deliver: async () => "done", paneActivity: () => undefined,
      withheldSeats: () => f.repo.withheldPasteSeats(), retryWithheld: tries, now: () => clock.at });
    const run = async (ms: number) => {
      clock.at += ms;
      const before = tries.mock.calls.length;
      offer();
      if (tries.mock.calls.length > before) await tries.mock.results.at(-1)!.value;
      await new Promise(resolve => setTimeout(resolve, 0));
    };
    return { run, tries };
  }

  const sweep = (f: ReturnType<typeof fixture>) => runStuckSweep({ db: f.db, queueRepo: f.repo, status: createStuckSweepStatus(),
    unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
  const findingsFor = (f: ReturnType<typeof fixture>, qitemId: string) => f.repo.list({ limit: 500 })
    .filter(row => (row.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG) && (row.tags ?? []).includes(`stuck-sweep:undelivered-wake:${qitemId}`))
    .map(row => f.repo.getById(row.qitemId)!);

  it("records the paste it withheld the Enter of, by its facts and never its text, and the next send submits it alone first", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const first = await f.send("withheld", multiLine, { verify: false });
    const id = first.outboxIds![0]!;
    // The refusal itself is as before: nothing more was pressed.
    expect(first).toMatchObject({ ok: false, sent: true, reason: "draft_input_changed", withheldPaste: { reason: "draft_input_changed",
      sha256: sha256(multiLine), bytes: Buffer.byteLength(multiLine), newlines: 2, recordedLabel: "[Pasted text #1 +2 lines]",
      reading: { state: "text", label: "[Pasted text #1 +2 lines]", cursorAtEnd: false, frameMatched: false, rows: 1 } } });
    expect(first.error).toContain("Enter was not sent");
    expect(first.error).toMatch(new RegExp(`The input holds OpenRig's unsubmitted message ${id} since \\d{4}-\\d\\d-\\d\\dT`));
    expect(keys(f)).toEqual([]);
    // The receipt keeps the facts, never the text, under the attempt id the send's delivery evidence carries.
    const saved = (f.db.prepare("SELECT guard_delivery FROM outbox_entries WHERE outbox_id=?").get(id) as { guard_delivery: string }).guard_delivery;
    expect(saved).not.toContain("second line");
    expect(JSON.parse(saved).withheldPaste).toEqual(first.withheldPaste);
    const evidence = JSON.parse((f.db.prepare("SELECT payload FROM events WHERE type='transport.delivery_evidence' ORDER BY rowid DESC LIMIT 1")
      .get() as { payload: string }).payload);
    expect(evidence).toMatchObject({ attemptId: first.withheldPaste!.attemptId, wireSha256: sha256(multiLine) });
    // The seat's held messages and its row in rig ps say what its input holds.
    const holds = (await heldMessages(f)).inputHolds;
    expect(holds).toBe(`input holds OpenRig's unsubmitted message ${id} since ${first.withheldPaste!.pastedAt}`);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toBe(holds);
    // The next send finds exactly the label recorded for its paste, with the cursor at the end, and submits it alone first.
    const next = await f.send("next", "next work", { verify: false });
    expect(next).toMatchObject({ ok: true, sent: true, ownPasteSubmitted: true });
    expect(f.submissions).toEqual([multiLine, "next work"]);
    expect(keys(f)).toHaveLength(2);
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted" });
    expect((await heldMessages(f)).inputHolds).toBeUndefined();
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toBeUndefined();
  });

  // A label first drawn after the paste could be a person's own paste of the same line count, made at the seat's terminal,
  // and tmux lists only the clients attached now: one that has since detached leaves no sign it was there.
  it.each(["no terminal client attached", "a writable client active after the paste, then detached"])(
    "never takes a label first drawn after the paste as its own, at the next send or a follow-up try: %s", async condition => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f, "late");
    const { item, id } = await wake(f);
    expect(receipt(f, id).withheldPaste).toMatchObject({ reason: "draft_input_changed", recordedLabel: null });
    const left = f.bodies.a;
    if (condition !== "no terminal client attached") {
      // Another sender's message, read while the client is active, is held; then the client detaches.
      f.hooks.clients = () => `0|${nowSec()}\n`;
      expect(await f.send("attached", "while attached", { verify: false, actorSession: "pm@test" })).toMatchObject({ sent: false, reason: "draft_input_busy" });
      f.hooks.clients = () => "";
    }
    const next = await f.send("next", "next work", { verify: false });
    expect(next).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(next.error).toContain("The seat has an unsubmitted input");
    expect(next.ownPasteSubmitted).toBeUndefined();
    const { run, tries } = followUp(f);
    await run(300_000);
    expect(tries).toHaveBeenCalledTimes(1);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ lastRead: { reading: "other" }, tries: 1 });
    expect(keys(f)).toEqual([]);
    // Once the follow-up is spent, the finding goes around the seat, to the row's creator.
    await run(300_000); await run(300_000);
    await sweep(f);
    const [finding, ...more] = findingsFor(f, item.qitemId);
    expect(more).toEqual([]);
    expect(finding!.destinationSession).toBe("sender@test");
    expect(finding!.body).toContain("Its input last read as input OpenRig can't show is only its message at ");
    expect(keys(f)).toEqual([]);
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe(left);
  });

  it("once the input reads empty with no Enter of OpenRig's, the row says the paste was cleared or submitted at the seat, which is unknown", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    const row = () => f.repo.getById(item.qitemId)!;
    expect(row().lastNudgeResult).toContain(`The input holds OpenRig's unsubmitted message ${id} since `);
    // Someone at the seat clears the input, or submits it there.
    f.bodies.a = "";
    const next = await f.send("next", "next work", { verify: false });
    expect(next).toMatchObject({ ok: true, sent: true });
    expect(next.ownPasteSubmitted).toBeUndefined();
    expect(f.submissions).toEqual(["next work"]);
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "clear" });
    expect(row().lastNudgeResult).toMatch(new RegExp(`^indeterminate:.*The input read empty at \\d{4}-[^ ]+: OpenRig's unsubmitted message ${id} `
      + "was cleared or submitted at the seat; which is unknown\\. It had been there since \\d{4}-"));
    expect(row().lastNudgeResult).not.toContain("input holds");
    expect((await heldMessages(f)).inputHolds).toBeUndefined();
  });

  it("at queue-only, where only OpenRig's own notices arrive and none types, the bounded follow-up submits the wake it left", async () => {
    const f = fixture(undefined, { runtime: "claude-code" });
    await f.guard.set("a", { mode: "queue-only" }, "human@test", "a person types here");
    collapsed(f);
    const { item, id } = await wake(f);
    const row = () => f.repo.getById(item.qitemId)!;
    expect(row().lastNudgeResult).toMatch(new RegExp(`^indeterminate:.*The input holds OpenRig's unsubmitted message ${id} since `));
    // OpenRig's own notice is held by the level: it never types, and it doesn't touch the paste either.
    expect(await f.send("notice", "OpenRig notice", { verify: false, openrigNotice: true }))
      .toMatchObject({ ok: true, outcome: "retained", sent: false, reason: "typing_guard_enabled" });
    expect(keys(f)).toEqual([]);
    const { run, tries } = followUp(f);
    await run(0);
    expect(tries).not.toHaveBeenCalled();   // not before the wake ladder's retry interval
    await run(300_000);
    expect(tries).toHaveBeenCalledTimes(1);
    expect(f.submissions).toHaveLength(1);
    expect(sha256(f.submissions[0]!)).toBe(receipt(f, id).withheldPaste.sha256);
    expect(f.bodies.a).toBe("");
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted" });
    expect(row().lastNudgeResult).toBe("delivered-ack-pending");
    // Nothing stands any more: no further try, and nothing is pressed again.
    await run(300_000); await run(300_000);
    expect(tries).toHaveBeenCalledTimes(1);
    expect(keys(f)).toHaveLength(1);
  });

  it("at queue-only, the follow-up never presses Enter for the paste of OpenRig's own notice", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    expect(await f.send("notice", multiLine, { verify: false, openrigNotice: true })).toMatchObject({ reason: "draft_input_changed" });
    await f.guard.set("a", { mode: "queue-only" }, "human@test", "a person types here");
    const { run, tries } = followUp(f);
    for (let i = 0; i < 4; i++) await run(300_000);
    expect(tries).toHaveBeenCalledTimes(4);
    expect(keys(f)).toEqual([]);
    expect(f.bodies.a).toBe(multiLine);
    // A try the level held isn't one of the follow-up's tries.
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ tries: 0 });
  });

  it("submits a wake whose row moved on while it sat in the input, and says it was superseded", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    // The seat read its queue and took the row while the wake's paste sat in its input.
    f.repo.claim({ qitemId: item.qitemId, destinationSession: "worker@test" });
    const next = await f.send("next", "next work", { verify: false });
    expect(next).toMatchObject({ ok: true, sent: true, ownPasteSubmitted: true });
    expect(next.warning).toContain(`That paste was queue wake ${id}, whose row had moved on: it was superseded.`);
    expect(f.submissions).toHaveLength(2);
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted", superseded: true });
    // Its row no longer records that the input holds it (a claimed row shows "claimed"; this is the recorded result).
    expect(f.repo.getById(item.qitemId)!.lastNudgeWireResult).toBe("delivered-ack-pending");
  });

  it("the follow-up submits a superseded wake too, and its result says so", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    f.repo.claim({ qitemId: item.qitemId, destinationSession: "worker@test" });
    expect(await f.transport.submitWithheldPaste("worker@test")).toMatchObject({ outcome: "submitted", superseded: true, outboxIds: [id] });
    expect(f.submissions).toHaveLength(1);
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted", superseded: true });
  });

  // A reroute with no wake leaves the row's result naming the paste at its old seat; what then happens to that paste
  // there doesn't tell the row's new seat anything.
  it.each(["submitted by the follow-up", "cleared"] as const)("a wake's paste %s at its old seat after its row was sent to another seat with no wake leaves the row's result as it was", async how => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    const before = f.repo.getById(item.qitemId)!.lastNudgeWireResult;
    expect(before).toContain(`The input holds OpenRig's unsubmitted message ${id} since `);
    f.repo.routeToFallback(item.qitemId, "sibling@test", "the worker can't take it");
    if (how === "cleared") {
      // Someone at the old seat clears its input, and the next delivery there reads it empty.
      f.bodies.a = "";
      expect(await f.send("next", "next work", { verify: false })).toMatchObject({ ok: true, sent: true });
      expect(receipt(f, id).withheldResolved).toMatchObject({ how: "clear" });
    } else {
      // The paste is still submitted where it was pasted, and said to be superseded.
      expect(await f.transport.submitWithheldPaste("worker@test")).toMatchObject({ outcome: "submitted", superseded: true, outboxIds: [id] });
      expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted", superseded: true });
    }
    const row = f.repo.getById(item.qitemId)!;
    expect(row.destinationSession).toBe("sibling@test");
    expect(row.lastNudgeWireResult).toBe(before);
  });

  // The row moves on after the wake's own paste, at the check just before its Enter: several rows reach a seat at once,
  // and it closes them in one turn while the last one's wake is being typed.
  it.each(["the next send", "the follow-up"])("a wake whose row moved on between its paste and its Enter is kept, named, and submitted once by %s, superseded", async path => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const id = `wake-intent-${item.qitemId}`;
    f.hooks.paste = () => { f.hooks.paste = undefined; f.repo.claim({ qitemId: item.qitemId, destinationSession: "worker@test" }); };
    await f.repo.deliverWakeForSuccessor(item.qitemId, "worker@test", true, "sender@test");
    const left = f.bodies.a;
    expect(left).toBeTruthy();
    expect(keys(f)).toEqual([]);
    // Its receipt says the text was written and its Enter withheld; it isn't filed as though nothing was written.
    expect(receipt(f, id).result).toMatchObject({ ok: false, sent: true, inputPhase: "written", reason: "draft_wake_superseded" });
    expect(f.outbox.getById(id)!.deliveryState).toBe("indeterminate");
    // Kept: the receipt names the paste, and the seat's surfaces say what its input holds.
    expect(receipt(f, id).withheldPaste).toMatchObject({ reason: "draft_wake_superseded", sha256: sha256(left!) });
    expect((await heldMessages(f)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toContain(id);
    if (path === "the next send") {
      const next = await f.send("next", "next work", { verify: false });
      expect(next).toMatchObject({ ok: true, sent: true, ownPasteSubmitted: true });
      expect(next.warning).toContain(`That paste was queue wake ${id}, whose row had moved on: it was superseded.`);
      expect(f.submissions).toEqual([left, "next work"]);
    } else {
      const { run, tries } = followUp(f);
      await run(300_000); await run(300_000);
      expect(tries).toHaveBeenCalledTimes(1);
      expect(f.submissions).toEqual([left]);
    }
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted", superseded: true });
    expect((await heldMessages(f)).inputHolds).toBeUndefined();
  });

  it.each([["mixed", "OpenRig's message beside other input"], ["other", "input OpenRig can't show is only its message"]] as const)(
    "never submits or clears %s input, and once the follow-up is spent the finding goes to the row's creator", async (shown, words) => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    // A person types after the paste, before its Enter.
    f.hooks.sleep = ms => { if (ms === 200 && f.bodies.a) f.bodies.a += " and a person's own words"; };
    const { item, id } = await wake(f);
    f.hooks.sleep = undefined;
    expect(receipt(f, id).withheldPaste).toMatchObject({ reason: "draft_input_changed" });
    // "other": then the person replaces the whole input with their own.
    if (shown === "other") f.bodies.a = "a person's own message";
    const left = f.bodies.a;
    const { run, tries } = followUp(f);
    await run(300_000);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ lastRead: { reading: shown }, tries: 1 });
    // While the follow-up still has tries, nothing is filed.
    await sweep(f);
    expect(findingsFor(f, item.qitemId)).toEqual([]);
    await run(300_000); await run(300_000); await run(300_000);
    expect(tries).toHaveBeenCalledTimes(3);
    expect(keys(f)).toEqual([]);
    expect(f.bodies.a).toBe(left);
    // The follow-up is spent: the couldn't-wake finding goes around the stuck seat, to the row's creator, with the ids.
    await sweep(f);
    const [finding, ...more] = findingsFor(f, item.qitemId);
    expect(more).toEqual([]);
    expect(finding!.destinationSession).toBe("sender@test");
    expect(finding!.body).toContain(`OpenRig pasted wake ${id} (attempt ${receipt(f, id).withheldPaste.attemptId}, `);
    expect(finding!.body).toContain(`Its input last read as ${words} at `);
    expect(finding!.body).toContain("rig capture worker@test");
    expect(finding!.body).toContain("otherwise leave the person's text alone");
    expect(finding!.body).toContain("so this finding goes to sender@test, the row's creator");
    expect(keys(f)).toEqual([]);
    expect(f.bodies.a).toBe(left);
  });

  it("after a daemon restart, the paste it can no longer show is its own gets no Enter, stays named, and its finding goes around the seat", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    expect(f.transport.withheldPasteRecord("worker@test")).not.toBeNull();
    // The daemon restarts: the guard's record of the paste is gone, and the paste is still in the seat's input.
    const reopened = fixture(f.db.serialize());
    reopened.bodies.a = f.bodies.a;
    collapsed(reopened, "whole");
    expect(reopened.transport.withheldPasteRecord("worker@test")).toBeNull();
    // Startup recovery tries the wake again: the input isn't clear, so nothing is pasted and nothing is pressed.
    reopened.repo.reconcileAbandonedWakeIntents();
    await reopened.repo.drainPendingWakeIntents();
    expect(reopened.writes).toEqual([]);
    const later = await reopened.send("later", "later work", { verify: false });
    expect(later).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(reopened.repo.withheldPasteSeats()).toEqual([]);
    expect(reopened.writes).toEqual([]);
    expect(reopened.bodies.a).toBe(f.bodies.a);
    // Its receipt still names it.
    expect((await heldMessages(reopened)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    // Past the follow-up's span, the finding goes to the row's creator and says OpenRig can't show the paste is its own.
    reopened.db.prepare("UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,'$.withheldPaste.pastedAt',?) WHERE outbox_id=?")
      .run(new Date(Date.now() - 20 * 60_000).toISOString(), id);
    await sweep(reopened);
    const [finding] = findingsFor(reopened, item.qitemId);
    expect(finding!.destinationSession).toBe("sender@test");
    expect(finding!.body).toContain(`OpenRig pasted wake ${id} `);
    expect(finding!.body).toContain("OpenRig no longer holds its record of the paste (a daemon restart forgets it)");
    expect(finding!.body).toContain(`been held behind it since, before any paste (${id}, ${later.outboxIds![0]})`);
    expect(reopened.writes).toEqual([]);
  });

  it("submits it once: an Enter the seat didn't take is pressed again only on the next try, while the paste is still there", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    expect(await f.send("withheld", multiLine, { verify: false })).toMatchObject({ reason: "draft_input_changed" });
    // The first Enter the follow-up presses doesn't reach the seat.
    const adapter = f.tmux as unknown as { sendKeysUnchecked(pane: string, keys: string[]): Promise<{ ok: boolean }> };
    const send = adapter.sendKeysUnchecked.bind(f.tmux);
    let lost = 1;
    vi.spyOn(adapter, "sendKeysUnchecked").mockImplementation(async (pane, keys) => {
      if (lost-- > 0) { f.writes.push("keys:lost"); return { ok: true }; }
      return send(pane, keys);
    });
    const { run, tries } = followUp(f);
    await run(300_000);
    expect(f.submissions).toEqual([]);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ tries: 1, lastRead: { reading: "own" } });
    await run(300_000);
    expect(f.submissions).toEqual([multiLine]);
    expect(keys(f)).toHaveLength(2);
    // Taken: nothing stands, and neither the follow-up nor the next send presses Enter on it again.
    await run(300_000);
    expect(tries).toHaveBeenCalledTimes(2);
    expect(await f.send("next", "next work", { verify: false })).toMatchObject({ ok: true, sent: true });
    expect(f.submissions).toEqual([multiLine, "next work"]);
    expect(keys(f)).toHaveLength(3);
  });

  /** Each Enter goes through as the fixture's own (`lose`: the first `lose` of them don't reach the seat; `fail`: the
   *  first `fail` report a failure and don't reach it; `onEnter` runs at each); once one has gone, `unreadable` makes
   *  every later read of the input fail (a number: only that many of the composer's): the composer's, and with `pane`
   *  the pane's too. */
  function afterEnter(f: ReturnType<typeof fixture>, opts: { lose?: number; fail?: number; onEnter?: () => void; unreadable?: boolean | number; pane?: boolean }) {
    const adapter = f.tmux as unknown as { sendKeysUnchecked(pane: string, keys: string[]): Promise<{ ok: boolean }> };
    const send = adapter.sendKeysUnchecked.bind(f.tmux);
    let lose = opts.lose ?? 0, fail = opts.fail ?? 0, entered = false;
    vi.spyOn(adapter, "sendKeysUnchecked").mockImplementation(async (pane, keys) => {
      if (keys.includes("Enter")) { entered = true; opts.onEnter?.(); }
      if (keys.includes("Enter") && fail-- > 0) { f.writes.push("keys:failed"); return { ok: false }; }
      if (keys.includes("Enter") && lose-- > 0) { f.writes.push("keys:lost"); return { ok: true }; }
      return send(pane, keys);
    });
    if (!opts.unreadable) return;
    let unread = opts.unreadable === true ? Infinity : opts.unreadable;
    const composer = vi.mocked(f.tmux.captureComposerSnapshot).getMockImplementation()!;
    vi.mocked(f.tmux.captureComposerSnapshot).mockImplementation(async (...args) => entered && unread-- > 0 ? null : composer(...args));
    if (!opts.pane) return;
    const pane = vi.mocked(f.tmux.capturePaneContent).getMockImplementation()!;
    vi.mocked(f.tmux.capturePaneContent).mockImplementation(async (...args) => entered ? null : pane(...args));
  }

  it("names the paste only for the occupant and pane it was made for: a handover's successor in the same pane isn't told its input holds it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const id = (await f.send("withheld", multiLine, { verify: false })).outboxIds![0]!;
    expect((await heldMessages(f)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toContain(id);
    // A handover puts a new occupant in the same seat and pane, with an input of its own.
    f.db.prepare("INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('ga2','a',2,'g9','fresh')").run();
    expect((await heldMessages(f)).inputHolds).toBeUndefined();
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toBeUndefined();
    expect(f.repo.withheldPasteFinding("worker@test")).toBeNull();
  });

  it("a wake recorded before another send but pasted after it is still named while it stands", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const item = await f.repo.create({ sourceSession: "sender@test", destinationSession: "worker@test", body: "queued work", nudge: false });
    f.repo.stageWakeIntent(item.qitemId, "sender@test", "worker@test", null, true);
    const id = `wake-intent-${item.qitemId}`;
    // Another send reaches the seat while the wake waits (a wake window defers it), then the wake's paste goes in.
    expect(await f.send("between", "between work", { verify: false })).toMatchObject({ ok: true, sent: true });
    await f.repo.deliverWakeForSuccessor(item.qitemId, "worker@test", true, "sender@test");
    expect(receipt(f, id).withheldPaste).toMatchObject({ reason: "draft_input_changed" });
    expect((await heldMessages(f)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    expect(f.repo.withheldPasteFinding("worker@test")?.standing.outboxId).toBe(id);
  });

  it("a send recorded before a wake's paste but settled after it leaves the paste named, and a wake that couldn't wake", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    // An earlier send is recorded and typed; then a wake's paste goes in, and its Enter is withheld.
    const earlier = await f.send("earlier", "earlier work", { verify: false });
    expect(earlier).toMatchObject({ ok: true, sent: true });
    const earlierId = earlier.outboxIds![0]!;
    await new Promise(resolve => setTimeout(resolve, 5));
    const { item, id } = await wake(f);
    const since = receipt(f, id).withheldPaste.pastedAt as string;
    // The earlier send settles only now: its delivered time is after the paste, though its input went in before it.
    f.db.prepare("UPDATE outbox_entries SET delivered_at=? WHERE outbox_id=?").run(new Date(Date.parse(since) + 1000).toISOString(), earlierId);
    expect(f.outbox.getById(earlierId)!.deliveryState).toBe("delivered");
    expect(f.outbox.getById(earlierId)!.tsDispatched < since).toBe(true);
    expect((await heldMessages(f)).inputHolds).toBe(`input holds OpenRig's unsubmitted message ${id} since ${since}`);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toBe(`input holds OpenRig's unsubmitted message ${id} since ${since}`);
    expect(f.repo.withheldPasteFinding("worker@test")?.standing.outboxId).toBe(id);
    // Past the follow-up's span, it's still a wake that couldn't wake, for the stuck sweep's finding.
    expect(f.repo.withheldWakeStuck(f.repo.getById(item.qitemId)!, Date.now() + 24 * 60 * 60_000)).toBe(true);
  });

  it("a message the seat's level now holds stays held with its sender's later ones, and another sender's admitted message still goes", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    f.bodies.a = "a person's draft";
    const routine = await f.transport.send("worker@test", "routine from pm", { actorSession: "pm@test", verify: false });
    const pmUrgent = await f.transport.send("worker@test", "urgent from pm", { actorSession: "pm@test", verify: false, urgent: { by: "pm@test" } });
    const qaUrgent = await f.transport.send("worker@test", "urgent from qa", { actorSession: "qa@test", verify: false, urgent: { by: "qa@test" } });
    for (const held of [routine, pmUrgent, qaUrgent]) expect(held).toMatchObject({ outcome: "retained", sent: false });
    await f.guard.set("a", { mode: "urgent-only" }, "human@test", "only urgent messages now");
    f.bodies.a = "";
    // The routine message waits for the level, and pm's later one waits behind it; qa's urgent one is typed.
    expect(await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("paused");
    expect([routine, pmUrgent, qaUrgent].map(r => f.outbox.getById(r.outboxIds![0]!)!.deliveryState)).toEqual(["retained", "retained", "delivered"]);
    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).toContain("urgent from qa");
  });

  it.each(["restore", "drain"])("a %s that begins while the follow-up's try waits for the seat's lease pauses it, with no Enter", async control => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    expect(await f.send("withheld", multiLine, { verify: false })).toMatchObject({ reason: "draft_input_changed" });
    let restorePending = false;
    const repo = new QueueRepository(f.db, new EventBus(f.db), { transport: f.transport,
      hasPendingPostCompactStage: () => restorePending, loadHumanRegistry: () => ({ ok: true, entities: [], warnings: [] }) });
    repo.attachOutbox(f.outbox);
    const drain = new RigDeliveryDrainStore(f.db), jobs = new WatchdogJobsRepository(f.db);
    // Another operation holds the seat's lease, so the try waits for it; the restore or drain begins meanwhile.
    const gate = signal(), holding = signal();
    const holder = f.guard.operation("worker@test", async () => { holding.release(); await gate.ready; });
    await holding.ready;
    const tried = repo.retryWithheldPaste("worker@test");
    if (control === "restore") restorePending = true;
    else drain.begin("rig", { drainId: "fixture-follow-up", owner: "human@test", reviewAt: new Date(Date.now() + 60_000).toISOString() }, jobs);
    gate.release(); await holder;
    expect(await tried).toBe("paused");
    expect(keys(f)).toEqual([]);
    expect(f.bodies.a).toBe(multiLine);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ tries: 0 });
  });

  it("at queue-only, a later agent's send doesn't submit OpenRig's own notice left in the input: it's held, as for any draft", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    expect(await f.send("notice", multiLine, { verify: false, openrigNotice: true })).toMatchObject({ reason: "draft_input_changed" });
    await f.guard.set("a", { mode: "queue-only" }, "human@test", "a person types here");
    const next = await f.send("next", "next work", { verify: false });
    expect(next).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(next.ownPasteSubmitted).toBeUndefined();
    expect(keys(f)).toEqual([]);
    expect(f.bodies.a).toBe(multiLine);
    expect(f.transport.withheldPasteRecord("worker@test")).not.toBeNull();
  });

  it("an Enter on its own earlier paste whose next read fails isn't called submitted", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const id = (await f.send("withheld", multiLine, { verify: false })).outboxIds![0]!;
    afterEnter(f, { unreadable: true });
    const next = await f.send("next", "next work", { verify: false });
    expect(keys(f)).toHaveLength(1);
    expect(next.ownPasteSubmitted).toBeUndefined();
    expect(next.warning).toContain("didn't then read empty, so whether the seat took it is unconfirmed");
    expect(receipt(f, id).withheldResolved).toBeUndefined();
  });

  it("the follow-up's Enter whose result can't be read stays pressed: not submitted, and the row isn't told the seat took it", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    afterEnter(f, { unreadable: true, pane: true });
    expect(await f.transport.submitWithheldPaste("worker@test")).toMatchObject({ outcome: "pressed", outboxIds: [id] });
    expect(keys(f)).toHaveLength(1);
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toMatch(/^indeterminate:/);
    // The receipt keeps when OpenRig pressed Enter on it, as the guard's record does.
    const record = f.transport.withheldPasteRecord("worker@test")!;
    expect(record).toMatchObject({ disowned: true, pressedAt: expect.any(String) });
    expect(receipt(f, id).withheldPaste.pressedAt).toBe(record.pressedAt);
  });

  it("the follow-up's Enter that didn't take stays OpenRig's for the next try when a box it can't tie to the paste isn't an empty one", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { id } = await wake(f);
    // The Enter doesn't reach the seat; a terminal client was active since the paste, so the confirmation's own look reads
    // "other" on a seat whose hooks don't report.
    afterEnter(f, { lose: 1 });
    f.hooks.clients = () => `0|${nowSec()}\n`;
    const left = f.bodies.a;
    expect(await f.transport.submitWithheldPaste("worker@test")).toMatchObject({ outcome: "pressed" });
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ lastRead: { reading: "own" }, tries: 1 });
    // The input still showed exactly the paste after the Enter, so the seat didn't take it: no Enter is recorded on it.
    expect(receipt(f, id).withheldPaste.pressedAt).toBeUndefined();
    expect(f.bodies.a).toBe(left);
    expect(f.submissions).toEqual([]);
  });

  it("the follow-up's Enter that tmux reports failed gives up its Enter authority, but the paste stays named while it may still be there", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { id } = await wake(f);
    afterEnter(f, { fail: 1 });
    expect((await f.transport.submitWithheldPaste("worker@test")).outcome).not.toBe("submitted");
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect((await heldMessages(f)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ disowned: true });
    // The key may or may not have gone in: the record and the receipt keep when it was tried, apart from an Enter that went in.
    const record = f.transport.withheldPasteRecord("worker@test")!;
    expect(record.enterFailedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(record.pressedAt).toBeUndefined();
    expect(receipt(f, id).withheldPaste.enterFailedAt).toBe(record.enterFailedAt);
    expect(receipt(f, id).withheldPaste.pressedAt).toBeUndefined();
    // No Enter authority: the follow-up offers it no more tries, and the next send doesn't press it.
    expect(f.repo.withheldPasteSeats()).toEqual([]);
    expect(await f.send("next", "next work", { verify: false })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(f.submissions).toEqual([]);
  });

  it("an Enter on its own earlier paste whose next read fails keeps it named with no second Enter, until the input reads empty", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    const left = f.bodies.a;
    // The next send presses Enter on the paste; the seat doesn't take it, and the read right after the Enter fails.
    afterEnter(f, { lose: 1, unreadable: 1 });
    const next = await f.send("next", "next work", { verify: false });
    expect(keys(f)).toEqual(["keys:lost"]);
    expect(next.ownPasteSubmitted).toBeUndefined();
    // It still stands: the receipt isn't settled, and the seat's surfaces and the stuck sweep's finding name it.
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect((await heldMessages(f)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toContain(id);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ disowned: true, lastRead: { reading: "unreadable" } });
    const finding = f.repo.withheldPasteFinding("worker@test");
    expect(finding).toMatchObject({ live: true, standing: { outboxId: id } });
    expect(finding!.text).toContain(" but couldn't see whether the seat took it, so it won't press Enter on it again.");
    expect(finding!.text).not.toContain("OpenRig submitted nothing");
    expect(next.warning).toContain("whether the seat took it is unconfirmed. OpenRig won't press Enter on it again");
    // Past the follow-up's span, it's a wake that couldn't wake, for the stuck sweep's finding.
    expect(f.repo.withheldWakeStuck(f.repo.getById(item.qitemId)!, Date.now() + 24 * 60 * 60_000)).toBe(true);
    // No second Enter: the input shows exactly the paste again, and neither a later send nor the follow-up presses it.
    expect(f.bodies.a).toBe(left);
    expect(await f.send("again", "more work", { verify: false, actorSession: "pm@test" })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(f.repo.withheldPasteSeats()).toEqual([]);
    expect(await f.repo.retryWithheldPaste("worker@test")).toBe("done");
    expect(keys(f)).toEqual(["keys:lost"]);
    expect(f.submissions).toEqual([]);
    // The input reads empty (cleared or submitted at the seat): it stops standing, as cleared.
    f.bodies.a = "";
    expect(await f.send("later", "later work", { verify: false, actorSession: "qa@test" })).toMatchObject({ ok: true, sent: true });
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "clear" });
    expect((await heldMessages(f)).inputHolds).toBeUndefined();
    expect(f.transport.withheldPasteRecord("worker@test")).toBeNull();
  });

  it("an Enter on its own earlier paste that then shows beside a person's input keeps it named, with no second Enter", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    // A person types after the wake's paste, before its Enter, so the Enter is withheld; then they delete what they typed.
    const words = " and a person's own words";
    f.hooks.sleep = ms => { if (ms === 200 && f.bodies.a) f.bodies.a += words; };
    const { item, id } = await wake(f);
    f.hooks.sleep = undefined;
    expect(receipt(f, id).withheldPaste).toMatchObject({ reason: "draft_input_changed" });
    const left = f.bodies.a!.slice(0, -words.length);
    f.bodies.a = left;
    // The next send presses Enter on the paste; the seat doesn't take it, and the person types again meanwhile.
    afterEnter(f, { lose: 1, onEnter: () => { f.bodies.a = left + words; } });
    const next = await f.send("next", "next work", { verify: false });
    expect(keys(f)).toEqual(["keys:lost"]);
    expect(next).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect((await heldMessages(f)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    expect(getNodeInventoryEntry(f.db, "rig", "a")?.inputHolds).toContain(id);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ disowned: true, lastRead: { reading: "mixed" } });
    expect(f.repo.withheldPasteFinding("worker@test")?.text).toContain("Its input last read as OpenRig's message beside other input at ");
    expect(f.repo.withheldWakeStuck(f.repo.getById(item.qitemId)!, Date.now() + 24 * 60 * 60_000)).toBe(true);
    // No second Enter, even once the person deletes their words again and the input shows exactly the paste.
    f.bodies.a = left;
    expect(await f.send("again", "more work", { verify: false, actorSession: "pm@test" })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(f.repo.withheldPasteSeats()).toEqual([]);
    expect(await f.repo.retryWithheldPaste("worker@test")).toBe("done");
    expect(keys(f)).toEqual(["keys:lost"]);
    expect(f.submissions).toEqual([]);
    expect(f.bodies.a).toBe(left);
  });

  it("an Enter on its own earlier paste whose next read is refused for a person's input through OpenRig keeps it named, with no second Enter", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    // The next send presses Enter on the paste, which the seat doesn't take, and a person's input comes through OpenRig
    // before the guard reads the input again.
    afterEnter(f, { lose: 1, onEnter: () => { void f.guard.humanInput("worker@test", async () => {}); } });
    const next = await f.send("next", "next work", { verify: false });
    expect(keys(f)).toEqual(["keys:lost"]);
    expect(next).toMatchObject({ reason: "draft_input_changed" });
    expect(f.transport.withheldPasteRecord("worker@test")?.disowned).toBe(true);
    expect(f.transport.withheldPasteRecord("worker@test")?.lastRead?.reading).toBe("unreadable");
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect(f.repo.withheldPasteFinding("worker@test")).toMatchObject({ live: true, standing: { outboxId: id } });
    expect(f.repo.withheldWakeStuck(f.repo.getById(item.qitemId)!, Date.now() + 24 * 60 * 60_000)).toBe(true);
    expect(await f.send("again", "more work", { verify: false, actorSession: "pm@test" })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(f.repo.withheldPasteSeats()).toEqual([]);
    expect(keys(f)).toEqual(["keys:lost"]);
    expect(f.submissions).toEqual([]);
  });

  it("after a daemon restart, OpenRig's Enter on the paste whose result it didn't see is still said, and allows no Enter", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    // The next send presses Enter on the paste; the seat doesn't take it, and the read right after the Enter fails.
    afterEnter(f, { lose: 1, unreadable: 1 });
    await f.send("next", "next work", { verify: false });
    expect(keys(f)).toEqual(["keys:lost"]);
    const pressedAt = f.transport.withheldPasteRecord("worker@test")!.pressedAt!;
    expect(pressedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    // The receipt keeps when, and the paste isn't settled.
    expect(receipt(f, id).withheldPaste.pressedAt).toBe(pressedAt);
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    // The daemon restarts: the guard's record of the paste is gone, and the paste is still in the seat's input.
    const reopened = fixture(f.db.serialize());
    reopened.bodies.a = f.bodies.a;
    collapsed(reopened, "whole");
    expect(reopened.transport.withheldPasteRecord("worker@test")).toBeNull();
    // Startup recovery tries the wake again, and a later send comes: both are held, and nothing is pasted or pressed.
    reopened.repo.reconcileAbandonedWakeIntents();
    await reopened.repo.drainPendingWakeIntents();
    expect(await reopened.send("later", "later work", { verify: false, actorSession: "pm@test" })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(reopened.repo.withheldPasteSeats()).toEqual([]);
    expect(await reopened.repo.retryWithheldPaste("worker@test")).toBe("done");
    expect(reopened.writes).toEqual([]);
    expect(reopened.bodies.a).toBe(f.bodies.a);
    // The wake's own retry rewrote its receipt and kept the time; the paste is still unsettled and named.
    expect(receipt(reopened, id).withheldPaste.pressedAt).toBe(pressedAt);
    expect(receipt(reopened, id).withheldResolved).toBeUndefined();
    expect((await heldMessages(reopened)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    // The finding says OpenRig pressed Enter and couldn't see the result, never that it submitted nothing.
    const finding = reopened.repo.withheldPasteFinding("worker@test");
    expect(finding).toMatchObject({ live: false, standing: { outboxId: id } });
    expect(finding!.standing.heldBehind).toContain(id);
    expect(finding!.text).toContain(`OpenRig pressed Enter on it at ${pressedAt} but couldn't see whether the seat took it, so it won't press Enter on it again.`);
    expect(finding!.text).not.toContain("OpenRig submitted nothing");
    // So does the stuck sweep's couldn't-wake finding, once the follow-up's span has passed.
    reopened.db.prepare("UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,'$.withheldPaste.pastedAt',?) WHERE outbox_id=?")
      .run(new Date(Date.now() - 20 * 60_000).toISOString(), id);
    await sweep(reopened);
    const [filed, ...more] = findingsFor(reopened, item.qitemId);
    expect(more).toEqual([]);
    expect(filed!.destinationSession).toBe("sender@test");
    expect(filed!.body).toContain(`OpenRig pressed Enter on it at ${pressedAt} but couldn't see whether the seat took it`);
    expect(filed!.body).not.toContain("OpenRig submitted nothing");
    expect(reopened.writes).toEqual([]);
  });

  it("an Enter key on the paste that reports a failure is said to maybe have gone in, before and after a restart, and allows no Enter", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    // A refusal at the key's own checks (a drain that begins right before it, at the third read of the follow-up's
    // condition) sends no key: nothing was submitted, and the finding still says so.
    let reads = 0;
    expect(await f.transport.submitWithheldPaste("worker@test", () => ++reads < 3)).toMatchObject({ outcome: "paused" });
    expect(reads).toBe(3);
    expect(keys(f)).toEqual([]);
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ disowned: false });
    expect(f.transport.withheldPasteRecord("worker@test")!.enterFailedAt).toBeUndefined();
    expect(receipt(f, id).withheldPaste.enterFailedAt).toBeUndefined();
    expect(f.repo.withheldPasteFinding("worker@test")!.text).toContain("OpenRig submitted nothing and deleted nothing.");
    // The next send's Enter on the paste reports a failure: it may or may not have gone in.
    afterEnter(f, { fail: 1 });
    expect(await f.send("next", "next work", { verify: false })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(keys(f)).toEqual(["keys:failed"]);
    const record = f.transport.withheldPasteRecord("worker@test")!;
    expect(record).toMatchObject({ disowned: true });
    const failedAt = record.enterFailedAt!;
    expect(failedAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(record.pressedAt).toBeUndefined();
    // The receipt keeps when, in its own field, and the paste isn't settled.
    expect(receipt(f, id).withheldPaste.enterFailedAt).toBe(failedAt);
    expect(receipt(f, id).withheldPaste.pressedAt).toBeUndefined();
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    const said = `OpenRig's Enter on it at ${failedAt} reported a failure, so it may or may not have gone in; it won't press Enter on it again. OpenRig deleted nothing.`;
    const live = f.repo.withheldPasteFinding("worker@test");
    expect(live).toMatchObject({ live: true, standing: { outboxId: id } });
    expect(live!.text).toContain(said);
    expect(live!.text).not.toContain("OpenRig submitted nothing");
    expect(live!.text).not.toContain("couldn't see whether the seat took it");
    // No Enter on it again: not from the follow-up, nor from a later send.
    expect(f.repo.withheldPasteSeats()).toEqual([]);
    expect(await f.repo.retryWithheldPaste("worker@test")).toBe("done");
    expect(await f.send("again", "more work", { verify: false, actorSession: "pm@test" })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(keys(f)).toEqual(["keys:failed"]);
    expect(f.submissions).toEqual([]);
    // The daemon restarts: the guard's record of the paste is gone, and the paste is still in the seat's input.
    const reopened = fixture(f.db.serialize());
    reopened.bodies.a = f.bodies.a;
    collapsed(reopened, "whole");
    expect(reopened.transport.withheldPasteRecord("worker@test")).toBeNull();
    // Startup recovery tries the wake again, and a later send comes: both are held, and nothing is pasted or pressed.
    reopened.repo.reconcileAbandonedWakeIntents();
    await reopened.repo.drainPendingWakeIntents();
    expect(await reopened.send("later", "later work", { verify: false, actorSession: "qa@test" })).toMatchObject({ outcome: "retained", reason: "draft_input_busy" });
    expect(reopened.repo.withheldPasteSeats()).toEqual([]);
    expect(await reopened.repo.retryWithheldPaste("worker@test")).toBe("done");
    expect(reopened.writes).toEqual([]);
    expect(reopened.bodies.a).toBe(f.bodies.a);
    // The wake's own retry rewrote its receipt and kept the time; the paste is still unsettled and named.
    expect(receipt(reopened, id).withheldPaste.enterFailedAt).toBe(failedAt);
    expect(receipt(reopened, id).withheldResolved).toBeUndefined();
    expect((await heldMessages(reopened)).inputHolds).toContain(`input holds OpenRig's unsubmitted message ${id} since `);
    // The finding, from the receipt now, says the same.
    const restarted = reopened.repo.withheldPasteFinding("worker@test");
    expect(restarted).toMatchObject({ live: false, standing: { outboxId: id } });
    expect(restarted!.standing.heldBehind).toContain(id);
    expect(restarted!.text).toContain(said);
    expect(restarted!.text).not.toContain("OpenRig submitted nothing");
    // So does the stuck sweep's couldn't-wake finding, once the follow-up's span has passed.
    reopened.db.prepare("UPDATE outbox_entries SET guard_delivery=json_set(guard_delivery,'$.withheldPaste.pastedAt',?) WHERE outbox_id=?")
      .run(new Date(Date.now() - 20 * 60_000).toISOString(), id);
    await sweep(reopened);
    const [filed, ...more] = findingsFor(reopened, item.qitemId);
    expect(more).toEqual([]);
    expect(filed!.destinationSession).toBe("sender@test");
    expect(filed!.body).toContain(`OpenRig's Enter on it at ${failedAt} reported a failure, so it may or may not have gone in`);
    expect(filed!.body).not.toContain("OpenRig submitted nothing");
    expect(reopened.writes).toEqual([]);
  });

  it("the follow-up's Enter whose own read fails is submitted once its confirmation finds the box empty, and nothing stands", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    afterEnter(f, { unreadable: true });
    expect(await f.transport.submitWithheldPaste("worker@test")).toMatchObject({ outcome: "submitted", outboxIds: [id] });
    expect(f.submissions).toHaveLength(1);
    expect(receipt(f, id).withheldResolved).toMatchObject({ how: "submitted" });
    expect(f.transport.withheldPasteRecord("worker@test")).toBeNull();
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toBe("delivered-ack-pending");
    expect((await heldMessages(f)).inputHolds).toBeUndefined();
  });

  it("a prompt report during the follow-up's Enter doesn't settle the wake while its paste still shows", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    collapsed(f);
    const { item, id } = await wake(f);
    // The Enter doesn't reach the seat; the seat reports taking some prompt meanwhile (a person's own, say).
    const bus = (f.transport as unknown as { eventBus: EventBus }).eventBus;
    afterEnter(f, { lose: 1, onEnter: () => bus.emit({ type: "agent.activity", rigId: "rig", nodeId: "a", sessionName: "worker@test", runtime: "claude-code",
      activity: { state: "running", reason: "UserPromptSubmit", evidenceSource: "runtime_hook", sampledAt: new Date().toISOString(), eventAt: new Date().toISOString(),
        rawEvent: "UserPromptSubmit" } } as never) });
    const tried = await f.transport.submitWithheldPaste("worker@test");
    expect(tried).toMatchObject({ outcome: "pressed" });
    expect(tried.reported).toBeUndefined();
    expect(receipt(f, id).withheldResolved).toBeUndefined();
    expect(f.transport.withheldPasteRecord("worker@test")).toMatchObject({ lastRead: { reading: "own" }, tries: 1 });
    expect(f.repo.getById(item.qitemId)!.lastNudgeResult).toMatch(/^indeterminate:/);
  });

  it("a past-follow-up withheld wake older than the unclaimed-work age keeps its couldn't-wake finding, sent around the seat", async () => {
    const f = fixture(undefined, { runtime: "claude-code" }); await f.enable();
    f.hooks.sleep = ms => { if (ms === 200 && f.bodies.a) f.bodies.a += " and a person's own words"; };
    const { item } = await wake(f);
    f.hooks.sleep = undefined;
    const { run } = followUp(f);
    for (let i = 0; i < 3; i++) await run(300_000);
    // Its row is past the unclaimed-work age too.
    await runStuckSweep({ db: f.db, queueRepo: f.repo, status: createStuckSweepStatus(), unclaimedAgeMinutes: 0, log: () => {},
      isRegisteredHost: () => false, resolveRecoveryAgentSeat: () => null, resolveOperatorSeat: () => null });
    const [finding, ...more] = findingsFor(f, item.qitemId);
    expect(more).toEqual([]);
    expect(finding!.destinationSession).toBe("sender@test");
    const toSeat = f.repo.list({ limit: 500 }).filter(row => (row.tags ?? []).includes(STUCK_SWEEP_FINDING_TAG) && row.destinationSession === "worker@test");
    expect(toSeat).toEqual([]);
  });

  it.each([["queue-only", undefined], ["urgent-only", { by: "lead@test" }], ["openrig-urgent", { by: "lead@test" }]] as const)(
    "at %s, a deliberate message held for a person's draft is typed once the input is clear", async (level, urgent) => {
    const f = fixture(undefined, { runtime: "claude-code" });
    await f.guard.set("a", { mode: level }, "human@test", "a person types here");
    f.bodies.a = "a person's draft";
    const held = await f.transport.send("worker@test", "held for the draft", { actorSession: "pm@test", verify: false, ...(urgent ? { urgent } : {}) });
    expect(held).toMatchObject({ outcome: "retained", sent: false, reason: "draft_input_busy" });
    expect(held.warning).toContain("It's typed once the input is clear");
    f.bodies.a = "";
    expect(await f.repo.deliverDraftHeldMessagesOnIdle("worker@test", "idle")).toBe("done");
    expect(f.submissions).toHaveLength(1);
    expect(f.submissions[0]).toContain("held for the draft");
    expect(f.submissions[0]!.match(/Urgent \(marked by/g) ?? []).toHaveLength(urgent ? 1 : 0);
    expect(f.outbox.getById(held.outboxIds![0]!)!.deliveryState).toBe("delivered");
  });
});
