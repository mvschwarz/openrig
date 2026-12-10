import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { CLAUDE_RESUME_ROTATION_COLUMNS, SessionRegistry, claudeResumeRotation } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { activityRoutes } from "../src/routes/activity.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { observeClaudeDelivery, verifyClaudePaneProcess } from "../src/domain/native-process-lineage.js";

const original = "00000000-0000-4000-8000-000000000596";
const rotated = "00000000-0000-4000-8000-000000000597";
const third = "00000000-0000-4000-8000-000000000598";
const name = "test-c@rotation";
const screen = "─────────\n❯\u00a0\n─────────\n  ⏵⏵ auto mode on (shift+tab to cycle) · ← for agents\n";

type Mode = "unchanged" | "rotation" | "duplicate-hook" | "delayed-hook" | "shim"
  | "unknown" | "foreign-runtime" | "changed-process" | "changed-occupant"
  | "changed-pane" | "changed-after-paste" | "stale-hook-foreign-runtime"
  | "N1-settings-before" | "settings-after" | "plain-wrong-token" | "lone-wrong-shim"
  | "delayed-rotated-hook" | "probe-refresh"
  | SourcedMode;
// #1077 — the hook also reports SessionStart's source and the seat's occupant generation.
// It also forwards OPENRIG_RESUME_LAUNCH, which only the command OpenRig sent carries.
const sourcedModes = ["resume-rotation", "resume-then-clear", "clear-sourced", "startup-sourced",
  "compact-sourced", "resume-stale-generation", "resume-no-source",
  "resume-no-marker", "resume-other-marker", "resume-after-launch-hook", "resume-clear-resume",
  "resume-child-missed-parent", "resume-in-process-missed-first",
  // A later conversation move inside a launched process: after a fresh launch, or from another process than the recorded one.
  "fresh-clear", "clear-from-replacement", "clear-from-child"] as const;
type SourcedMode = typeof sourcedModes[number];
const tokenOnlyModes = ["N1-settings-before", "settings-after", "plain-wrong-token", "lone-wrong-shim"] as const;

