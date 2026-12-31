import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { promisify } from "node:util";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { DiscoveryRepository } from "../src/domain/discovery-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { SeatHandoverService } from "../src/domain/seat-handover-service.js";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { SEAT_LAUNCH_DIR_ENV, SeatLaunchEnvironment, launchDirEnv, recordSeatFolderEnvInSession, recordSeatIdentityInSession, seatFolderEnvWarning, seatFolderEnvWarningIn } from "../src/domain/seat-launch-environment.js";
import { SEAT_NODE_ENV, SEAT_PROJECT_DIR_ENV } from "../src/domain/claude-core-plugin-env.js";
import { durableNodeExecutable } from "../src/domain/durable-node-executable.js";

// #3870: the tmux session's stored copy of the seat-folder variables (OPENRIG_SEAT_LAUNCH_DIR, OPENRIG_SEAT_PROJECT_DIR)
// follows the seat's latest launch. A launch that respawns a pane gives the new process its values with `-e`, which tmux
// doesn't store in the session, so what starts there later (a Codex restart in place respawns bare, with only its launch
// dir; a new pane) would otherwise start from an earlier launch's folder. Spec:
// https://github.com/mvschwarz/openrig/issues/3870#issuecomment-7148891661. These run the real launcher and handover on a
// private tmux server.

