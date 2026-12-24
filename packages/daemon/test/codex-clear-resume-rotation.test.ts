// A managed Codex seat resumed with `codex resume <T1>` keeps argv naming T1 after `/clear`, while its hook
// records the new conversation. The send guard accepts that argv only for the process whose own hook the
// daemon read, before the `/clear`, as the one running T1 (its process table, not an id the hook carries), and refuses
// otherwise. Order follows the report: resume, `/clear`, the first send, then the sends after it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFullTestDb, migrationsForFullTestDb } from "./helpers/test-app.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { activityRoutes } from "../src/routes/activity.js";
import type { NativeProcessRow } from "../src/domain/native-process-lineage.js";
import { DeliveryGuardError } from "../src/domain/seat-delivery-guard.js";
import { rebindAndVerifyPaneIdentity } from "../src/domain/seat-attention-reconciler.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const T1 = "01a0ef72-c681-7a21-abc6-c0bdd0a3bc98";
const T2 = "01a0ef72-c681-7a21-abc6-c0bdd0a3bc99";
const T3 = "01a0ef72-c681-7a21-abc6-c0bdd0a3bca0";
const NAME = "dev-check@my-rig";
const STARTED = "Tue Sep 29 23:33:00 2026";

/** pane shell -> `sh <launch script>` -> Node launcher -> native Codex, as a staged launch runs. */
function paneRows(argvTail: string[] = ["resume", T1], codexPid = 1205, codexStartedAt = STARTED): NativeProcessRow[] {
  const command = ["/opt/native/codex", ...argvTail].join(" ");
  return [
    { pid: 1135, ppid: 1, pgid: 1135, tpgid: 1196, executableName: "zsh", command: "-zsh", startedAt: STARTED },
    { pid: 1196, ppid: 1135, pgid: 1196, tpgid: 1196, executableName: "bash", command: "/bin/sh /tmp/launch.txt", startedAt: STARTED },
    { pid: 1199, ppid: 1196, pgid: 1196, tpgid: 1196, executableName: "node", command: `node /opt/bin/codex ${argvTail.join(" ")}`, startedAt: STARTED },
    { pid: codexPid, ppid: 1199, pgid: 1196, tpgid: 1196, executableName: "codex", command, argv: ["/opt/native/codex", ...argvTail], startedAt: codexStartedAt },
  ];
}

/** A hook's own process: relay -> `sh -c` -> its parent. */
function hookRows(parentPid: number): NativeProcessRow[] {
  return [
    { pid: 1299, ppid: parentPid, pgid: 1299, tpgid: 1196, executableName: "bash", command: "/bin/sh -c hook", startedAt: STARTED },
    { pid: 1300, ppid: 1299, pgid: 1299, tpgid: 1196, executableName: "node", command: "node activity-relay.cjs", startedAt: STARTED },
  ];
}

