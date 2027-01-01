// Opt-in real Linux/systemd effect test. No daemon or provider starts. A private tmux server, database and two fresh
// seat scopes are the entire fixture. Run in its OWN OUTER SCOPE, NEVER directly from an OpenRig seat:
// systemd-run --user --scope -p TasksMax=2000 -p MemoryMax=4G env -u TMUX -u TMUX_PANE -u MANAGERPID
//   OPENRIG_TEST_SEAT_SCOPE=1 npx vitest run test/stop-scopes.integration.test.ts
// Use the qualified lane described by tmux-seat-process-limits.integration.test.ts:
// OPENRIG_TEST_SEAT_SCOPE=1. The fake Claude is a private copy of this Node named claude, not a provider executable.
// The fixture uses seat_slice: rig without process_limits. It proves scope placement and cleanup, not TasksMax
// enforcement; the latter has its own native suite and must not prevent this stop test from reaching its effects.
import { describe, expect, it } from "vitest";
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { TmuxAdapter, shellQuote, type CapturedSeatScope } from "../src/adapters/tmux.js";
import { execArgvCommand, execTmuxCommand } from "../src/adapters/tmux-exec.js";
import { seatRuntimeDir } from "../src/domain/seat-runtime-dir.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { RigTeardownOrchestrator } from "../src/domain/rig-teardown.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SnapshotCapture } from "../src/domain/snapshot-capture.js";
import { SnapshotRepository } from "../src/domain/snapshot-repository.js";
import { CheckpointStore } from "../src/domain/checkpoint-store.js";
import { verifyClaudePaneRuntime } from "../src/domain/native-process-lineage.js";
import { terminatePaneInPlace } from "../src/domain/pane-cutover.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const run = promisify(execFile);
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
async function waitFor<T>(read: () => Promise<T | undefined>): Promise<T> {
  for (let i = 0; i < 100; i++) { const value = await read(); if (value !== undefined) return value; await pause(100); }
  throw new Error("Fixture observation timed out");
}
function live(pid: number): boolean {
  try { return !/^\d+ \(.*\) Z /.test(readFileSync(`/proc/${pid}/stat`, "utf8")); } catch { return false; }
}