// The hook, SQLite registry and transport are real. Only process/tmux observations
// and writes are substituted: this does not claim to execute native Claude /clear.
async function sendAfterHook(mode: Mode, consumer: "send" | "wake" | "handoff" = "send") {
  const db = createDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const rigRepo = new RigRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
    const rig = rigRepo.createRig("rotation");
    const node = rigRepo.addNode(rig.id, "test.c", { runtime: "claude-code" });
    // resume-stale-generation: an earlier occupant of this seat, registered and no longer current (#2341 keeps an
    // unregistered generation from moving the token; #2768 refuses a real earlier occupant's hook, so it writes nothing).
    const earlier = mode === "resume-stale-generation" ? registry.mintOccupantTenure(node.id, "initial").generationUuid : undefined;
    const session = registry.registerSession(node.id, name);
    registry.updateStatus(session.id, "running");
    registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
    // OpenRig launched this seat with `--resume original` (fresh-clear: a fresh launch with `--session-id original`)...
    registry.recordResumeLaunch(session.id, mode === "fresh-clear" ? null : original);
    // ... and observed the process it started on that token (102 below) right after the launch.
    registry.recordResumeLaunchProcess(session.id, original, { pid: 102, startedAt: "Sat Oct  3 01:00:00 2026" });
    const store = new AgentActivityStore({ db, eventBus });
    const app = new Hono();
    // The process table while a SessionStart hook runs: the pane's launched Claude (102) ran the
    // relay through a shell (110 -> 111); a `claude -p --resume` its Bash tool started (120, own
    // process group) ran its own relay (121 -> 122), inheriting the launch environment.
    // The same processes the delivery checks below observe (102 keeps its start time).
    const hookStartedAt = "Sat Oct  3 01:00:00 2026";
    let hookRows: NativeProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt: hookStartedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /fixture/launch", startedAt: hookStartedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude --resume ${original}`, startedAt: hookStartedAt },
      { pid: 110, ppid: 102, pgid: 110, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt: hookStartedAt },
      { pid: 111, ppid: 110, pgid: 110, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt: hookStartedAt },
      { pid: 115, ppid: 102, pgid: 115, tpgid: 101, executableName: "bash", command: "/bin/bash -c claude -p --resume", startedAt: hookStartedAt },
      { pid: 120, ppid: 115, pgid: 115, tpgid: 101, executableName: "claude", command: `/opt/claude -p --resume ${original}`, startedAt: hookStartedAt },
      { pid: 121, ppid: 120, pgid: 115, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt: hookStartedAt },
      { pid: 122, ppid: 121, pgid: 115, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt: hookStartedAt },
    ];
    app.use("*", async (c, next) => {
      c.set("tmuxAdapter" as never, { getPanePid: async () => 100 } as never);
      c.set("listProcesses" as never, (() => hookRows) as never);
      c.set("agentActivityStore" as never, store as never);
      c.set("activityHookToken" as never, "fixture" as never);
      c.set("sessionRegistry" as never, registry as never);
      c.set("eventBus" as never, eventBus as never);
      await next();
    });
    app.route("/api/activity", activityRoutes);
    const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
    const hook = async (token: string, occurredAt?: string, evidence: { source?: string; generation?: string; resumeLaunch?: string; hookPid?: number; resumeLaunchFirst?: boolean } = {}) => {
      const response = await app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
        body: JSON.stringify({ eventFamily: "session_identity", sessionName: name, runtime: "claude-code", sessionId: token, occurredAt, hookPid: 111, ...evidence }),
      });
      // #2768: a hook from an earlier occupant (a registered generation that isn't current) is refused and writes nothing.
      const earlierOccupant = evidence.generation !== undefined && evidence.generation !== generation;
      expect(response.status).toBe(earlierOccupant ? 409 : 200);
      expect(await response.json()).toMatchObject({ tokenPersisted: !earlierOccupant });
    };
    await hook(original);
    // These mismatched fixtures never rotate: even an initial hook is not proof
    // of a later conversation transition. Their ordinary delivery is unverified.
    const tokenOnly = tokenOnlyModes.some(value => value === mode) || mode === "probe-refresh";
    const sourced = sourcedModes.some(value => value === mode);
    if (mode === "fresh-clear" || mode === "clear-from-replacement" || mode === "clear-from-child") {
      // The launched process's own first hook: a fresh start on its --session-id, or the resume it was launched for.
      await hook(original, undefined, mode === "fresh-clear" ? { source: "startup", generation }
        : { source: "resume", generation, resumeLaunch: original, resumeLaunchFirst: true });
      // clear-from-replacement: the hook's Claude names the launch's token but started later: not the recorded process.
      if (mode === "clear-from-replacement") hookRows = hookRows.map(row => row.pid === 102 ? { ...row, startedAt: "Sat Oct  3 02:00:00 2026" } : row);
      // `/clear` (clear-from-child: the child `claude -p` moved the token, not the launched process).
      await hook(third, undefined, { source: "clear", generation, hookPid: mode === "clear-from-child" ? 122 : 111 });
    } else if (sourced) {
      const source = mode === "clear-sourced" ? "clear" : mode === "startup-sourced" ? "startup"
        : mode === "compact-sourced" ? "compact" : mode === "resume-no-source" ? undefined : "resume";
      // A Claude started by hand in the pane carries no marker; a stale one names another launch.
      const resumeLaunch = mode === "resume-no-marker" ? undefined : mode === "resume-other-marker" ? third : original;
      // The launched process's own first hook kept its id. What follows is an in-process /resume,
      // or a child `claude -p --resume` that inherited the seat's environment, marker included.
      if (mode === "resume-after-launch-hook") await hook(original, undefined, { source: "resume", generation, resumeLaunch });
      // resume-child-missed-parent: the launched process's own hook never reached the daemon; the
      // first one to arrive is the child's, with the inherited marker and generation.
      const hookPid = mode === "resume-after-launch-hook" || mode === "resume-child-missed-parent" ? 122 : 111;
      // The relay claims the launch's first SessionStart on disk before posting, so a later hook
      // finds it claimed: resume-in-process-missed-first is the launched process's in-process /resume
      // after its own first hook was lost in delivery. resume-child-missed-parent takes the worst
      // case, a parent whose relay never ran, so the child claims first and only process binding
      // refuses it.
      const resumeLaunchFirst = !(mode === "resume-after-launch-hook" || mode === "resume-in-process-missed-first");
      await hook(rotated, undefined, { source, generation: mode === "resume-stale-generation" ? earlier : generation, resumeLaunch, hookPid, resumeLaunchFirst });
      if (mode === "resume-then-clear" || mode === "resume-clear-resume") await hook(third, undefined, { source: "clear", generation });
      if (mode === "resume-clear-resume") await hook(rotated, undefined, { source: "resume", generation, resumeLaunch });
    } else if (mode !== "unchanged" && !tokenOnly) {
      await hook(rotated, mode === "delayed-rotated-hook" ? "2000-01-01T00:00:00Z" : undefined);
    }
    if (mode === "duplicate-hook") await hook(rotated);
    if (mode === "probe-refresh") {
      db.prepare("UPDATE sessions SET resume_last_verified = ? WHERE id = ?").run("2000-01-01 00:00:00", session.id);
      registry.markResumeProbeResult(session.id, "resumable");
      expect(db.prepare("SELECT resume_token, resume_provenance, resume_last_verified FROM sessions WHERE id = ?").get(session.id))
        .toMatchObject({ resume_token: original, resume_provenance: "hook", resume_last_verified: expect.not.stringContaining("2000-01-01") });
    }
    // Equal-rank hooks can arrive late today. This patch must not treat their
    // arrival as evidence that overrides an independently observed conflict.
    if (mode === "delayed-hook" || mode === "stale-hook-foreign-runtime") await hook(original);

    const foreign = mode === "foreign-runtime" || mode === "stale-hook-foreign-runtime";
    const startedAt = "Sat Oct  3 01:00:00 2026";
    const rows: NativeProcessRow[] = [
      { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
      { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /fixture/launch", startedAt },
      { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: foreign ? "codex" : "claude",
        command: foreign ? "codex resume other" : `/opt/claude --session-id ${original}`,
        ...(foreign ? { argv: ["codex", "resume", "other"] } : {}), startedAt },
    ];
    if (mode === "shim") rows.push({ ...rows[2]!, pid: 103, ppid: 102,
      command: `/child/claude --session-id ${original} --settings /fixture/settings.json` });
    if (tokenOnly) {
      rows[2]!.command = `/opt/claude ${mode === "N1-settings-before" ? "--settings /fixture/settings.json " : ""}--session-id ${rotated}${mode === "settings-after" ? " --settings /fixture/settings.json" : ""}`;
      if (mode === "lone-wrong-shim") rows.push({ ...rows[2]!, pid: 103, ppid: 102,
        command: "/child/claude --settings /fixture/settings.json" });
    }
    let reads = 0;
    const calls: string[] = [];
    const tmux = {
      hasSession: async () => true,
      probeSession: async () => ({ state: "present" }),
      getPanePid: async () => 100,
      getPaneCommand: async () => "sh",
      listPanes: async () => [{ id: mode === "changed-pane" ? "%2" : "%1" }],
      capturePaneContent: async () => screen,
      sendText: async () => {
        calls.push("text");
        if (mode === "changed-after-paste") registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%2" });
        return { ok: true };
      },
      sendKeys: async () => { calls.push("enter"); return { ok: true }; },
    } as unknown as TmuxAdapter;
    const listProcesses = async () => {
      reads++;
      if (mode === "unknown") throw new Error("fixture unavailable");
      if (mode === "changed-occupant" && reads === 1) registry.mintOccupantTenure(node.id, "fresh");
      return mode === "changed-process" && reads === 2
        ? rows.map(row => row.pid === 102 ? { ...row, startedAt: "replacement" } : row) : rows;
    };
    const transport = new SessionTransport({ db, rigRepo, sessionRegistry: registry, eventBus,
      tmuxAdapter: tmux, listProcesses, sleep: async () => {} });
    const send = vi.spyOn(transport, "send"); // Call through the actual delivery path for every consumer.
    if (consumer === "send") await transport.send(name, "isolated rotation message");
    else {
      const queue = new QueueRepository(db, eventBus, { transport, loadHumanRegistry: () => ({ ok: true, entities: [] }) });
      if (consumer === "wake") {
        // The wake is for a queue row that exists and is waiting at this seat: a wake for a row that is gone is refused before it writes (#4419).
        const row = await queue.create({ sourceSession: "fixture-sender@rotation", destinationSession: name, body: "fixture", nudge: false });
        const wake = await (queue as unknown as {
          performWakeSend(id: string, destination: string, sender: string): Promise<{ classified: string }>;
        }).performWakeSend(row.qitemId, name, "fixture-sender@rotation");
        expect(wake.classified).toBe("indeterminate");
      } else {
        queue.attachOutbox(new OutboxHandler(db));
        const source = await queue.create({ sourceSession: "orch@rotation", destinationSession: "owner@rotation", body: "review", nudge: false });
        const { created } = await queue.handoff({ qitemId: source.qitemId, fromSession: "owner@rotation", toSession: name });
        expect(queue.getById(source.qitemId)?.state).toBe("handed-off");
        await vi.waitFor(() => expect(queue.getById(created.qitemId)?.lastNudgeResult).toBe("delivered-ack-pending"));
      }
    }
    expect(send).toHaveBeenCalledTimes(1);
    const result = await send.mock.results[0]!.value;
    const stored = db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id) as { resume_token: string };
    const rotation = db.prepare(`SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ?`)
      .get(session.id) as Parameters<typeof claudeResumeRotation>[0];
    // Independent of delivery effects: strict identity stays unproved for a mismatch.
    const input = { target: "%1", tmux, listProcesses: async () => rows, expectedToken: stored.resume_token,
      rotation: claudeResumeRotation(rotation) };
    const observed = await observeClaudeDelivery(input);
    const strict = await verifyClaudePaneProcess(input);
    return { result, calls, stored, observed, strict, rotation };
  } finally { db.close(); }
}