function setup(rows: () => NativeProcessRow[], opts: { stored?: string | null; afterPaste?: () => Promise<unknown>; beforeKeys?: (call: number) => Promise<unknown>; beforePaste?: () => Promise<unknown>; boxShowsText?: boolean; staged?: boolean;
  /** An adapter without the delivery guard throws a caller callback's refusal instead of returning it. */ unguarded?: boolean;
  /** Runs on every pane listing (the call number, from 1), before it answers: where a test lands a /clear between a check's awaits. */ listPanesGate?: (call: number) => Promise<unknown>;
  /** Runs on every pane PID read (the call number, from 1), before it answers. */ panePidGate?: (call: number) => Promise<unknown>;
  /** Runs on every pane foreground-command read (the call number, from 1), before it answers. */ paneCommandGate?: (call: number) => Promise<unknown>;
  /** Keep the rows in this SQLite file instead of memory, so a test can close the handle and reopen the file. */ file?: string } = {}) {
  const db = opts.file ? createDb(opts.file) : createFullTestDb();
  if (opts.file) migrate(db, migrationsForFullTestDb);
  const rigRepo = new RigRepository(db), registry = new SessionRegistry(db), eventBus = new EventBus(db);
  const rig = rigRepo.createRig("my-rig");
  const node = rigRepo.addNode(rig.id, "dev.check", { role: "worker", runtime: "codex" });
  const session = registry.registerSession(node.id, NAME);
  registry.updateStatus(session.id, "running");
  registry.updateBinding(node.id, { tmuxSession: NAME, tmuxPane: "%1" });
  if (opts.stored !== null) registry.updateResumeToken(session.id, "codex_id", opts.stored ?? T1, "adoption");
  const generation = registry.currentOccupantTenure(node.id)!.generationUuid;
  let pasted = opts.staged === true;
  const refusal = (error: unknown) => {
    if (error instanceof DeliveryGuardError && !opts.unguarded) return { ok: false as const, code: error.code, message: error.message };
    throw error;
  };
  const sendText = vi.fn(async (_target: string, _text: string, beforeInput?: () => void) => {
    await opts.beforePaste?.();
    try { beforeInput?.(); } catch (error) { return refusal(error); }
    await opts.afterPaste?.(); pasted = true; return { ok: true as const };
  });
  /** Enter keys that reached the pane: the adapter awaits its pane and input checks (`beforeKeys`), then runs the caller's
   *  last synchronous callback, which can refuse, then writes. */
  const keyWrites = vi.fn();
  const sendKeys = vi.fn(async (_target: string, _keys: string[], beforeInput?: () => void) => {
    await opts.beforeKeys?.(sendKeys.mock.calls.length);
    try { beforeInput?.(); } catch (error) { return refusal(error); }
    keyWrites();
    return { ok: true as const };
  });
  let paneListings = 0, panePidReads = 0, paneCommandReads = 0;
  const tmux = {
    hasSession: async () => true, probeSession: async () => ({ state: "present" as const }), sendText, sendKeys,
    capturePaneContent: async () => (opts.boxShowsText && pasted ? "• Previous turn\n\n› next task\n\n  gpt-5.5 xhigh fast · ~/project\n  ? for shortcuts" : "idle prompt\n❯ "), getPanePid: async () => { panePidReads += 1; await opts.panePidGate?.(panePidReads); return 1135; },
    listPanes: async () => { paneListings += 1; await opts.listPanesGate?.(paneListings); return [{ id: "%1" }]; },
    getPaneCommand: async () => { paneCommandReads += 1; await opts.paneCommandGate?.(paneCommandReads); return "bash"; },
    lastClientActivity: async () => null,
  } as unknown as TmuxAdapter;
  const listProcesses = vi.fn(async () => rows());
  const activity = new AgentActivityStore({ db, eventBus });
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("agentActivityStore" as never, activity as never);
    c.set("activityHookToken" as never, "fixture" as never);
    c.set("sessionRegistry" as never, registry as never);
    c.set("eventBus" as never, eventBus as never);
    c.set("tmuxAdapter" as never, tmux as never);
    c.set("listProcesses" as never, listProcesses as never);
    await next();
  });
  app.route("/api/activity", activityRoutes);
  /** The hook the resumed process sends as it starts: it reports the conversation its argv resumes. */
  const resumeHook = (extra: Record<string, unknown> = {}) => hook(T1, { source: "resume", ...extra });
  const hook = async (sessionId: string, { status = 200, ...extra }: Record<string, unknown> = {}) => {
    const response = await app.request("/api/activity/hooks", {
      method: "POST",
      headers: { "content-type": "application/json", "x-openrig-activity-token": "fixture" },
      body: JSON.stringify({ eventFamily: "session_identity", hookEvent: "SessionStart", runtime: "codex", sessionName: NAME, nodeId: node.id,
        sessionId, source: "clear", generation, hookPid: 1300, ...extra }),
    });
    expect(response.status).toBe(status);
    return response.json() as Promise<{ tokenPersisted: boolean }>;
  };
  const transport = new SessionTransport({ db, rigRepo, sessionRegistry: registry, eventBus, tmuxAdapter: tmux, listProcesses, sleep: async () => {} });
  const stored = () => db.prepare("SELECT resume_token, resume_provenance, resume_rotated_from, resume_rotated_process FROM sessions WHERE id = ?").get(session.id) as
    { resume_token: string; resume_provenance: string; resume_rotated_from: string | null; resume_rotated_process: string | null };
  const send = () => transport.send(NAME, "next task", { verify: true });
  /** A reconcile, bind or self-attach registers the live process again: a new generation, the process unchanged. */
  const adopt = () => registry.mintOccupantTenure(node.id, "adopt");
  /** The resume launch's record of the process it started on T1. */
  const resumed = () => launchAnchor({ pid: 1205, startedAt: STARTED });
  /** What the resume launch records for the process it proved on the conversation. */
  const launchAnchor = (process: { pid: number; startedAt: string }) => registry.recordCodexResumeLaunchAnchor(session.id, T1, process);
  const relaunch = () => registry.mintOccupantTenure(node.id, "fresh");
  /** The seat identity check (`rig ps`, the attention reconciler): the same stored token, the same process table. */
  const identity = (expectedResumeToken?: string) => rebindAndVerifyPaneIdentity({ db, sessionRegistry: registry, tmux, nodeId: node.id, sessionName: NAME, runtime: "codex",
    expectedResumeToken: expectedResumeToken ?? (db.prepare("SELECT resume_token FROM sessions WHERE id = ?").get(session.id) as { resume_token: string }).resume_token,
    listProcesses });
  /** The same check from a caller that holds no token for the seat. */
  const tokenless = () => rebindAndVerifyPaneIdentity({ db, sessionRegistry: registry, tmux, nodeId: node.id, sessionName: NAME, runtime: "codex", listProcesses });
  /** What the check published: every verdict row, as stored. */
  const verdicts = () => JSON.stringify(db.prepare("SELECT * FROM seat_identity_verdicts").all());
  /** An exact-resume caller (a restart in place): its own token, no stored rotation read. */
  const exactIdentity = (expectedResumeToken: string) => rebindAndVerifyPaneIdentity({ db, sessionRegistry: registry, tmux, nodeId: node.id, sessionName: NAME,
    runtime: "codex", expectedResumeToken, requireExactResumeLineage: true, listProcesses });
  /** A daemon restart: the original handle is closed and the same file is opened again, read by a new registry and a new
   *  transport. Only what was committed to the file survives; nothing from the first instances is kept in memory. */
  const reopen = () => {
    db.close();
    const next = createDb(opts.file!);
    const nextRegistry = new SessionRegistry(next);
    const nextTransport = new SessionTransport({ db: next, rigRepo: new RigRepository(next), sessionRegistry: nextRegistry, eventBus: new EventBus(next),
      tmuxAdapter: tmux, listProcesses, sleep: async () => {} });
    return { db: next, send: () => nextTransport.send(NAME, "next task", { verify: true }),
      stored: () => next.prepare("SELECT resume_token, resume_rotated_from, resume_rotated_process FROM sessions WHERE id = ?").get(session.id) as
        { resume_token: string; resume_rotated_from: string | null; resume_rotated_process: string | null } };
  };
  /** A newer session row for the same seat, with no stored conversation: a fresh launch or handover. */
  const newSessionRow = () => registry.registerSession(node.id, NAME);
  return { db, hook, resumeHook, resumed, newSessionRow, tokenless, send, transport, stored, sendText, sendKeys, keyWrites, listProcesses, adopt, relaunch, launchAnchor, identity, verdicts, exactIdentity, reopen };
}