describe.each(["seat", "graceful down", "unrecognised down", "respawned down", "parallel down"])("real stop-scopes effect (%s)", mode => {
  it("ends a detached child, keeps the control scope alive and accepts not-loaded", async ctx => {
    const skip = (reason: string): never => { process.stderr.write(`${reason}\n`); return ctx.skip(reason); };
    if (process.platform !== "linux") skip("NOT RUN: Linux systemd scope test");
    if (process.env.OPENRIG_TEST_SEAT_SCOPE !== "1") skip("NOT RUN: set OPENRIG_TEST_SEAT_SCOPE=1 on an isolated systemd user-manager lane");
    if (/\/openrig-seat-[^/\n]+\.scope(?:\/|\n|$)/.test(readFileSync("/proc/self/cgroup", "utf8"))) {
      throw new Error("REFUSED: run this test in its own outer scope, never directly from an OpenRig seat scope");
    }
    const runtimeDir = seatRuntimeDir(process.env);
    if (!runtimeDir) skip("NOT RUN: no explicit XDG_RUNTIME_DIR for a systemd user manager");
    try {
      await run("/usr/bin/env", ["-u", "DBUS_SESSION_BUS_ADDRESS", `XDG_RUNTIME_DIR=${runtimeDir}`,
        "systemctl", "--user", "show", "--property=Version", "--value"], { timeout: 5000 });
      await run("tmux", ["-V"], { timeout: 5000 });
    } catch (error) { skip(`NOT RUN: user systemd or tmux unavailable: ${(error as Error).message}`); }

    const root = mkdtempSync(join(tmpdir(), "stop-scope-"));
    const socket = join(root, "tmux");
    const db = createAllMigrationsTestDb();
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const snapshots = new SnapshotCapture({ db, rigRepo, sessionRegistry, eventBus,
      snapshotRepo: new SnapshotRepository(db), checkpointStore: new CheckpointStore(db) });
    const adapter = new TmuxAdapter(execTmuxCommand, { writeFile, unlink,
      tmpName: () => join(root, `stage-${randomUUID()}`), bufferName: () => `scope-${randomUUID()}` }, execArgvCommand,
      ["-f", "/dev/null", "-S", socket]);
    adapter.launchEnvironment = () => ({ inheritTmuxEnvironment: false,
      env: { PATH: process.env.PATH, HOME: root, TERM: "xterm-256color", DBUS_SESSION_BUS_ADDRESS: "disabled:" }, runtimeDir });
    adapter.seatSliceRig = nodeId => {
      const node = rigRepo.getNode(nodeId);
      return node ? rigRepo.getRig(node.rigId)?.rig.name : undefined;
    };
    const guard = new SeatDeliveryGuard(db, target => resolveGuardTarget(db, target));
    guard.recoverActivation(); adapter.deliveryGuard = guard;
    const tmux = (...args: string[]) => run("tmux", ["-f", "/dev/null", "-S", socket, ...args], { timeout: 5000 }).then(r => r.stdout.trim());
    const scopes: CapturedSeatScope[] = [];
    const saved = Object.fromEntries(["TMUX", "TMUX_PANE", "MANAGERPID"].map(key => [key, process.env[key]]));
    for (const key of Object.keys(saved)) delete process.env[key];
    try {
      expect(await adapter.startServer()).toEqual({ ok: true });
      await tmux("set-option", "-g", "default-shell", "/bin/sh");
      await tmux("new-session", "-d", "-s", "fixture-anchor", "sleep 120");
      // Multicall sleep (including uutils) rejects a renamed argv[0]. Reuse the native exit fixture's Node pattern.
      const agent = join(root, mode === "unrecognised down" ? "worker" : "claude");
      const title = mode === "unrecognised down" ? "fixture-worker" : "claude";
      copyFileSync(realpathSync(process.execPath), agent);
      chmodSync(agent, 0o755);
      const make = async (name: string, existingRig?: { id: string }) => {
        const rig = existingRig ?? rigRepo.createRig(`scope-${name}`);
        const node = rigRepo.addNode(rig.id, name, { runtime: "claude-code", cwd: root });
        const sessionName = `${name}@scope-${name}`;
        const childFile = join(root, `${name}-child`);
        // The detached child stays in its parent's cgroup, but not its terminal/session. The pane root execs the fake agent.
        const program = `process.title=${JSON.stringify(title)}; setTimeout(() => {}, 120000)`;
        const command = `setsid /bin/sleep 120 </dev/null >/dev/null 2>&1 & echo $! > ${shellQuote(childFile)}; exec ${shellQuote(agent)} -e ${shellQuote(program)}`;
        // The respawn case starts without a detached child, then creates one only in the replacement's new scope.
        const initial = mode === "respawned down" ? `exec ${shellQuote(agent)} -e ${shellQuote(program)}` : command;
        await tmux("set-option", "-g", "default-command", initial);
        const launched = await guard.lifecycle([node.id], () => adapter.createSession(sessionName, root,
          { OPENRIG_NODE_ID: node.id, OPENRIG_SESSION_NAME: sessionName }));
        expect(launched, JSON.stringify(launched)).toMatchObject({ ok: true });
        const [pane] = await adapter.listPanes(sessionName);
        if (!pane) throw new Error("Fixture pane missing");
        const session = sessionRegistry.registerSession(node.id, sessionName);
        sessionRegistry.updateStatus(session.id, "running");
        sessionRegistry.updateStartupStatus(session.id, "ready");
        sessionRegistry.updateBinding(node.id, { attachmentType: "tmux", tmuxSession: sessionName, tmuxPane: pane.id });
        adapter.finishLaunchBinding(sessionName);
        const capture = () => waitFor(async () => {
          const read = await adapter.captureSeatScope(pane.id, node.id);
          return read.state === "captured" ? read : undefined;
        });
        let scope = await capture();
        scopes.push(scope);
        if (mode === "respawned down") {
          const initialUnit = scope.unit;
          await waitFor(async () => (await verifyClaudePaneRuntime({ target: pane.id, tmux: adapter }))?.process.pid === scope.pid ? true : undefined);
          const respawned = await guard.lifecycle([node.id], async () => {
            // Follow the product's in-place restart: retain the dead pane, then respawn it without -k.
            const retired = await terminatePaneInPlace(adapter, pane.id,
              { pollMs: 100, timeoutMs: 3000, sleep: pause }, "Fixture", node.id, { runtime: "claude-code" });
            expect(retired, JSON.stringify(retired)).toMatchObject({ ok: true });
            const result = await adapter.respawnPane(pane.id, command, { groupSeatOf: node.id });
            if (result.ok) expect(await adapter.setRemainOnExit(pane.id, false)).toMatchObject({ ok: true });
            return result;
          });
          expect(respawned, JSON.stringify(respawned)).toMatchObject({ ok: true });
          scope = await capture();
          expect(scope.unit).not.toBe(initialUnit);
          expect(scope.unit).toMatch(new RegExp(`^openrig-seat-${node.id}-[a-f0-9]{8}\\.scope$`));
          scopes.push(scope);
        }
        if (mode === "unrecognised down") {
          await waitFor(async () => readFileSync(`/proc/${scope.pid}/comm`, "utf8").trim() === title ? true : undefined);
          expect(await verifyClaudePaneRuntime({ target: pane.id, tmux: adapter })).toBeNull();
        } else {
          // Establish the real native recogniser's precondition before claiming this case exercises graceful exit.
          await waitFor(async () => (await verifyClaudePaneRuntime({ target: pane.id, tmux: adapter }))?.process.pid === scope.pid ? true : undefined);
        }
        const child = await waitFor(async () => { try { const pid = Number(readFileSync(childFile, "utf8").trim()); return pid > 0 ? pid : undefined; } catch { return undefined; } });
        expect(live(child)).toBe(true);
        expect(readFileSync(`/proc/${child}/cgroup`, "utf8")).toContain(`/${scope.unit}`);
        return { rig, node, sessionName, scope, child };
      };
      const target = await make("target"), control = await make("control");
      const targets = [target, ...(mode === "parallel down" ? [await make("peer", target.rig)] : [])];
      const deps = { db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: adapter, snapshotCapture: snapshots };
      if (mode === "seat") {
        const service = new SeatLifecycleService(deps);
        expect(await service.stopSeat({ seatRef: target.sessionName, reason: "fixture", stopScopes: true }))
          .toMatchObject({ ok: true, scopeStop: { state: "stopped", unit: target.scope.unit } });
        expect(await service.stopSeat({ seatRef: target.sessionName, reason: "fixture repeat", stopScopes: true })).toMatchObject({ ok: true, alreadyDown: true });
      } else {
        const down = new RigTeardownOrchestrator(deps);
        const result = await down.teardown(target.rig.id, { stopScopes: true });
        expect(result).toMatchObject({ errors: [], scopeStops: expect.arrayContaining(
          targets.map(seat => expect.objectContaining({ state: "stopped", unit: seat.scope.unit }))) });
        expect(result.scopeStops).toHaveLength(targets.length);
        expect(result.runtimeExits?.[0]).toMatchObject({ path: mode === "unrecognised down" ? "unverified" : "graceful" });
        if (mode === "unrecognised down") expect(result.runtimeExits?.[0]?.detail).toContain("couldn't be identified");
        expect(await down.teardown(target.rig.id, { stopScopes: true })).toMatchObject({ alreadyStopped: true, errors: [] });
      }
      for (const seat of targets) await waitFor(async () => !live(seat.child) && !live(seat.scope.pid) ? true : undefined);
      expect(live(control.child)).toBe(true);
      expect(live(control.scope.pid)).toBe(true);
      expect(await adapter.hasSession(control.sessionName)).toBe(true);
      // Reuse the stop-local witness to exercise a real second systemctl stop, not a simulated stderr fixture.
      expect(await adapter.stopSeatScope(target.scope)).toMatchObject({ state: "already_stopped", unit: target.scope.unit });
    } finally {
      try { await tmux("kill-server").catch(() => undefined); }
      finally {
        for (const scope of scopes) await adapter.stopSeatScope(scope);
        db.close();
        for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      }
    }
  }, 60000);
});
