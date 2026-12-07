import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { withCommunityHarnessResolver } from "../src/adapters/community-harness-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import { ResumeMetadataRefresher } from "../src/domain/resume-metadata-refresher.js";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

// #4551: a harness that names its conversation only at its first prompt writes its launch result after the launch wait.
// The refresh before a snapshot reads that attempt's late record into the seat's empty resume token.
describe("a community harness whose launch result arrives after the launch wait", () => {
  const SEAT = "agy-critic@late";
  let home: string;
  let previousHome: string | undefined;
  let db: Database.Database;
  let tmux: TmuxAdapter;
  let sendShellCommand: ReturnType<typeof vi.fn>;
  let app: ReturnType<typeof createTestApp>;
  let rigId: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "community-late-"));
    previousHome = process.env.OPENRIG_HOME;
    process.env.OPENRIG_HOME = home;
    const presets = join(home, "community-harnesses");
    mkdirSync(presets);
    writeFileSync(join(presets, "synth.yaml"), "format: 1\nname: synth\ncommand: synth-launch\nmaintainer: Example\nlimits: []\nlaunch_result: true\nresume: true\n");
    const alive = new Set<string>();
    sendShellCommand = vi.fn(async () => ({ ok: true as const }));
    tmux = {
      createSession: vi.fn(async (name: string) => { alive.add(name); return { ok: true }; }),
      killSession: vi.fn(async (name: string) => { alive.delete(name); return { ok: true }; }),
      hasSession: vi.fn(async (name: string) => alive.has(name)),
      probeSession: vi.fn(async (name: string) => ({ state: alive.has(name) ? "present" : "absent" })),
      listSessions: vi.fn(async () => [...alive].map(name => ({ name, windows: 1, created: "", attached: false }))),
      listWindows: vi.fn(async () => []),
      listPanes: vi.fn(async (name: string) => alive.has(name) ? [{ id: "%1", index: 0, cwd: home, width: 80, height: 24, active: true }] : []),
      getPanePid: vi.fn(async () => 1234),
      getPaneCommand: vi.fn(async () => "node"),
      sendText: vi.fn(async () => ({ ok: true })),
      sendKeys: vi.fn(async () => ({ ok: true })),
      setSessionOption: vi.fn(async () => ({ ok: true })),
      startServer: vi.fn(async () => ({ ok: true })),
      capturePaneContent: vi.fn(async () => "synthetic harness"),
      sendShellCommand,
    } as unknown as TmuxAdapter;
    db = createFullTestDb();
    const adapters = withCommunityHarnessResolver({} as Record<string, RuntimeAdapter>,
      { tmux, presetsDir: () => presets, launchResultWait: { timeoutMs: 20, intervalMs: 10 } });
    app = createTestApp(db, { tmux, adapters });

    const rig = app.rigRepo.createRig("late");
    rigId = rig.id;
    db.prepare("INSERT INTO pods (id, rig_id, label) VALUES ('p1', ?, 'Agy')").run(rig.id);
    const node = app.rigRepo.addNode(rig.id, "agy.critic", { runtime: "synth", podId: "p1", cwd: home });
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, '[]', '[]', '[]', 'synth')")
      .run(node.id);
    const earlier = app.sessionRegistry.registerSession(node.id, SEAT);
    app.sessionRegistry.recordCommunityHarnessSelection(earlier.id, "synth");
    app.sessionRegistry.updateStatus(earlier.id, "detached");
  });

  afterEach(() => {
    db.close();
    if (previousHome === undefined) delete process.env.OPENRIG_HOME; else process.env.OPENRIG_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  /** Launch the seat fresh; its launcher writes nothing yet. Returns how it writes this attempt's record later. */
  async function launch(stop = false) {
    const response = await app.app.request(`/api/seat/launch/${encodeURIComponent(SEAT)}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ fresh: true, stop, reason: "test" }) });
    const data = await response.json() as Record<string, unknown>;
    expect(data, JSON.stringify(data)).toMatchObject({ ok: true });
    const command = sendShellCommand.mock.calls.at(-1)![1] as string;
    const file = /OPENRIG_LAUNCH_RESULT='([^']+)'/.exec(command)![1]!;
    const attempt = /OPENRIG_LAUNCH_ATTEMPT=(\S+)/.exec(command)![1]!;
    return (nativeRef: string) => writeFileSync(file, JSON.stringify({ format: 1, attempt, harness: "synth", nativeRef, producer: "synth-launch 1.0" }));
  }

  const refresh = (opts?: { fillNullOnly?: boolean }) => new ResumeMetadataRefresher({ sessionRegistry: app.sessionRegistry, tmuxAdapter: tmux })
    .refresh(app.sessionRegistry.getLatestLiveSessions(rigId), opts);
  const identity = () => db.prepare("SELECT resume_type, resume_token, resume_provenance FROM sessions ORDER BY id DESC LIMIT 1").get();

  it.each([["a snapshot", { fillNullOnly: true }], ["teardown", undefined]] as const)(
    "fills the seat's empty resume token at the refresh before %s", async (_case, opts) => {
      const report = await launch();
      expect(identity()).toMatchObject({ resume_token: null });
      report("chat-late");
      await refresh(opts);
      expect(identity()).toEqual({ resume_type: "community:synth", resume_token: "chat-late", resume_provenance: "launcher" });
    });

  it("keeps a token recorded while the refresh's session list was stale", async () => {
    const report = await launch();
    const stale = app.sessionRegistry.getLatestLiveSessions(rigId);
    const sessionId = (db.prepare("SELECT id FROM sessions ORDER BY id DESC LIMIT 1").get() as { id: string }).id;
    app.sessionRegistry.updateResumeToken(sessionId, "community:synth", "chat-hook", "hook");
    report("chat-late");
    await new ResumeMetadataRefresher({ sessionRegistry: app.sessionRegistry, tmuxAdapter: tmux }).refresh(stale, { fillNullOnly: true });
    expect(identity()).toEqual({ resume_type: "community:synth", resume_token: "chat-hook", resume_provenance: "hook" });
  });

  it("never takes a replaced agent's late record", async () => {
    const replaced = await launch();
    const current = await launch(true);
    replaced("chat-replaced");
    await refresh({ fillNullOnly: true });
    expect(identity()).toMatchObject({ resume_token: null });
    current("chat-current");
    await refresh({ fillNullOnly: true });
    expect(identity()).toMatchObject({ resume_token: "chat-current" });
  });
});
