import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { addHumanFragment } from "@openrig/daemon/gateway-human-registry";
import { startDaemon } from "../src/daemon-lifecycle.js";
import { daemonCommand } from "../src/commands/daemon.js";

vi.mock("../src/daemon-lifecycle.js", async (original) => {
  const actual = await original<typeof import("../src/daemon-lifecycle.js")>();
  return { ...actual, getDaemonStatus: vi.fn(async () => ({ state: "stopped" })), startDaemon: vi.fn(async () => ({ port: 7433, pid: 4242, host: "127.0.0.1", bearerChecks: { operator: "absent", terminal: "absent" } })) };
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
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); process.exitCode = undefined; });

const start = () => daemonCommand({} as never).parseAsync(["start"], { from: "user" });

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
