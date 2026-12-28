import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addHumanFragment } from "@openrig/daemon/gateway-human-registry";
import { startDaemon, waitForStudioReady } from "../src/daemon-lifecycle.js";
import { daemonCommand } from "../src/commands/daemon.js";

vi.mock("../src/daemon-lifecycle.js", async (original) => {
  const actual = await original<typeof import("../src/daemon-lifecycle.js")>();
  return { ...actual, getDaemonStatus: vi.fn(async () => ({ state: "stopped" })), startDaemon: vi.fn(async () => ({ port: 7433, pid: 4242, host: "127.0.0.1", bearerChecks: { operator: "absent", terminal: "absent" } })),
    // Studio's wait is stubbed; the real one polls whatever daemon answers 127.0.0.1:7433.
    waitForStudioReady: vi.fn(async () => ({ state: "not-configured" as const })) };
});
vi.mock("../src/system-preflight.js", () => ({ SystemPreflight: class { run = async () => ({ ready: true, checks: [] }); }, quietPreflightExec: async () => "" }));

// What a start prints first: its daemon, then the bearer checks it gave that daemon (#4181).
const STARTED = [
  "Daemon started on port 7433 (pid 4242)",
  "Bearer checks, from this start's environment: operator not configured, terminal not configured (a check with no token lets its routes' requests through this check).",
];

const OFFER = [
  "No person is registered yet, so OpenRig can't reach anyone with its questions to a person, such as a team seat's permission prompt or another machine asking to pair.",
  "An agent the person is talking to can still bring them the team's questions. Registering records them as the person for those questions: without a connector such as Slack, they reach them only in the TUI's Feed and Steering.",
  "If you're setting OpenRig up for someone, offer to register them now. Ask the name to use, and only on their yes run:",
  '  rig gateway human add <id> --display-name "<name>" --delivery-class B --default',
];

let home: string;
let logs: string[];
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "daemon-start-person-offer-"));
  vi.stubEnv("OPENRIG_HOME", home);
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); process.exitCode = undefined; alive = true; });

// The started daemon's liveness, read only when Studio's state is unknown (no /healthz answer for the whole wait).
let alive = true;
const start = () => daemonCommand({ isProcessAlive: () => alive } as never).parseAsync(["start"], { from: "user" });

it("with nobody registered, daemon start ends with the offer to register the person, and registers no one", async () => {
  await start();
  expect(startDaemon).toHaveBeenCalled();
  expect(logs).toEqual([...STARTED, ...OFFER]);
  expect(process.exitCode).toBeUndefined();
  const { participantsView } = await import("@openrig/daemon/gateway-human-registry");
  const view = participantsView(home);
  expect(view.ok && view.participants).toEqual([]);
});

it("with a person registered, daemon start makes no offer", async () => {
  expect(addHumanFragment({ entityId: "ada", class: "human", displayName: "Ada", address: "ada@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
  await start();
  expect(logs).toEqual([...STARTED]);
});

it("an unreadable registry is not read as nobody registered: no offer, and the start still succeeds", async () => {
  mkdirSync(join(home, "gateway", "humans"), { recursive: true });
  writeFileSync(join(home, "gateway", "humans", "ada.yaml"), "entityId: [unclosed\n");
  await start();
  expect(logs).toEqual([...STARTED]);
  expect(process.exitCode).toBeUndefined();
});

it("says a workspace.root holding a project of its own was left as it is, as the daemon's log does", async () => {
  // After a move, workspace.root named the person's own project, and only the daemon's log said so.
  const root = join(home, "my-project");
  mkdirSync(root);
  writeFileSync(join(root, "project.yaml"), "id: my-project\n");
  vi.stubEnv("OPENRIG_WORKSPACE_ROOT", root);
  expect(addHumanFragment({ entityId: "ada", class: "human", displayName: "Ada", address: "ada@external", connectorBindings: [], prefs: { deliveryClass: "B" } }, home).ok).toBe(true);
  await start();
  expect(logs).toEqual([...STARTED,
    `workspace.root holds a project of its own (${join(root, "project.yaml")}); OpenRig left it as it is and reads that project's own id.`]);
  expect(process.exitCode).toBeUndefined();
});

it("says why Studio could not start and the command that fixes it; without a reason, points to the daemon log as before", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "failed", reason: "Studio 0.2 was installed here before and kept.", command: 'mv "/s/r/0.2-a" "/s/r/0.2-a.kept-20260102T0304Z" && rig daemon stop && rig daemon start' });
  await start();
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["Core is running, but Studio could not start. Studio 0.2 was installed here before and kept.\n"
    + 'Run: mv "/s/r/0.2-a" "/s/r/0.2-a.kept-20260102T0304Z" && rig daemon stop && rig daemon start\nCore remains available.']);
  // Core is running, so the start succeeded: a supervisor that reads a failed start (systemd's Type=forking) would stop it.
  expect(process.exitCode).toBeUndefined();
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "failed" });
  await start();
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["Core is running, but Studio could not start. See the daemon log for its result; Core remains available."]);
  expect(process.exitCode).toBeUndefined();
});

