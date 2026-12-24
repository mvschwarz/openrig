// Herdr in the browser from a Studio on this computer: Core starts the SDK's team listener (tools/start-terminal.mjs team) only when this
// computer has ttyd and Herdr, with what the SDK's Herdr client requires, including the Herdr CLI's SHA-256.
import { afterEach, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, chmodSync, rmSync, statSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { studioTeamPlan } from "../src/domain/studio-team-terminal.js";
import { localStudioComposition } from "../src/domain/studio-local-composition.js";

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function machine({ ttyd = true, herdr = true, sdkTool = true } = {}) {
  const root = mkdtempSync(join(tmpdir(), "team-")); dirs.push(root);
  const bin = join(root, "bin"), sdkRoot = join(root, "sdk"), studioDir = join(root, "studio");
  mkdirSync(bin); mkdirSync(join(sdkRoot, "tools"), { recursive: true }); mkdirSync(studioDir);
  const tool = (name: string) => { const f = join(bin, name); writeFileSync(f, "#!/bin/sh\nexit 0\n"); chmodSync(f, 0o755); return f; };
  if (ttyd) tool("ttyd");
  const herdrBin = herdr ? tool("herdr") : null;
  if (sdkTool) writeFileSync(join(sdkRoot, "tools", "start-terminal.mjs"), "");
  return { root, bin, sdkRoot, studioDir, herdrBin, environment: { PATH: bin, HOME: root } as NodeJS.ProcessEnv };
}

it("with ttyd and Herdr: the SDK's team listener, Herdr's socket and session, the CLI and its SHA-256, and a private socket", async () => {
  const m = machine();
  const plan = await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, environment: m.environment, platform: "linux" });
  if (!("listener" in plan)) throw new Error(`absent: ${plan.absent}`);
  const { listener } = plan;
  expect(listener.entry).toBe(join(m.sdkRoot, "tools", "start-terminal.mjs"));
  expect(listener.socket).toBe(join(m.studioDir, "run", "team", "team.sock"));
  expect(statSync(join(m.studioDir, "run", "team")).mode & 0o777).toBe(0o700);
  // Core's own rule for Herdr's socket: the default session's socket under the config home.
  expect(listener.herdrSocket).toBe(join(m.root, ".config", "herdr", "herdr.sock"));
  expect(listener.environment).toEqual({
    STUDIO_TEAM_SOCKET: listener.socket, STUDIO_TTYD_BIN: join(m.bin, "ttyd"), STUDIO_HERDR_BIN: m.herdrBin,
    STUDIO_HERDR_SHA256: createHash("sha256").update(readFileSync(m.herdrBin!)).digest("hex"),
    HERDR_SOCKET_PATH: listener.herdrSocket, STUDIO_HERDR_SESSION: "default",
  });
});

it("a named Herdr session and its own socket, as Core's terminal provider resolves them", async () => {
  const m = machine();
  const plan = await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, platform: "linux",
    environment: { ...m.environment, HERDR_SESSION: "team-a" } });
  if (!("listener" in plan)) throw new Error(`absent: ${plan.absent}`);
  expect(plan.listener.environment.STUDIO_HERDR_SESSION).toBe("team-a");
  expect(plan.listener.herdrSocket).toBe(join(m.root, ".config", "herdr", "sessions", "team-a", "herdr.sock"));
});

// Herdr's `session attach <name>` (what the SDK's team client runs) goes to the session's own location and starts a server there if none
// is running; it doesn't follow HERDR_SOCKET_PATH. So a Herdr at a custom socket path would get a browser typing into a fresh, empty session.
it.each([
  ["a custom path of its own", (m: ReturnType<typeof machine>) => join(m.root, "custom", "api.sock"), undefined],
  ["the listener's own path", (m: ReturnType<typeof machine>) => join(m.studioDir, "run", "team", "team.sock"), undefined],
  ["another session's location", (m: ReturnType<typeof machine>) => join(m.root, ".config", "herdr", "sessions", "other", "herdr.sock"), "team-a"],
] as const)("a Herdr socket set to %s, not Herdr's own location for the session: no listener, and the reason names HERDR_SOCKET_PATH", async (_name, socketOf, session) => {
  const m = machine();
  const plan = await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, platform: "linux",
    environment: { ...m.environment, HERDR_SOCKET_PATH: socketOf(m), ...(session ? { HERDR_SESSION: session } : {}) } });
  expect(plan).toEqual({ absent: expect.stringContaining("HERDR_SOCKET_PATH") });
});