describe("ordinary Claude delivery after an in-process conversation change (#596)", () => {
  describe.each(["send", "wake", "handoff"] as const)("%s with token-only uncertainty", consumer => {
    it.each([...tokenOnlyModes, "rotation"] as const)("%s warns and delivers without proving conversation identity", async mode => {
      const { result, calls, stored, observed, strict } = await sendAfterHook(mode, consumer);
      expect(stored.resume_token).toBe(mode === "rotation" ? rotated : original);
      expect(observed.state).toBe("unknown");
      expect(strict).toBeNull();
      expect(result.ok).toBe(true);
      expect(result.warning).toContain("without verified native identity");
      expect(result.warning).toContain("current conversation is unverified");
      expect(result.warning).not.toMatch(/\/clear|rotation/i);
      expect(calls).toEqual(["text", "enter"]);
    });
  });

  it.each(["delayed-rotated-hook", "probe-refresh"] as const)("%s is not conversation-transition proof", async mode => {
    const { result, calls, observed, strict } = await sendAfterHook(mode);
    expect(observed.state).toBe("unknown");
    expect(strict).toBeNull();
    expect(result.warning).toContain("current conversation is unverified");
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["text", "enter"]);
  });

  it.each(["rotation", "duplicate-hook", "shim", "unknown"] as const)("%s delivers once with uncertainty, not a false identity claim", async mode => {
    const { result, calls, stored } = await sendAfterHook(mode);
    expect(stored).toEqual({ resume_token: rotated });
    expect(result.ok).toBe(true);
    expect(result.warning).toContain("without verified native identity");
    expect(calls).toEqual(["text", "enter"]);
  });

  it.each(["unchanged", "delayed-hook"] as const)("%s retains existing hook storage and send behavior", async mode => {
    const { result, calls, stored } = await sendAfterHook(mode);
    expect(stored).toEqual({ resume_token: original });
    expect(result.ok).toBe(true);
    expect(calls).toEqual(["text", "enter"]);
  });

  it.each(["foreign-runtime", "stale-hook-foreign-runtime", "changed-occupant", "changed-process", "changed-pane"] as const)("%s still refuses before writing", async mode => {
    const { result, calls } = await sendAfterHook(mode);
    expect(result).toMatchObject({ ok: false, sent: false, reason: "target_runtime_conflict" });
    expect(calls).toEqual([]);
  });

  it("a recipient change after paste still prevents Enter", async () => {
    const { result, calls } = await sendAfterHook("changed-after-paste");
    expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
    expect(calls).toEqual(["text"]);
  });
});