describe.skipIf(process.platform === "win32")("seat-folder variables in the tmux session (private tmux server)", () => {
  const pexec = promisify(execFile);
  const tmuxBin = (() => { try { return execFileSync("sh", ["-c", "command -v tmux"], { encoding: "utf8" }).trim() || null; } catch { return null; } })();
  const available = tmuxBin !== null;
  const root = join(realpathSync(mkdtempSync(join(tmpdir(), "seat-folder-env-"))), "with space");
  const socket = join(root, "tmux.sock");
  const bin = join(root, "bin");
  const state = join(root, "state");
  const home = join(root, "home");
  const pluginsDir = join(root, "plugins");
  const vendored = join(pluginsDir, "openrig-core");
  const serverEnv: NodeJS.ProcessEnv = { PATH: [bin, ...(tmuxBin ? [dirname(tmuxBin)] : []), "/usr/bin", "/bin"].join(":"), HOME: home, SHELL: "/bin/sh", TERM: "xterm" };
  const tmux = async (args: string[]) => (await pexec("tmux", ["-S", socket, "-f", "/dev/null", ...args], { env: serverEnv })).stdout;
  const shellExec = async (cmd: string) => {
    // The handover also signals the retiree's shell (kill -HUP/-KILL <pid>) when it doesn't exit by itself.
    const line = cmd.startsWith("tmux ") ? `tmux -S ${shellQuote(socket)} -f /dev/null ${cmd.slice(5)}` : cmd;
    return (await pexec("sh", ["-c", line], { env: serverEnv })).stdout;
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const dbs: ReturnType<typeof createFullTestDb>[] = [];
  let counter = 0;
  /** Prints "launch dir|project dir|pwd" as the process running it saw them, into its one argument. */
  const record = join(root, "record.sh");
  /** Prints OPENRIG_PERMISSION_POLICY (or "absent") as the process running it saw it, into its one argument. */
  const policyRecord = join(root, "policy-record.sh");

  beforeAll(async () => {
    for (const dir of [bin, state, home, join(vendored, ".claude-plugin")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(vendored, ".claude-plugin", "plugin.json"), "{}");
    writeFileSync(record, `printf '%s|%s|%s' "\${${SEAT_LAUNCH_DIR_ENV}-absent}" "\${${SEAT_PROJECT_DIR_ENV}-absent}" "$(pwd)" > "$1.part" && mv "$1.part" "$1"\n`);
    writeFileSync(policyRecord, `printf '%s' "\${OPENRIG_PERMISSION_POLICY-absent}" > "$1.part" && mv "$1.part" "$1"\n`);
    if (available) await tmux(["new-session", "-d", "-s", "anchor", "sleep 600"]);
  });
  afterEach(() => { vi.restoreAllMocks(); for (const db of dbs.splice(0)) db.close(); });
  afterAll(async () => {
    await tmux(["kill-server"]).catch(() => {});
    rmSync(join(root, ".."), { recursive: true, force: true });
  });

  const seatFolder = (name: string) => { const dir = join(root, "seats", name); mkdirSync(dir, { recursive: true }); return dir; };
  const sessionValue = async (session: string, name: string) => (await tmux(["show-environment", "-t", `=${session}`, name])).trim();

  /** A Codex seat launched in `a` through the real NodeLauncher, with openrig-core selected (persisted, as the handover
   *  reads it) or not, plus a handover service on the same server whose Codex adapter starts nothing. */
  async function codexSeat(a: string | null, opts: { selectsCore?: boolean; inheritTmuxEnvironment?: boolean } = {}) {
    const selectsCore = opts.selectsCore ?? true;
    const db = createFullTestDb(); dbs.push(db);
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const rig = rigRepo.createRig(`seat-folder-${++counter}`);
    const node = rigRepo.addNode(rig.id, "dev.impl", { runtime: "codex", ...(a ? { cwd: a } : {}) });
    if (selectsCore) {
      db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'codex')")
        .run(node.id, JSON.stringify([{ category: "plugin", absolutePath: vendored }]));
    }
    const tmuxAdapter = new TmuxAdapter(shellExec);
    tmuxAdapter.launchEnvironment = () => ({ inheritTmuxEnvironment: opts.inheritTmuxEnvironment ?? false, env: {} });
    const sessionEnv = { OPENRIG_HOME: state, PATH: `${bin}:/usr/bin:/bin`, HOME: home };
    const launcher = new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter, sessionEnv, pluginsDir });
    const session = `dev-impl@seat-folder-${counter}`;
    const launched = await launcher.launchNode(rig.id, "dev.impl", { sessionName: session, pluginPaths: selectsCore ? [vendored] : [] });
    expect(launched.ok, JSON.stringify(launched)).toBe(true);
    const pane = (await tmux(["list-panes", "-t", `=${session}:`, "-F", "#{pane_id}"])).trim();
    const incumbent = sessionRegistry.getSessionsForRig(rig.id)[0]!;
    sessionRegistry.updateStartupStatus(incumbent.id, "ready", new Date("2026-12-01T09:00:00Z").toISOString());
    sessionRegistry.updateResumeToken(incumbent.id, "codex_id", "synthetic-parent", "scrape");
    let next = 0;
    const codex = {
      runtime: "codex",
      async launchHarness() { return { ok: true, resumeToken: `synthetic-next-${++next}`, resumeType: "codex_id" }; },
      async checkReady() { return { ready: true }; },
    };
    const service = new SeatHandoverService({ db, rigRepo, sessionRegistry, discoveryRepo: new DiscoveryRepository(db), eventBus,
      tmuxAdapter, runtimeAdapters: { codex: codex as never }, sessionEnv, pluginsDir,
      predecessorRecapResolver: () => ({ recap: [], recordPath: join(root, "none.jsonl") }), readinessTimeoutMs: 3000, sleep });
    /** The pane's shell ends on the handover's stop, as an agent does. */
    const graceful = async () => {
      await tmux(["send-keys", "-t", pane, "-l", "--", "trap 'exit 0' TERM"]);
      await tmux(["send-keys", "-t", pane, "Enter"]);
      await sleep(200);
    };
    const handover = async (into: string | null, check: { expectOk?: boolean } = {}) => {
      await graceful();
      if (into !== null) expect(rigRepo.setNodeCwd(node.id, into, rigRepo.getRig(rig.id)!.nodes[0]!.cwd ?? null)).toBe(true);
      else db.prepare("UPDATE nodes SET cwd = NULL WHERE id = ?").run(node.id);
      const result = await service.handover({ seatRef: session, reason: "test", source: `fork:${session}`, operator: "orch@seat" });
      expect(result.ok, JSON.stringify(result)).toBe(check.expectOk ?? true);
      return result;
    };
    /** Run the recorder through `start` (given its command) and return what it saw. */
    const recorded = async (name: string, start: (command: string) => Promise<unknown>) => {
      const out = join(root, `seat-folder-${counter}-${name}.txt`);
      await start(`/bin/sh ${shellQuote(record)} ${shellQuote(out)}`);
      for (let i = 0; i < 100 && !existsSync(out); i++) await sleep(50);
      return readFileSync(out, "utf8");
    };
    /** End the pane's shell and respawn it as a Codex restart in place does (seat-restart-in-place.ts): only the launch dir
     *  with -e, the rest from the session. */
    const restartInPlace = (cwd: string) => recorded("restart", async (command) => {
      await tmux(["set-option", "-p", "-t", pane, "remain-on-exit", "on"]);
      await tmux(["send-keys", "-t", pane, "exit", "Enter"]);
      await expect.poll(() => tmuxAdapter.isPaneDead(pane)).toBe(true);
      const respawned = await tmuxAdapter.respawnPane(pane, command, { cwd, groupSeatOf: node.id, launchEnv: launchDirEnv(cwd) });
      expect(respawned.ok, JSON.stringify(respawned)).toBe(true);
    });
    /** A new pane someone opens in the seat's session. */
    const newPane = () => recorded("split", (command) => tmux(["split-window", "-d", "-t", `=${session}:`, command]));
    return { db, rigRepo, sessionRegistry, node, session, pane, tmuxAdapter, launcher, rigId: rig.id, handover, restartInPlace, newPane, graceful };
  }

  it.runIf(available)("spec 4: a Codex restart in place after a handover into B sees B as its project dir and launch dir", async () => {
    const a = seatFolder("restart A"), b = seatFolder("restart B");
    const seat = await codexSeat(a);
    expect(await sessionValue(seat.session, SEAT_PROJECT_DIR_ENV)).toBe(`${SEAT_PROJECT_DIR_ENV}=${a}`);
    await seat.handover(b);
    expect(await sessionValue(seat.session, SEAT_LAUNCH_DIR_ENV)).toBe(`${SEAT_LAUNCH_DIR_ENV}=${b}`);
    expect(await sessionValue(seat.session, SEAT_PROJECT_DIR_ENV)).toBe(`${SEAT_PROJECT_DIR_ENV}=${b}`);
    // Without #3870 this read "B|A|B": the restart's own -e carries the launch dir, the project dir came from the session.
    expect(await seat.restartInPlace(b)).toBe(`${b}|${b}|${b}`);
  }, 60_000);

  it.runIf(available)("spec 1: a new pane in the session after a handover into B starts with B", async () => {
    const a = seatFolder("pane A"), b = seatFolder("pane B");
    const seat = await codexSeat(a);
    await seat.handover(b);
    // The new pane's own folder is tmux's choice; the variables are what matter.
    expect((await seat.newPane()).split("|").slice(0, 2)).toEqual([b, b]);
  }, 60_000);

  it.runIf(available)("spec 1: a kept-pane launch into B records B in the session", async () => {
    const a = seatFolder("kept A"), b = seatFolder("kept B");
    const seat = await codexSeat(a);
    await seat.graceful();
    expect(seat.rigRepo.setNodeCwd(seat.node.id, b, a)).toBe(true);
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl", { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched.ok, JSON.stringify(relaunched)).toBe(true);
    expect(await sessionValue(seat.session, SEAT_LAUNCH_DIR_ENV)).toBe(`${SEAT_LAUNCH_DIR_ENV}=${b}`);
    expect(await sessionValue(seat.session, SEAT_PROJECT_DIR_ENV)).toBe(`${SEAT_PROJECT_DIR_ENV}=${b}`);
    expect(await seat.restartInPlace(b)).toBe(`${b}|${b}|${b}`);
  }, 60_000);

  it.runIf(available)("spec 4: a handover of a seat that no longer selects openrig-core takes the project dir out of the session", async () => {
    const a = seatFolder("plugin A"), b = seatFolder("plugin B");
    const seat = await codexSeat(a);
    seat.db.prepare("DELETE FROM node_startup_context WHERE node_id = ?").run(seat.node.id);
    await seat.handover(b);
    expect(await seat.tmuxAdapter.getSessionEnv(seat.session, SEAT_PROJECT_DIR_ENV)).toBeUndefined();
    expect(await seat.tmuxAdapter.getSessionEnv(seat.session, SEAT_NODE_ENV)).toBeUndefined();
    expect(await seat.restartInPlace(b)).toBe(`${b}|absent|${b}`);
  }, 60_000);

  it.runIf(available)("spec 4: a seat that starts selecting openrig-core gets the project dir and OPENRIG_NODE together in the session", async () => {
    const a = seatFolder("pair A"), b = seatFolder("pair B");
    const seat = await codexSeat(a, { selectsCore: false });
    expect(await seat.tmuxAdapter.getSessionEnv(seat.session, SEAT_NODE_ENV)).toBeUndefined();
    seat.db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, '[]', '[]', 'codex')")
      .run(seat.node.id, JSON.stringify([{ category: "plugin", absolutePath: vendored }]));
    await seat.handover(b);
    // The Codex hooks run only with both; a project dir without the interpreter would leave them silently off.
    expect(await sessionValue(seat.session, SEAT_PROJECT_DIR_ENV)).toBe(`${SEAT_PROJECT_DIR_ENV}=${b}`);
    expect(await seat.tmuxAdapter.getSessionEnv(seat.session, SEAT_NODE_ENV)).toBe(durableNodeExecutable());
  }, 60_000);

  it.runIf(available)("spec 2: with inherit_tmux_environment on, a handover with no saved folder takes both out of the session", async () => {
    const a = seatFolder("inherit A");
    const seat = await codexSeat(a, { inheritTmuxEnvironment: true });
    await seat.handover(null);
    for (const name of [SEAT_LAUNCH_DIR_ENV, SEAT_PROJECT_DIR_ENV]) expect(await seat.tmuxAdapter.getSessionEnv(seat.session, name), name).toBeUndefined();
    const [launch, project] = (await seat.newPane()).split("|");
    expect([launch, project]).toEqual(["absent", "absent"]);
  }, 60_000);

  it.runIf(available)("a handover whose retiree doesn't stop leaves the session's copy as it was", async () => {
    const a = seatFolder("stuck A"), b = seatFolder("stuck B");
    const seat = await codexSeat(a);
    vi.spyOn(seat.tmuxAdapter, "isPaneDead").mockResolvedValue(false);
    const set = vi.spyOn(seat.tmuxAdapter, "setSessionEnv");
    // The pane never reads as ended, so the handover gives up after its stop (and KILL fallback), before the respawn.
    const result = await seat.handover(b, { expectOk: false });
    expect(result.ok).toBe(false);
    expect(set.mock.calls.filter(([, name]) => name === SEAT_LAUNCH_DIR_ENV || name === SEAT_PROJECT_DIR_ENV)).toEqual([]);
    expect(await sessionValue(seat.session, SEAT_LAUNCH_DIR_ENV)).toBe(`${SEAT_LAUNCH_DIR_ENV}=${a}`);
  }, 60_000);

  it.runIf(available)("a session update that fails is a warning on the handover, not a failure", async () => {
    const a = seatFolder("warn A"), b = seatFolder("warn B");
    const seat = await codexSeat(a);
    const real = seat.tmuxAdapter.setSessionEnv.bind(seat.tmuxAdapter);
    vi.spyOn(seat.tmuxAdapter, "setSessionEnv").mockImplementation(async (session, name, value) => {
      if (name === SEAT_PROJECT_DIR_ENV) throw new Error("fixture write failed");
      return real(session, name, value);
    });
    const result = await seat.handover(b);
    expect(result).toMatchObject({ result: { warnings: expect.arrayContaining([expect.stringContaining(SEAT_PROJECT_DIR_ENV)]) } });
    expect(await sessionValue(seat.session, SEAT_LAUNCH_DIR_ENV)).toBe(`${SEAT_LAUNCH_DIR_ENV}=${b}`);
  }, 60_000);

  /** setSessionEnv fails for the project dir, and the respawn after it fails too. */
  const failWriteThenRespawn = (seat: Awaited<ReturnType<typeof codexSeat>>) => {
    const real = seat.tmuxAdapter.setSessionEnv.bind(seat.tmuxAdapter);
    vi.spyOn(seat.tmuxAdapter, "setSessionEnv").mockImplementation(async (session, name, value) => {
      if (name === SEAT_PROJECT_DIR_ENV) throw new Error("fixture write failed");
      return real(session, name, value);
    });
    vi.spyOn(seat.tmuxAdapter, "respawnPane").mockResolvedValue({ ok: false, code: "respawn_failed", message: "fixture respawn failed" } as never);
  };

  it.runIf(available)("a handover whose respawn fails after a failed session update still names the update", async () => {
    const seat = await codexSeat(seatFolder("respawn A"));
    failWriteThenRespawn(seat);
    const result = await seat.handover(seatFolder("respawn B"), { expectOk: false });
    expect(JSON.stringify(result)).toContain("fixture respawn failed");
    expect(JSON.stringify(result)).toContain(`Could not update ${SEAT_PROJECT_DIR_ENV}`);
  }, 60_000);

  it.runIf(available)("a kept-pane launch whose shell can't start after a failed session update still names the update", async () => {
    const a = seatFolder("kept respawn A"), b = seatFolder("kept respawn B");
    const seat = await codexSeat(a);
    await seat.graceful();
    expect(seat.rigRepo.setNodeCwd(seat.node.id, b, a)).toBe(true);
    failWriteThenRespawn(seat);
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl", { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched).toMatchObject({ ok: false, code: "pane_not_respawned",
      warnings: [expect.stringContaining(`Could not update ${SEAT_PROJECT_DIR_ENV}`)] });
  }, 60_000);

  it.runIf(available)("a kept-pane launch whose registration fails after a failed session update still names the update", async () => {
    const a = seatFolder("kept register A"), b = seatFolder("kept register B");
    const seat = await codexSeat(a);
    await seat.graceful();
    expect(seat.rigRepo.setNodeCwd(seat.node.id, b, a)).toBe(true);
    const real = seat.tmuxAdapter.setSessionEnv.bind(seat.tmuxAdapter);
    vi.spyOn(seat.tmuxAdapter, "setSessionEnv").mockImplementation(async (session, name, value) => {
      if (name === SEAT_PROJECT_DIR_ENV) throw new Error("fixture write failed");
      return real(session, name, value);
    });
    // The shell starts; the registration after it fails.
    vi.spyOn(seat.sessionRegistry, "registerSession").mockImplementation(() => { throw new Error("fixture registration failed"); });
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl", { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched).toMatchObject({ ok: false, code: "db_error", message: "fixture registration failed",
      warnings: [expect.stringContaining(`Could not update ${SEAT_PROJECT_DIR_ENV}`)] });
  }, 60_000);

  // PR #4800 / CodeRabbit finding: a keep-pane relaunch gives the replacement pane the new
  // OPENRIG_PERMISSION_POLICY via respawn-pane's `-e` (session-independent), but
  // recordSeatFolderEnvInSession only ever syncs SEAT_FOLDER_ENV_NAMES into the tmux session's
  // own stored environment - never OPENRIG_PERMISSION_POLICY. So the SESSION keeps the old
  // policy, and a later bare new pane in that session (which inherits the session's env, not the
  // replaced pane's) starts with the stale, more permissive value.
  it.runIf(available)("a kept-pane launch with a changed permission policy updates a later new pane in the session too", async () => {
    const a = seatFolder("policy A");
    const seat = await codexSeat(a);
    expect(seat.rigRepo.getRig(seat.rigId)!.nodes[0]!.permissionPolicy).toBeNull();
    seat.rigRepo.setNodePermissionPolicy(seat.node.id, "builtin:yolo");
    await seat.graceful();
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl",
      { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched.ok, JSON.stringify(relaunched)).toBe(true);
    expect(await sessionValue(seat.session, "OPENRIG_PERMISSION_POLICY")).toBe("OPENRIG_PERMISSION_POLICY=builtin:yolo");

    seat.rigRepo.setNodePermissionPolicy(seat.node.id, "builtin:locked");
    await seat.graceful();
    const relockedPane = (await tmux(["list-panes", "-t", `=${seat.session}:`, "-F", "#{pane_id}"])).trim();
    const relocked = await seat.launcher.launchNode(seat.rigId, "dev.impl",
      { sessionName: seat.session, keepPane: relockedPane, pluginPaths: [vendored] });
    expect(relocked.ok, JSON.stringify(relocked)).toBe(true);

    // The relaunched pane itself does get the new value (its own `-e`, independent of the session).
    const paneValue = (await shellExec(`tmux show-environment -t ${shellQuote(relockedPane)} OPENRIG_PERMISSION_POLICY`)).trim();
    expect(paneValue).toBe("OPENRIG_PERMISSION_POLICY=builtin:locked");

    // A brand-new pane in the SAME session inherits the session's own copy, which should also now
    // be builtin:locked - currently fails: the session still holds the stale builtin:yolo.
    const splitOut = join(root, `seat-folder-${counter}-policy-split.txt`);
    await tmux(["split-window", "-d", "-t", `=${seat.session}:`, `/bin/sh ${shellQuote(policyRecord)} ${shellQuote(splitOut)}`]);
    for (let i = 0; i < 100 && !existsSync(splitOut); i++) await sleep(50);
    expect(readFileSync(splitOut, "utf8")).toBe("builtin:locked");
  }, 60_000);

  // repo-owner follow-up on the same PR (mvschwarz, 2026-12-13): the changed-override case above
  // isn't the only one - a REMOVED override (the member drops its own permission_policy entirely,
  // back to having none) must also clear the session's stale copy, not just a changed one.
  it.runIf(available)("a kept-pane launch whose permission-policy override is removed clears the session's copy too", async () => {
    const a = seatFolder("policy removed A");
    const seat = await codexSeat(a);
    seat.rigRepo.setNodePermissionPolicy(seat.node.id, "builtin:yolo");
    await seat.graceful();
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl",
      { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched.ok, JSON.stringify(relaunched)).toBe(true);
    expect(await sessionValue(seat.session, "OPENRIG_PERMISSION_POLICY")).toBe("OPENRIG_PERMISSION_POLICY=builtin:yolo");

    // The member's own override is removed entirely (not changed to another value) - back to none,
    // as dropping the override from the member's spec and re-applying it would do.
    seat.db.prepare("UPDATE nodes SET permission_policy = NULL WHERE id = ?").run(seat.node.id);
    expect(seat.rigRepo.getRig(seat.rigId)!.nodes[0]!.permissionPolicy).toBeNull();
    await seat.graceful();
    const unoverriddenPane = (await tmux(["list-panes", "-t", `=${seat.session}:`, "-F", "#{pane_id}"])).trim();
    const relaunchedAgain = await seat.launcher.launchNode(seat.rigId, "dev.impl",
      { sessionName: seat.session, keepPane: unoverriddenPane, pluginPaths: [vendored] });
    expect(relaunchedAgain.ok, JSON.stringify(relaunchedAgain)).toBe(true);

    // The session's own copy is gone (unset, not left at the stale builtin:yolo).
    expect(await seat.tmuxAdapter.getSessionEnv(seat.session, "OPENRIG_PERMISSION_POLICY")).toBeUndefined();

    // A brand-new pane in that session sees it as absent too, not the stale builtin:yolo.
    const splitOut = join(root, `seat-folder-${counter}-policy-removed-split.txt`);
    await tmux(["split-window", "-d", "-t", `=${seat.session}:`, `/bin/sh ${shellQuote(policyRecord)} ${shellQuote(splitOut)}`]);
    for (let i = 0; i < 100 && !existsSync(splitOut); i++) await sleep(50);
    expect(readFileSync(splitOut, "utf8")).toBe("absent");
  }, 60_000);

  // #5311: a seat resumed by hand can leave its tmux session without its OpenRig identity, which a Claude launch reads before
  // it stages the seat's token step. A kept-pane relaunch (a token switch's) gave the identity only to the new pane, with -e,
  // so every switch left the token out. The relaunch now writes what the session lacks, and never replaces another value.
  const TOKEN_STEP = "{ __openrig_token_step_fixture; }";
  const claudeLaunch = (seat: { tmuxAdapter: TmuxAdapter; session: string; node: { id: string } }) => {
    const cli = join(root, "rig-cli");
    if (!existsSync(cli)) writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    return new SeatLaunchEnvironment(seat.tmuxAdapter, { PATH: `${bin}:/usr/bin:/bin`, HOME: home, OPENRIG_HOME: state }, root, cli)
      .command(seat.session, "claude --resume abc", { runtime: "claude-code", nodeId: seat.node.id, claudeTokenStep: TOKEN_STEP });
  };

  it.runIf(available)("#5311: a kept-pane relaunch writes the seat's identity into a session that lost it, and the Claude launch after it keeps the token step", async () => {
    const seat = await codexSeat(seatFolder("identity A"));
    await tmux(["set-environment", "-t", `=${seat.session}`, "-u", "OPENRIG_NODE_ID"]);
    await tmux(["set-environment", "-t", `=${seat.session}`, "-u", "OPENRIG_SESSION_NAME"]);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await claudeLaunch(seat)).not.toContain(TOKEN_STEP);
    await seat.graceful();
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl", { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched.ok, JSON.stringify(relaunched)).toBe(true);
    expect(await sessionValue(seat.session, "OPENRIG_NODE_ID")).toBe(`OPENRIG_NODE_ID=${seat.node.id}`);
    expect(await sessionValue(seat.session, "OPENRIG_SESSION_NAME")).toBe(`OPENRIG_SESSION_NAME=${seat.session}`);
    // The next Claude launch in that pane, a second switch's included, keeps the token step.
    expect(await claudeLaunch(seat)).toContain(TOKEN_STEP);
  }, 60_000);

  it.runIf(available)("#5311: a kept-pane relaunch replaces no identity value that isn't the seat's own, and so writes nothing", async () => {
    const seat = await codexSeat(seatFolder("identity B"));
    await tmux(["set-environment", "-t", `=${seat.session}`, "OPENRIG_NODE_ID", "another-node"]);
    await tmux(["set-environment", "-t", `=${seat.session}`, "-u", "OPENRIG_SESSION_NAME"]);
    await seat.graceful();
    const relaunched = await seat.launcher.launchNode(seat.rigId, "dev.impl", { sessionName: seat.session, keepPane: seat.pane, pluginPaths: [vendored] });
    expect(relaunched.ok, JSON.stringify(relaunched)).toBe(true);
    expect(await sessionValue(seat.session, "OPENRIG_NODE_ID")).toBe("OPENRIG_NODE_ID=another-node");
    expect(await seat.tmuxAdapter.getSessionEnv(seat.session, "OPENRIG_SESSION_NAME")).toBeUndefined();
  }, 60_000);
});