it("a Studio still starting or unconfirmed leaves the start's exit status 0 too, and makes no offer while Studio isn't ready", async () => {
  for (const state of ["starting", "unknown"] as const) {
    logs = [];
    vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state } as never);
    await start();
    expect(process.exitCode).toBeUndefined();
    expect(logs).toEqual([...STARTED]);
  }
});

it("a daemon that exited after it started (no /healthz answer for the whole wait) fails the start, and says so without 'Core is running'", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "unknown" });
  alive = false;
  await start();
  expect(process.exitCode).toBe(1);
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["The daemon (pid 4242) exited after it started; see the daemon log."]);
  expect(logs).toEqual([...STARTED]);
  // Still running, its Studio unconfirmed: the start succeeded, with the words as before.
  process.exitCode = undefined; logs = [];
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "unknown" });
  alive = true;
  await start();
  expect(process.exitCode).toBeUndefined();
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["Core is running, but Studio readiness could not be confirmed. See the daemon log for its result; Core remains available."]);
});

it("a daemon that exited while Studio was still starting (its last read before the wait ended) fails the start too; alive, it stays 0", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "starting" });
  alive = false;
  await start();
  expect(process.exitCode).toBe(1);
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["The daemon (pid 4242) exited after it started; see the daemon log."]);
  process.exitCode = undefined; logs = [];
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "starting" });
  alive = true;
  await start();
  expect(process.exitCode).toBeUndefined();
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["Core is running, but Studio is still starting. See the daemon log for its result; Core remains available."]);
});

it("a daemon whose liveness can't be read during the Studio wait is not called exited: the start stays 0", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "unknown" });
  // ps failed: the boolean check reads that as not running; the three-state read says unknown.
  await daemonCommand({ isProcessAlive: () => false, processLiveness: () => "unknown" } as never).parseAsync(["start"], { from: "user" });
  expect(process.exitCode).toBeUndefined();
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toMatch(/exited/);
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["Core is running, but Studio readiness could not be confirmed. See the daemon log for its result; Core remains available."]);
});

it("Studio stopping means the daemon is shutting down: the start fails, and never says Core remains available", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "stopping" });
  alive = true;
  await start();
  expect(process.exitCode).toBe(1);
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["The daemon (pid 4242) is shutting down after it started; see the daemon log."]);
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).not.toMatch(/Core remains available/);
});

it("says what Core changed to get Studio ready", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "ready", url: "http://127.0.0.1:9440/", notice: "Rolled Studio back from 0.3 to 0.2, the kept release this Core ships." });
  await start();
  expect(logs).toContain("Studio ready at http://127.0.0.1:9440/\nRolled Studio back from 0.3 to 0.2, the kept release this Core ships.");
  expect(process.exitCode).toBeUndefined();
});

it("after a rollback, says what Core changed first, then why Studio still could not start and the command that fixes it", async () => {
  vi.mocked(waitForStudioReady).mockResolvedValueOnce({ state: "failed", notice: "Rolled Studio back from 0.3 to 0.2, the kept release this Core ships.",
    reason: "A Studio code folder for 0.2 already exists here, so the Studio SDK refused to create it again. Move that folder aside and restart Core.",
    command: 'mv "/s/r/0.2-a" "/s/r/0.2-a.kept-20260102T0304Z" && rig daemon stop && rig daemon start' });
  await start();
  expect(vi.mocked(console.error).mock.calls.at(-1)).toEqual(["Rolled Studio back from 0.3 to 0.2, the kept release this Core ships.\n"
    + "Core is running, but Studio could not start. A Studio code folder for 0.2 already exists here, so the Studio SDK refused to create it again. Move that folder aside and restart Core.\n"
    + 'Run: mv "/s/r/0.2-a" "/s/r/0.2-a.kept-20260102T0304Z" && rig daemon stop && rig daemon start\nCore remains available.']);
  expect(process.exitCode).toBeUndefined();
});