describe("a resumed conversation that changed its id, with the hook's evidence (#1077)", () => {
  it("resume-rotation: the hook said resume for this generation, so send verifies the seat", async () => {
    const { result, calls, stored, observed, strict } = await sendAfterHook("resume-rotation");
    expect(stored.resume_token).toBe(rotated);
    expect(observed.state).toBe("verified");
    expect(strict).not.toBeNull();
    expect(result.ok).toBe(true);
    expect(result.warning ?? "").not.toContain("without verified native identity");
    expect(calls).toEqual(["text", "enter"]);
  });

  it("resume-stale-generation: an earlier occupant's hook is refused (#2768), so the seat keeps its own conversation and verifies", async () => {
    const { result, calls, stored, observed, strict } = await sendAfterHook("resume-stale-generation");
    expect(stored.resume_token).toBe(original);
    expect(observed.state).toBe("verified");
    expect(strict).not.toBeNull();
    expect(result.ok).toBe(true);
    expect(result.warning ?? "").not.toContain("without verified native identity");
    expect(calls).toEqual(["text", "enter"]);
  });

  // The launched process moved its own conversation after its first hook: `/clear`, then an in-process `/resume`
  // back. Its argv still names the launch's token, so the proof accepts it, bound to that process.
  it.each(["resume-then-clear", "resume-clear-resume", "fresh-clear"] as const)(
    "%s: the launched process moved its conversation, so send verifies the seat", async mode => {
      const { result, calls, stored, observed, strict, rotation } = await sendAfterHook(mode);
      expect(stored.resume_token).toBe(mode === "resume-clear-resume" ? rotated : third);
      expect(rotation).toMatchObject({ resume_rotated_from: original });
      // The launched process, marked as a re-anchor by the hook's source, so the native session list keeps it apart.
      expect(JSON.parse(String(rotation?.resume_rotated_process))).toEqual({ pid: 102, startedAt: "Sat Oct  3 01:00:00 2026",
        by: mode === "resume-clear-resume" ? "resume" : "clear" });
      expect(observed.state).toBe("verified");
      expect(strict).not.toBeNull();
      expect(result.ok).toBe(true);
      expect(result.warning ?? "").not.toContain("without verified native identity");
      expect(calls).toEqual(["text", "enter"]);
    });

  it.each(["clear-sourced", "startup-sourced", "compact-sourced", "resume-no-source",
    "resume-no-marker", "resume-other-marker", "resume-after-launch-hook", "resume-child-missed-parent",
    "resume-in-process-missed-first", "clear-from-replacement", "clear-from-child"] as const)(
    "%s keeps today's warning: the conversation is unverified", async mode => {
      const { result, calls, observed, strict } = await sendAfterHook(mode);
      expect(observed.state).toBe("unknown");
      expect(strict).toBeNull();
      expect(result.ok).toBe(true);
      expect(result.warning).toContain("current conversation is unverified");
      expect(calls).toEqual(["text", "enter"]);
    });
});