it("HERDR_SOCKET_PATH set to Herdr's own location for the session, default or named: the listener, as with it unset", async () => {
  const m = machine();
  for (const [session, own] of [[undefined, join(m.root, ".config", "herdr", "herdr.sock")],
    ["team-a", join(m.root, ".config", "herdr", "sessions", "team-a", "herdr.sock")]] as const) {
    const plan = await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, platform: "linux",
      environment: { ...m.environment, HERDR_SOCKET_PATH: own, ...(session ? { HERDR_SESSION: session } : {}) } });
    if (!("listener" in plan)) throw new Error(`absent: ${plan.absent}`);
    expect(plan.listener.herdrSocket).toBe(own);
    expect(plan.listener.environment.STUDIO_HERDR_SESSION).toBe(session ?? "default");
  }
});

it.each([
  ["no ttyd", { ttyd: false }, "ttyd isn't installed"],
  ["no Herdr", { herdr: false }, "Herdr isn't installed"],
  ["an SDK without the team terminal", { sdkTool: false }, "no team terminal"],
] as const)("%s: no listener, and the reason", async (_name, opts, reason) => {
  const m = machine(opts);
  const plan = await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, environment: m.environment, platform: "linux" });
  expect(plan).toEqual({ absent: expect.stringContaining(reason) });
});

it("Windows, or a session name the SDK's client can't attach, start nothing", async () => {
  const m = machine();
  expect(await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, environment: m.environment, platform: "win32" }))
    .toEqual({ absent: expect.stringContaining("Windows") });
  expect(await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: m.studioDir, platform: "linux",
    environment: { ...m.environment, HERDR_SESSION: "../other" } })).toEqual({ absent: expect.stringContaining("session name") });
});

it("a Studio folder too deep for a socket path uses a private per-Studio folder in the temp folder", async () => {
  const m = machine();
  const deep = join(m.studioDir, "x".repeat(60), "y".repeat(40));
  mkdirSync(deep, { recursive: true });
  const plan = await studioTeamPlan({ sdkRoot: m.sdkRoot, studioDir: deep, environment: m.environment, platform: "linux" });
  if (!("listener" in plan)) throw new Error(`absent: ${plan.absent}`);
  expect(Buffer.byteLength(plan.listener.socket)).toBeLessThanOrEqual(100);
  expect(plan.listener.socket.startsWith(tmpdir())).toBe(true);
  dirs.push(join(plan.listener.socket, ".."));
});

it("the SDK is told the listener's socket, or an empty one when there is none, never a value from Core's environment", () => {
  const base = { uiEntry: "/ui/host.mjs", uiConfigFile: "/s/ui.json", uiPort: 20001, sdkPort: 20003, sdkRoot: "/sdk", appsRoot: "/apps",
    studioDir: "/s", daemonUrl: "http://127.0.0.1:7433", workspaceName: "W", ownerName: "Ada", roots: {}, bearerToken: null,
    terminalBearerToken: null, environment: { STUDIO_TEAM_SOCKET: "/stale.sock" }, onError: () => {},
    signIn: { home: "/h", box: "b", agentHome: "/a", codexHome: "/c", claudeConfigDir: "/cc", tmuxSocket: "/t", claude: "/bin/claude",
      codex: "/bin/codex", gh: "/bin/gh", vercel: "/bin/vercel", ghConfigDir: "/g", vercelDir: "/v" } };
  const none = localStudioComposition(base);
  expect(none.runtime.sdkEnvironment?.STUDIO_TEAM_SOCKET).toBe("");
  expect(none.runtime.team).toBeUndefined();
  const team = { entry: "/sdk/tools/start-terminal.mjs", socket: "/s/run/team/team.sock", herdrSocket: "/h/.config/herdr/herdr.sock", environment: {} };
  const withTeam = localStudioComposition({ ...base, team });
  expect(withTeam.runtime.sdkEnvironment?.STUDIO_TEAM_SOCKET).toBe("/s/run/team/team.sock");
  expect(withTeam.runtime.team).toBe(team);
});