describe("a resumed Codex seat after /clear (#3484)", () => {
  it("delivers in the reported order: resume, /clear, the first send, then the sends after it", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText } = setup(() => rows);
    try {
      resumed();
      expect(stored()).toMatchObject({ resume_token: T1, resume_rotated_from: T1,
        resume_rotated_process: JSON.stringify({ pid: 1205, startedAt: STARTED }) });
      expect((await send()).ok).toBe(true);
      expect(sendText).toHaveBeenCalledTimes(1);

      expect(await hook(T2)).toMatchObject({ tokenPersisted: true });
      expect(stored()).toMatchObject({ resume_token: T2, resume_provenance: "hook", resume_rotated_from: T1,
        resume_rotated_process: JSON.stringify({ pid: 1205, startedAt: STARTED }) });

      for (let i = 0; i < 3; i++) expect(await send()).toMatchObject({ ok: true });
      expect(sendText).toHaveBeenCalledTimes(4);
    } finally { db.close(); }
  });

  it("refuses after a second /clear, with the why-and-next message: two later reports can arrive in either order", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText } = setup(() => rows);
    try {
      resumed();
      await hook(T2);
      expect(await send()).toMatchObject({ ok: true });
      await hook(T3);
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null, resume_rotated_process: null });
      const result = await send();
      expect(result).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
      expect((result as { error: string }).error).toContain("rig seat launch dev-check@my-rig --fresh --stop");
      expect((result as { error: string }).error).toContain("rig launch <rig> <seat> --snapshot-id <id>");
      expect(sendText).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("does not press Enter when a second /clear clears the rotation after the text is pasted", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: () => Promise<unknown> = async () => {};
    const { db, hook, resumed, send, stored, sendText, sendKeys } = setup(() => rows, { afterPaste: () => during() });
    try {
      resumed();
      await hook(T2);
      during = () => hook(T3);
      const result = await send();
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null, resume_rotated_process: null });
      // The text is in the input box, not submitted and not sent again.
      expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
      expect((result as { error: string }).error).toContain("Enter was not sent");
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendKeys).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("does not press Enter when a second /clear lands while the adapter checks the pane before the key", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: () => Promise<unknown> = async () => {};
    const { db, hook, resumed, send, stored, sendText, keyWrites } = setup(() => rows, { beforeKeys: () => during() });
    try {
      resumed();
      await hook(T2);
      during = () => hook(T3);
      const result = await send();
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null });
      expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(keyWrites).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("does not press Enter again on its own text when a second /clear lands before the retry's key", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: (call: number) => Promise<unknown> = async () => {};
    const { db, hook, resumed, send, stored, keyWrites } = setup(() => rows, { beforeKeys: (call) => during(call), boxShowsText: true });
    try {
      resumed();
      await hook(T2);
      during = (call) => (call === 2 ? hook(T3) : Promise.resolve());
      const result = await send();
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null });
      expect(result).toMatchObject({ ok: true });
      expect((result as { warning?: string }).warning ?? "").toContain("still in its input box");
      expect(keyWrites).toHaveBeenCalledTimes(1);
    } finally { db.close(); }
  });

  it("pastes nothing when a second /clear lands while the adapter checks the pane before the paste", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: () => Promise<unknown> = async () => {};
    const { db, hook, resumed, send, sendText, keyWrites } = setup(() => rows, { beforePaste: () => during() });
    try {
      resumed();
      await hook(T2);
      during = () => hook(T3);
      const result = await send();
      expect(result).toMatchObject({ ok: false, sent: false, reason: "target_runtime_conflict" });
      expect(sendText).toHaveBeenCalledTimes(1);
      await expect(sendText.mock.results[0]?.value).resolves.toMatchObject({ ok: false });
      expect(keyWrites).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("does not submit a message already staged when a second /clear lands before the key", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: () => Promise<unknown> = async () => {};
    const { db, hook, resumed, transport, keyWrites, sendKeys, stored } = setup(() => rows, { beforeKeys: () => during(), boxShowsText: true, staged: true });
    try {
      resumed();
      await hook(T2);
      during = () => hook(T3);
      const result = await transport.send(NAME, "", { submitOnly: true, expectedStagedText: "next task" });
      // The send got as far as the adapter's key step, where the second /clear landed; only then was it refused (a staged-text
      // mismatch before the key would also give ok:false and no key).
      expect(sendKeys).toHaveBeenCalledTimes(1);
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null });
      expect(result).toMatchObject({ ok: false });
      expect(keyWrites).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("reports the text as pasted, not submitted, when an adapter without the guard throws the refusal at the key", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: () => Promise<unknown> = async () => {};
    const { db, hook, resumed, send, keyWrites } = setup(() => rows, { beforeKeys: () => during(), unguarded: true });
    try {
      resumed();
      await hook(T2);
      during = () => hook(T3);
      const result = await send();
      expect(result).toMatchObject({ ok: false, sent: true, reason: "target_runtime_conflict" });
      expect(keyWrites).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("leaves a Codex send admitted without a rotation as it was when the stored conversation changes after the paste", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    let during: () => Promise<unknown> = async () => {};
    const { db, hook, send, stored, sendText, sendKeys } = setup(() => rows, { afterPaste: () => during() });
    try {
      during = () => hook(T2, { hookPid: undefined });
      const result = await send();
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null });
      expect(result).toMatchObject({ ok: true });
      expect(sendText).toHaveBeenCalledTimes(1);
      expect(sendKeys).toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("verifies the accepted first-/clear seat in the identity check too, and not after a second /clear", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, identity } = setup(() => rows);
    try {
      resumed();
      await hook(T2);
      expect(await identity()).toMatchObject({ ok: true, nativeProcess: { pid: 1205, startedAt: STARTED } });
      await hook(T3);
      expect(await identity()).toMatchObject({ ok: false, reason: "identity_unverified" });
    } finally { db.close(); }
  });

  it("says which process the rotation covers when another Codex names the earlier conversation", async () => {
    // The hook came from pid 1205, but the process in the pane now is pid 1206 started at another time.
    let rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, identity } = setup(() => rows);
    try {
      resumed();
      await hook(T2);
      rows = [...paneRows(["resume", T1], 1206, "Tue Sep 29 23:40:00 2026")];
      const result = await identity();
      expect(result).toMatchObject({ ok: false, reason: "identity_unverified" });
      expect((result as { detail: string }).detail).toContain("recognised as Codex, but it is not the process that rotation recorded");
    } finally { db.close(); }
  });

  it("does not let a delayed first report finish after a later one and authorize a send under the older conversation", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText, listProcesses } = setup(() => rows);
    let release: () => void = () => {};
    try {
      resumed();
      const calls = listProcesses.mock.calls.length;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const impl = listProcesses.getMockImplementation()!;
      listProcesses.mockImplementationOnce(async () => { await gate; return impl(); });
      const older = hook(T2);
      for (let i = 0; i < 50 && listProcesses.mock.calls.length === calls; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(listProcesses.mock.calls.length).toBe(calls + 1);
      await hook(T3);
      release();
      await older;
      // The later report was read before the older one wrote: the older one is read against T1, which the seat has left.
      expect(stored().resume_rotated_from).toBeNull();
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { release(); db.close(); }
  });

  it("refuses when an older report is first read after a later one was recorded", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText } = setup(() => rows);
    try {
      resumed();
      await hook(T3);
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null, resume_rotated_process: null });
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("refuses, and says why and what to do, when the conversation moved without a hook from the process", async () => {
    // The stored conversation moved (a hook with no process evidence), and the process still names T1.
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, send, stored, sendText } = setup(() => rows);
    try {
      await hook(T2, { hookPid: undefined });
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null });
      const result = await send();
      expect(result).toMatchObject({ ok: false, sent: false, reason: "target_runtime_unverified" });
      expect((result as { error: string }).error).toContain("started to resume a different conversation");
      expect((result as { error: string }).error).toContain("rig seat launch dev-check@my-rig --fresh --stop");
      expect((result as { error: string }).error).toContain("rig launch <rig> <seat> --snapshot-id <id>");
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it.each([
    ["a hook from a Codex started inside the seat", () => [...paneRows(), { pid: 1250, ppid: 1205, pgid: 1250, tpgid: 1196, executableName: "codex", command: "codex exec resume x", argv: ["codex", "exec", "resume", "x"], startedAt: STARTED }, ...hookRows(1250)]],
    ["a hook that is not beneath the pane's Codex", () => [...paneRows(), ...hookRows(1135)]],
    ["a hook whose process is not in the table", () => paneRows()],
  ])("records no rotation for %s, and the send is refused", async (_name, rows) => {
    const { db, hook, resumed, send, stored, sendText } = setup(rows);
    try {
      resumed();
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null, resume_rotated_process: null });
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("records no rotation for a hook that does not carry the seat's current occupant generation", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, stored } = setup(() => rows);
    try {
      resumed();
      // A generation never registered for the seat is held as uncommitted: the row keeps T1 and the launch's anchor.
      const held = await hook(T2, { generation: "00000000-0000-4000-8000-000000000000" });
      expect(held).toMatchObject({ tokenPersisted: false, code: "generation_uncommitted" });
      expect(stored()).toMatchObject({ resume_token: T1, resume_rotated_from: T1 });
      await hook(T3, { generation: undefined });
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null });
    } finally { db.close(); }
  });

  it.each([
    ["a generation a launch has replaced", (s: ReturnType<typeof setup>) => s.relaunch(), 409],
    ["a generation followed by an adoption of the same process", (s: ReturnType<typeof setup>) => s.adopt(), 200],
  ] as const)("records no rotation for a hook of %s", async (_name, change, status) => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const world = setup(() => rows);
    try {
      world.resumed();
      change(world);
      await world.hook(T2, { status });
      expect(world.stored().resume_rotated_from).toBe(status === 409 ? T1 : null);
      if (status === 200) expect(await world.send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
    } finally { world.db.close(); }
  });

  it.each([
    ["a new process naming the old conversation", () => [...paneRows(["resume", T1], 1400, "Wed Sep 30 01:00:00 2026")]],
    ["a reused pid with another start time", () => [...paneRows(["resume", T1], 1205, "Wed Sep 30 01:00:00 2026")]],
    ["the recorded process naming a different conversation", () => [...paneRows(["resume", T3])]],
  ])("still refuses %s after the rotation was recorded", async (_name, after) => {
    let rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText } = setup(() => rows);
    try {
      resumed();
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: T1 });
      rows = after();
      expect(await send()).toMatchObject({ ok: false, sent: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("refuses when only a launcher names the earlier conversation and the deepest process's arguments are unreadable", async () => {
    let rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText } = setup(() => rows);
    try {
      resumed();
      await hook(T2);
      expect(stored().resume_rotated_from).toBe(T1);
      rows = paneRows().map((row) => row.pid === 1199 ? { ...row, executableName: "codex", argv: ["/opt/bin/codex", "resume", T1] }
        : row.pid === 1205 ? { ...row, argv: undefined } : row);
      expect(await send()).toMatchObject({ ok: false, sent: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("records nothing for a fresh launch, whose argv names no conversation, and still delivers", async () => {
    const rows = [...paneRows([]), ...hookRows(1205)];
    const { db, hook, send, stored } = setup(() => rows, { stored: T1 });
    try {
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null });
      expect(await send()).toMatchObject({ ok: true });
    } finally { db.close(); }
  });

  it("drops the rotation when the stored conversation changes by another route", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, stored } = setup(() => rows);
    try {
      resumed();
      await hook(T2);
      new SessionRegistry(db).updateResumeToken((db.prepare("SELECT id FROM sessions").get() as { id: string }).id, "codex_id", T3, "hook");
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null, resume_rotated_process: null });
    } finally { db.close(); }
  });

  it("records no rotation for a seat whose launch recorded no process (restored, restarted in place or resumed before this change), and refuses", async () => {
    // Not even an ordinary hook of that process, reporting the stored conversation, makes it the anchor.
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumeHook, send, stored, sendText } = setup(() => rows);
    try {
      await resumeHook();
      expect(stored().resume_rotated_from).toBeNull();
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null, resume_rotated_process: null });
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it("records no rotation for a process that replaced the one the launch recorded (a restart in place), and refuses", async () => {
    let rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, sendText } = setup(() => rows);
    try {
      resumed();
      rows = [...paneRows(["resume", T1], 1400, "Wed Sep 30 01:00:00 2026"), ...hookRows(1400)];
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null, resume_rotated_process: null });
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
      expect(sendText).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it.each(["before", "after"] as const)("records no rotation for a delayed hook read after the record moved to a replacement (process table read %s the replacement)", async (read) => {
    let rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, launchAnchor, listProcesses } = setup(() => rows);
    let release: () => void = () => {};
    try {
      resumed();
      const calls = listProcesses.mock.calls.length;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const before = [...rows];
      listProcesses.mockImplementationOnce(async () => { await gate; return read === "before" ? before : rows; });
      const delayed = hook(T2);
      for (let i = 0; i < 50 && listProcesses.mock.calls.length === calls; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(listProcesses.mock.calls.length).toBe(calls + 1);
      const later = "Wed Sep 30 01:00:00 2026";
      rows = paneRows(["resume", T1], 1500, later);
      expect(launchAnchor({ pid: 1500, startedAt: later })).toBe(true);
      release();
      await delayed;
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null, resume_rotated_process: null });
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
    } finally { release(); db.close(); }
  });

  it("records no rotation for a report read against a conversation the seat has since left (two overlapping /clear)", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, listProcesses } = setup(() => rows);
    let release: () => void = () => {};
    try {
      resumed();
      const calls = listProcesses.mock.calls.length;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const impl = listProcesses.getMockImplementation()!;
      listProcesses.mockImplementationOnce(async () => { await gate; return impl(); });
      const early = hook(T2);
      for (let i = 0; i < 50 && listProcesses.mock.calls.length === calls; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(listProcesses.mock.calls.length).toBe(calls + 1);
      expect(await hook(T3)).toMatchObject({ tokenPersisted: true });
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: T1 });
      release();
      await early;
      // The early report was read against T1, which the seat has left: it cannot vouch for a rotation any more.
      expect(stored().resume_rotated_from).toBeNull();
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
    } finally { release(); db.close(); }
  });

  it("records the process a resume launch proved only for the stored conversation", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, stored, launchAnchor } = setup(() => rows, { stored: T3 });
    try {
      expect(launchAnchor({ pid: 1205, startedAt: STARTED })).toBe(false);
      expect(stored().resume_rotated_from).toBeNull();
    } finally { db.close(); }
  });

  it("records no rotation for a hook whose generation was adopted while its process was read", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, hook, resumed, send, stored, adopt, listProcesses } = setup(() => rows);
    let release: () => void = () => {};
    try {
      resumed();
      const calls = listProcesses.mock.calls.length;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const impl = listProcesses.getMockImplementation()!;
      listProcesses.mockImplementationOnce(async () => { await gate; return impl(); });
      const waiting = hook(T2);
      for (let i = 0; i < 50 && listProcesses.mock.calls.length === calls; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      expect(listProcesses.mock.calls.length).toBe(calls + 1);
      adopt();
      release();
      await waiting;
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null, resume_rotated_process: null });
      expect(await send()).toMatchObject({ ok: false, reason: "target_runtime_unverified" });
    } finally { release(); db.close(); }
  });

  describe("an on-demand identity check while a /clear moves the stored conversation", () => {
    const dropped = { ok: false, reason: "tmux_unavailable" };
    /** The check lists the pane (1), reads the process table, then lists the pane again to see the process is unchanged (2). */
    const lands = (call: number, hookAt: () => Promise<unknown>) => { let n = 0; return async () => { n += 1; if (n === call) await hookAt(); }; };

    it("publishes no verdict for a rotation-less seat whose conversation moves before the check's first pane listing returns", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, hook, identity, stored, verdicts } = setup(() => rows, { listPanesGate: (call) => during(call) });
      try {
        expect(await identity()).toMatchObject({ ok: true, nativeProcess: { pid: 1205 } });
        const before = verdicts();
        during = lands(1, () => hook(T2));
        const result = await identity();
        expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: null });
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { db.close(); }
    });

    it("publishes no verdict when the conversation moved after the caller read the token and before the check began", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      const { db, hook, identity, stored, verdicts } = setup(() => rows);
      try {
        expect(await identity()).toMatchObject({ ok: true });
        const before = verdicts();
        await hook(T2);
        expect(stored()).toMatchObject({ resume_token: T2 });
        expect(await identity(T1)).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { db.close(); }
    });

    it("publishes no verdict, and no attention state, when a first /clear lands while the check re-reads the pane; the next check verifies", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, hook, resumed, identity, stored, verdicts } = setup(() => rows, { listPanesGate: (call) => during(call) });
      try {
        resumed();
        const before = verdicts();
        during = lands(2, () => hook(T2));
        const result = await identity();
        expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: T1 });
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
        during = async () => {};
        expect(await identity()).toMatchObject({ ok: true, nativeProcess: { pid: 1205 } });
      } finally { db.close(); }
    });

    it("publishes no verdict when a second /clear lands while the check re-reads the pane", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, hook, resumed, identity, stored, verdicts } = setup(() => rows, { listPanesGate: (call) => during(call) });
      try {
        resumed();
        await hook(T2);
        expect(await identity()).toMatchObject({ ok: true });
        const before = verdicts();
        during = lands(2, () => hook(T3));
        const result = await identity();
        expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null });
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
        // A check made after the second /clear refuses it, as before.
        during = async () => {};
        expect(await identity()).toMatchObject({ ok: false, reason: "identity_unverified" });
      } finally { db.close(); }
    });

    it("publishes no verdict when an operator sets the same token while the check re-reads the pane (the rotation no longer stands)", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, hook, resumed, identity, stored, verdicts } = setup(() => rows, { listPanesGate: (call) => during(call) });
      try {
        resumed();
        await hook(T2);
        expect(await identity()).toMatchObject({ ok: true, nativeProcess: { pid: 1205 } });
        const before = verdicts();
        // The same conversation, now on the operator's word: the stored token is unchanged and the hook-recorded rotation stops standing.
        during = lands(2, async () => {
          const sessionId = (db.prepare("SELECT id FROM sessions").get() as { id: string }).id;
          new SessionRegistry(db).updateResumeToken(sessionId, "codex_id", T2, "operator");
        });
        const result = await identity();
        expect(stored()).toMatchObject({ resume_token: T2, resume_provenance: "operator" });
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { db.close(); }
    });

    /** Makes the check's reads of the seat's stored conversation and rotation throw until the returned function is called. */
    const failStoredReads = (db: { prepare: (sql: string) => unknown }, times = Infinity) => {
      const real = db.prepare.bind(db);
      let left = times;
      db.prepare = ((sql: string) => { if (left > 0 && /resume_rotated_from[^]*FROM sessions WHERE node_id/.test(sql)) { left -= 1; throw new Error("injected read failure"); } return real(sql); }) as typeof db.prepare;
      return () => { db.prepare = real as typeof db.prepare; };
    };

    // The starting record is read before the check's first await; each change below lands in one of the check's waits.
    const restores: Array<() => void> = [];
    afterEach(() => { while (restores.length) restores.pop()!(); });
    const waits = ["the first pane listing", "the pane PID read", "the pane foreground command read", "the second pane listing"] as const;
    const changes = {
      "a NULL token": (t: { db: { prepare: (sql: string) => { run: () => unknown } } }) => { t.db.prepare("UPDATE sessions SET resume_token = NULL").run(); },
      "an empty token": (t: { db: { prepare: (sql: string) => { run: () => unknown } } }) => { t.db.prepare("UPDATE sessions SET resume_token = ''").run(); },
      // The record's row is not there when the check reads it again (every other read of the seat is left alone).
      "a missing row": (t: { db: { prepare: (sql: string) => unknown } }) => {
        const real = t.db.prepare.bind(t.db);
        t.db.prepare = ((sql: string) => (/resume_rotated_from[^]*FROM sessions WHERE node_id/.test(sql) ? { get: () => undefined } : real(sql))) as typeof t.db.prepare;
        restores.push(() => { t.db.prepare = real as typeof t.db.prepare; });
      },
      "a newer row with no token": (t: { newSessionRow: () => unknown }) => { t.newSessionRow(); },
      // On a seat whose conversation was rotated by /clear: the same token on the operator's word, so the rotation stops standing.
      "an operator's same-token write on a rotated seat": (t: { db: { prepare: (sql: string) => { get: () => unknown } } }) => {
        const sessionId = (t.db.prepare("SELECT id FROM sessions").get() as { id: string }).id;
        new SessionRegistry(t.db as never).updateResumeToken(sessionId, "codex_id", T2, "operator");
      },
    } as const;
    for (const [changeName, change] of Object.entries(changes)) {
      for (const [index, wait] of waits.entries()) {
        it(`publishes no verdict when ${changeName} lands in ${wait}`, async () => {
          const rows = [...paneRows(), ...hookRows(1205)];
          // Counts the check's own waits from the moment the test arms it; the reads the first, unraced check made do not count.
          let armed = false;
          const seen = { list: 0, pid: 0, command: 0 };
          let tools: ReturnType<typeof setup> | undefined;
          const land = async (kind: number, call: number) => { if (kind === index && call === (kind === 3 ? 2 : 1)) await (change as (t: unknown) => unknown)(tools); };
          tools = setup(() => rows, {
            listPanesGate: async () => { if (!armed) return; seen.list += 1; await land(seen.list === 1 ? 0 : 3, seen.list === 1 ? 1 : seen.list); },
            panePidGate: async () => { if (!armed) return; seen.pid += 1; await land(1, seen.pid); },
            paneCommandGate: async () => { if (!armed) return; seen.command += 1; await land(2, seen.command); },
          });
          const rotated = changeName.includes("rotated seat");
          try {
            if (rotated) { tools.resumed(); await tools.hook(T2); }
            expect(await tools.identity()).toMatchObject({ ok: true, nativeProcess: { pid: 1205 } });
            const before = tools.verdicts();
            armed = true;
            const result = await tools.identity(rotated ? T2 : T1);
            expect(result).toMatchObject(dropped);
            expect(tools.verdicts()).toBe(before);
          } finally { tools.db.close(); }
        });
      }
    }

    it("publishes no verdict when the stored conversation cannot be read again after the second pane listing", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, identity, verdicts } = setup(() => rows, { listPanesGate: (call) => during(call) });
      let restore = () => {};
      try {
        expect(await identity()).toMatchObject({ ok: true, nativeProcess: { pid: 1205 } });
        const before = verdicts();
        during = lands(2, async () => { restore = failStoredReads(db); });
        const result = await identity(T1);
        restore();
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { restore(); db.close(); }
    });

    it("publishes no verdict when the starting read fails and the record had moved before it could be read again", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      const { db, hook, identity, stored, verdicts } = setup(() => rows);
      let restore = () => {};
      try {
        expect(await identity()).toMatchObject({ ok: true });
        const before = verdicts();
        await hook(T2);
        expect(stored()).toMatchObject({ resume_token: T2 });
        restore = failStoredReads(db, 1);
        const result = await identity(T1);
        restore();
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { restore(); db.close(); }
    });

    // A check that started with no stored conversation, the caller having passed a token: the seat's latest row has no token
    // at the start (a newer launch, or the token cleared), and one lands during the check.
    for (const [index, wait] of waits.entries()) {
      for (const [landed, token] of [["a different token", T2], ["a token that is not the caller's and not a rotation", "019aaaaa-0000-7000-8000-000000000002"]] as const) {
        it(`publishes no verdict when ${landed} lands on a row that had none, in ${wait}`, async () => {
          const rows = [...paneRows(), ...hookRows(1205)];
          let armed = false;
          const seen = { list: 0, pid: 0, command: 0 };
          let tools: ReturnType<typeof setup> | undefined;
          const land = async (kind: number, call: number) => {
            if (kind === index && call === (kind === 3 ? 2 : 1)) tools!.db.prepare("UPDATE sessions SET resume_token = ?, resume_type = 'codex_id'").run(token);
          };
          tools = setup(() => rows, {
            stored: null,
            listPanesGate: async () => { if (!armed) return; seen.list += 1; await land(seen.list === 1 ? 0 : 3, seen.list === 1 ? 1 : seen.list); },
            panePidGate: async () => { if (!armed) return; seen.pid += 1; await land(1, seen.pid); },
            paneCommandGate: async () => { if (!armed) return; seen.command += 1; await land(2, seen.command); },
          });
          try {
            const before = tools.verdicts();
            armed = true;
            const result = await tools.identity(T1);
            expect(result).toMatchObject(dropped);
            expect(tools.verdicts()).toBe(before);
          } finally { tools.db.close(); }
        });
      }
    }

    it("still publishes when the caller's own token lands on a row that had none, during the check (as the published head did)", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, identity } = setup(() => rows, { stored: null, listPanesGate: (call) => during(call) });
      try {
        during = lands(2, async () => { db.prepare("UPDATE sessions SET resume_token = ?, resume_type = 'codex_id'").run(T1); });
        expect(await identity(T1)).toMatchObject({ ok: true });
      } finally { db.close(); }
    });

    it("still publishes when the stored token differs from the caller's at the start and becomes the caller's during the check (as the published head did)", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, identity } = setup(() => rows, { stored: T2, listPanesGate: (call) => during(call) });
      try {
        during = lands(2, async () => { db.prepare("UPDATE sessions SET resume_token = ?, resume_type = 'codex_id'").run(T1); });
        expect(await identity(T1)).toMatchObject({ ok: true });
      } finally { db.close(); }
    });

    it("discards a check whose caller passed a token when no stored conversation is found at the start or at the end", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      const { db, identity, verdicts } = setup(() => rows, { stored: null });
      try {
        const before = verdicts();
        expect(await identity(T1)).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { db.close(); }
    });

    // The ordinary check's rotation is the one read at the start. A rotation that lands on an empty row during the check
    // does not authorize a process that names the earlier conversation, whether it stays or goes.
    for (const [index, wait] of waits.entries()) {
      for (const afterwards of ["stays", "is gone again"] as const) {
        it(`publishes no verdict for a process naming the earlier conversation when a rotation lands in ${wait} on a row that had none and ${afterwards}`, async () => {
          const rows = [...paneRows(), ...hookRows(1205)];
          let armed = false;
          const seen = { list: 0, pid: 0, command: 0 };
          let tools: ReturnType<typeof setup> | undefined;
          const rotation = JSON.stringify({ pid: 1205, startedAt: STARTED });
          const land = async (kind: number, call: number) => {
            if (kind === index && call === (kind === 3 ? 2 : 1)) tools!.db.prepare("UPDATE sessions SET resume_token = ?, resume_type = 'codex_id', resume_provenance = 'hook', resume_rotated_from = ?, resume_rotated_process = ?").run(T2, T1, rotation);
            if (afterwards === "is gone again" && kind === 3 && call === 2) tools!.db.prepare("UPDATE sessions SET resume_token = NULL, resume_provenance = NULL, resume_rotated_from = NULL, resume_rotated_process = NULL").run();
          };
          tools = setup(() => rows, {
            stored: null,
            listPanesGate: async () => { if (!armed) return; seen.list += 1; await land(seen.list === 1 ? 0 : 3, seen.list === 1 ? 1 : seen.list); },
            panePidGate: async () => { if (!armed) return; seen.pid += 1; await land(1, seen.pid); },
            paneCommandGate: async () => { if (!armed) return; seen.command += 1; await land(2, seen.command); },
          });
          try {
            const before = tools.verdicts();
            armed = true;
            const result = await tools.identity(T2);
            expect(result).toMatchObject(dropped);
            expect(tools.verdicts()).toBe(before);
          } finally { tools.db.close(); }
        });
      }
    }

    it("discards a check when a stored empty string stands in for the token throughout (the published head rejected it)", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      const { db, identity, verdicts } = setup(() => rows, { stored: null });
      try {
        db.prepare("UPDATE sessions SET resume_token = ''").run();
        const before = verdicts();
        expect(await identity(T1)).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { db.close(); }
    });

    // A caller with no token reads no record, as on the published head: the stored conversation it started from may change
    // or go during the check and the check still publishes.
    for (const [landed, sql] of [["a different token", "UPDATE sessions SET resume_token = '" + T2 + "'"], ["a NULL token", "UPDATE sessions SET resume_token = NULL"]] as const) {
      it(`leaves a caller with no token as it was when a stored token becomes ${landed} during the check`, async () => {
        const rows = [...paneRows([]), ...hookRows(1205)];
        let during: (call: number) => Promise<unknown> = async () => {};
        const { db, tokenless, verdicts } = setup(() => rows, { listPanesGate: (call) => during(call) });
        try {
          during = lands(2, async () => { db.prepare(sql).run(); });
          expect(await tokenless()).toMatchObject({ ok: true });
          expect(verdicts()).toContain("verified");
        } finally { db.close(); }
      });
    }

    it("leaves a caller with no token as it was when a token lands on a row that had none during the check", async () => {
      const rows = [...paneRows([]), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, tokenless } = setup(() => rows, { stored: null, listPanesGate: (call) => during(call) });
      try {
        during = lands(2, async () => { db.prepare("UPDATE sessions SET resume_token = ?, resume_type = 'codex_id'").run(T2); });
        expect((await tokenless()).ok).toBe(true);
      } finally { db.close(); }
    });

    it("discards a check that started without a stored conversation when the record cannot be read at the end", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, identity, verdicts } = setup(() => rows, { stored: null, listPanesGate: (call) => during(call) });
      let restore = () => {};
      try {
        const before = verdicts();
        during = lands(2, async () => { restore = failStoredReads(db); });
        const result = await identity(T1);
        restore();
        expect(result).toMatchObject(dropped);
        expect(verdicts()).toBe(before);
      } finally { restore(); db.close(); }
    });

    it("leaves an exact-resume caller's check as it was when the stored conversation moves meanwhile", async () => {
      const rows = [...paneRows(), ...hookRows(1205)];
      let during: (call: number) => Promise<unknown> = async () => {};
      const { db, hook, exactIdentity, stored } = setup(() => rows, { listPanesGate: (call) => during(call) });
      try {
        during = lands(2, () => hook(T2));
        expect(await exactIdentity(T1)).toMatchObject({ ok: true, nativeProcess: { pid: 1205 } });
        expect(stored()).toMatchObject({ resume_token: T2 });
      } finally { db.close(); }
    });
  });

  it("still accepts the recorded process after the daemon reopened the database (the process is unchanged, the record is the daemon's own)", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const dir = mkdtempSync(join(tmpdir(), "codex-restart-"));
    const { db, hook, resumed, stored, reopen } = setup(() => rows, { file: join(dir, "rows.sqlite") });
    const reopened: Array<{ db: Database.Database }> = [];
    try {
      resumed();
      await hook(T2);
      expect(stored()).toMatchObject({ resume_token: T2, resume_rotated_from: T1 });
      // The rotation is in the file; the original handle is closed, then the file is opened again by a new registry and a new transport.
      const restarted = reopen();
      reopened.push(restarted);
      expect(restarted.stored()).toMatchObject({ resume_token: T2, resume_rotated_from: T1, resume_rotated_process: JSON.stringify({ pid: 1205, startedAt: STARTED }) });
      expect(await restarted.send()).toMatchObject({ ok: true });
    } finally { for (const r of reopened) r.db.close(); db.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it("records no rotation when the report's own write is refused by a higher-ranked record", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, resumed, stored } = setup(() => rows);
    try {
      const sessionId = (db.prepare("SELECT id FROM sessions").get() as { id: string }).id;
      const registry = new SessionRegistry(db);
      registry.updateResumeToken(sessionId, "codex_id", T1, "operator");
      resumed();
      const process = { pid: 1205, startedAt: STARTED };
      // The evidence is valid (the process names the stored conversation and is the recorded one), so only the refused token write stands
      // in the way of a rotation. A rotation write of the same values would leave the row unchanged, so a trigger that aborts any
      // such write shows it.
      db.exec("CREATE TEMP TRIGGER no_rotation_write BEFORE UPDATE OF resume_rotated_from, resume_rotated_process ON sessions "
        + "BEGIN SELECT RAISE(ABORT, 'rotation columns written'); END");
      expect(registry.recordCodexHookSessionIdentity(sessionId, "codex_id", T2, { token: T1, process, storedToken: T1 })).toBe(false);
      expect(stored()).toMatchObject({ resume_token: T1, resume_provenance: "operator", resume_rotated_from: T1, resume_rotated_process: JSON.stringify(process) });
    } finally { db.close(); }
  });

  it("writes the token but no rotation at the registry for process evidence that is not the recorded process", async () => {
    const rows = [...paneRows(), ...hookRows(1205)];
    const { db, resumed, stored } = setup(() => rows);
    try {
      resumed();
      const sessionId = (db.prepare("SELECT id FROM sessions").get() as { id: string }).id;
      new SessionRegistry(db).recordCodexHookSessionIdentity(sessionId, "codex_id", T3,
        { token: T1, process: { pid: 1400, startedAt: "Wed Sep 30 01:00:00 2026" }, storedToken: T1 });
      expect(stored()).toMatchObject({ resume_token: T3, resume_rotated_from: null, resume_rotated_process: null });
    } finally { db.close(); }
  });
});