// Two /clears in a row from the launched process: B (older) then C (newer). Each report reads the process table before its
// write, and that read can finish in either order. Whichever finishes first, the seat ends on C, with C's own rotation from
// the launch's token; a B that finishes after C writes nothing.
describe("two /clear reports whose process reads finish out of order", () => {
  it.each(["newer-first", "older-first"] as const)("%s: the seat keeps the newer conversation and its proof", async order => {
    const db = createDb();
    try {
      migrate(db, ALL_MIGRATIONS);
      const rigRepo = new RigRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
      const node = rigRepo.addNode(rigRepo.createRig("order").id, "test.c", { runtime: "claude-code" });
      const session = registry.registerSession(node.id, name);
      registry.updateStatus(session.id, "running");
      registry.updateBinding(node.id, { tmuxSession: name, tmuxPane: "%1" });
      // A fresh launch on `original`, whose process (102) the launch recorded.
      registry.recordResumeLaunch(session.id, null);
      registry.recordResumeLaunchProcess(session.id, original, { pid: 102, startedAt: "Sat Oct  3 01:00:00 2026" });
      const startedAt = "Sat Oct  3 01:00:00 2026";
      const rows: NativeProcessRow[] = [
        { pid: 100, ppid: 1, pgid: 100, tpgid: 101, executableName: "bash", command: "-bash", startedAt },
        { pid: 101, ppid: 100, pgid: 101, tpgid: 101, executableName: "sh", command: "/bin/sh /fixture/launch", startedAt },
        { pid: 102, ppid: 101, pgid: 101, tpgid: 101, executableName: "claude", command: `/opt/claude --session-id ${original}`, startedAt },
        { pid: 110, ppid: 102, pgid: 110, tpgid: 101, executableName: "sh", command: "/bin/sh -c node relay.cjs", startedAt },
        { pid: 111, ppid: 110, pgid: 110, tpgid: 101, executableName: "node", command: "node relay.cjs", startedAt },
      ];
      // While held, each process read waits until the test releases it, in the order the reads began.
      let hold = false;
      const held: Array<() => void> = [];
      const listProcesses = () => hold ? new Promise<NativeProcessRow[]>(resolve => { held.push(() => resolve(rows)); }) : rows;
      const store = new AgentActivityStore({ db, eventBus });
      const app = new Hono();
      app.use("*", async (c, next) => {
        c.set("tmuxAdapter" as never, { getPanePid: async () => 100 } as never);
        c.set("listProcesses" as never, listProcesses as never);
        c.set("agentActivityStore" as never, store as never);
        c.set("activityHookToken" as never, "fixture" as never);
        c.set("sessionRegistry" as never, registry as never);
        c.set("eventBus" as never, eventBus as never);
        await next();
      });
      app.route("/api/activity", activityRoutes);
      const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
      const report = (token: string, source: string) => app.request("/api/activity/hooks", {
        method: "POST",
        headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
        body: JSON.stringify({ eventFamily: "session_identity", sessionName: name, runtime: "claude-code", sessionId: token, hookPid: 111, source, generation }),
      }).then(async response => ({ status: response.status, body: await response.json() as Record<string, unknown> }));
      const stored = () => db.prepare(`SELECT ${CLAUDE_RESUME_ROTATION_COLUMNS} FROM sessions WHERE id = ?`).get(session.id) as Record<string, string | null>;

      // The launched process's own first hook, read at once.
      expect((await report(original, "startup")).body).toMatchObject({ tokenPersisted: true });
      hold = true;
      const b = report(rotated, "clear");
      await vi.waitFor(() => expect(held).toHaveLength(1));
      const c = report(third, "clear");
      await vi.waitFor(() => expect(held).toHaveLength(2));
      if (order === "newer-first") {
        held[1]!();
        expect(await c).toMatchObject({ status: 200, body: { tokenPersisted: true } });
        held[0]!();
        // B finished after C was written: it writes nothing, and doesn't count as persisted.
        expect(await b).toMatchObject({ status: 200, body: { tokenPersisted: false, code: "identity_superseded" } });
      } else {
        held[0]!();
        expect(await b).toMatchObject({ status: 200, body: { tokenPersisted: true } });
        held[1]!();
        expect(await c).toMatchObject({ status: 200, body: { tokenPersisted: true } });
      }
      const row = stored();
      expect(row.resume_token).toBe(third);
      expect(claudeResumeRotation(row)).toEqual({ token: original, process: { pid: 102, startedAt } });
      expect(JSON.parse(row.resume_rotated_process!)).toEqual({ pid: 102, startedAt, by: "clear" });
    } finally {
      db.close();
    }
  });
});