describe("recordSeatIdentityInSession (#5311)", () => {
  const launch = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig", OTHER: "x" };
  const sessionWith = (stored: Record<string, string>) => {
    const sets: string[] = [];
    return { sets, tmux: { getSessionEnv: async (_session: string, name: string) => stored[name],
      async setSessionEnv(session: string, name: string, value: string) { sets.push(`${session} ${name}=${value}`); } } };
  };

  it("writes the identity names the session lacks, from the launch, and only those", async () => {
    for (const [stored, written] of [
      [{}, ["seat@rig OPENRIG_NODE_ID=node", "seat@rig OPENRIG_SESSION_NAME=seat@rig"]],
      [{ OPENRIG_NODE_ID: "node" }, ["seat@rig OPENRIG_SESSION_NAME=seat@rig"]],
      [{ OPENRIG_SESSION_NAME: "seat@rig" }, ["seat@rig OPENRIG_NODE_ID=node"]],
      [{ OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" }, []],
    ] as Array<[Record<string, string>, string[]]>) {
      const s = sessionWith(stored);
      await recordSeatIdentityInSession(s.tmux, "seat@rig", launch);
      expect(s.sets).toEqual(written);
    }
  });

  it("writes nothing when a name holds another seat's or another session's value", async () => {
    for (const stored of [{ OPENRIG_NODE_ID: "other" }, { OPENRIG_SESSION_NAME: "other@rig" }, { OPENRIG_NODE_ID: "other", OPENRIG_SESSION_NAME: "seat@rig" }]) {
      const s = sessionWith(stored);
      await recordSeatIdentityInSession(s.tmux, "seat@rig", launch);
      expect(s.sets).toEqual([]);
    }
  });

  it("leaves a session it can't read or write as it is, and never fails the launch", async () => {
    const sets: string[] = [];
    await expect(recordSeatIdentityInSession({ getSessionEnv: async () => { throw new Error("busy"); },
      async setSessionEnv(session: string, name: string) { sets.push(`${session} ${name}`); } }, "seat@rig", launch)).resolves.toBeUndefined();
    expect(sets).toEqual([]);
    await expect(recordSeatIdentityInSession({ getSessionEnv: async () => undefined, setSessionEnv: async () => { throw new Error("busy"); } },
      "seat@rig", launch)).resolves.toBeUndefined();
  });
});

describe("recordSeatFolderEnvInSession", () => {
  it("sets the names the launch gives, unsets the others, tries every name and returns the ones that failed", async () => {
    const calls: string[] = [];
    const tmux = {
      async setSessionEnv(session: string, name: string, value: string) {
        calls.push(`set ${session} ${name}=${value}`);
        if (value === "/fail") throw new Error("no");
      },
      async unsetSessionEnv(session: string, name: string) { calls.push(`unset ${session} ${name}`); },
    };
    expect(await recordSeatFolderEnvInSession(tmux, "s", { [SEAT_LAUNCH_DIR_ENV]: "/b", OTHER: "x" })).toEqual([]);
    expect(calls).toEqual([`set s ${SEAT_LAUNCH_DIR_ENV}=/b`, `unset s ${SEAT_PROJECT_DIR_ENV}`, `unset s ${SEAT_NODE_ENV}`, "unset s OPENRIG_PERMISSION_POLICY"]);
    calls.length = 0;
    expect(await recordSeatFolderEnvInSession(tmux, "s", { [SEAT_LAUNCH_DIR_ENV]: "/fail", [SEAT_PROJECT_DIR_ENV]: "/b", [SEAT_NODE_ENV]: "/node" }, { sleep: async () => {} }))
      .toEqual([SEAT_LAUNCH_DIR_ENV]);
    // The failing name is retried once before giving up; the others are tried once each, in order.
    expect(calls).toEqual([`set s ${SEAT_LAUNCH_DIR_ENV}=/fail`, `set s ${SEAT_LAUNCH_DIR_ENV}=/fail`,
      `set s ${SEAT_PROJECT_DIR_ENV}=/b`, `set s ${SEAT_NODE_ENV}=/node`, "unset s OPENRIG_PERMISSION_POLICY"]);
    expect(seatFolderEnvWarning("s", [])).toBeUndefined();
    expect(seatFolderEnvWarning("s", [SEAT_LAUNCH_DIR_ENV])).toContain(SEAT_LAUNCH_DIR_ENV);
    expect(seatFolderEnvWarning("s", [SEAT_LAUNCH_DIR_ENV, "/secret/value"])).not.toContain("=");
  });

  // A failed session update used to be reported as a warning with nothing retrying it, so a
  // transient failure (the tmux server momentarily busy, say) permanently left the session on a
  // stale value until the next launch. A bounded retry absorbs that without needing a durable record.
  it("retries a transient session-update failure once before giving up, and reports no failure for it", async () => {
    let attempts = 0;
    const tmux = {
      async setSessionEnv() { attempts++; if (attempts === 1) throw new Error("transient"); },
      async unsetSessionEnv() {},
    };
    const result = await recordSeatFolderEnvInSession(tmux, "s", { [SEAT_PROJECT_DIR_ENV]: "/b" }, { sleep: async () => {} });
    expect(result).toEqual([]);
    expect(attempts).toBe(2);
  });

  it("still reports failure, after retrying, when the update keeps failing", async () => {
    let attempts = 0;
    const tmux = {
      async setSessionEnv() { attempts++; throw new Error("persistent"); },
      async unsetSessionEnv() {},
    };
    const result = await recordSeatFolderEnvInSession(tmux, "s", { [SEAT_LAUNCH_DIR_ENV]: "/b" }, { sleep: async () => {} });
    expect(result).toEqual([SEAT_LAUNCH_DIR_ENV]);
    expect(attempts).toBe(2);
  });

  it("seatFolderEnvWarningIn finds the warning inside a longer message, and nothing in one without it", () => {
    const warning = seatFolderEnvWarning("dev@rig", [SEAT_LAUNCH_DIR_ENV])!;
    expect(seatFolderEnvWarningIn(`the predecessor couldn't be retired (Could not update x); env failed. ${warning}`)).toBe(warning);
    expect(seatFolderEnvWarningIn(warning)).toBe(warning);
    expect(seatFolderEnvWarningIn("the seat's session environment couldn't be updated (boom).")).toBeUndefined();
    expect(seatFolderEnvWarningIn(null)).toBeUndefined();
  });
});
