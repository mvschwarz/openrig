// Without an environment file the managed Studio is the local owner's: its composition carries no door settings, and a studio.json
// naming server hooks the environment file didn't name keeps Studio off with the reason and what to change, rather than running
// without it (studio-environment.test.ts has the door itself). The Apps version a start launched is read from that start's Apps.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { localStudioComposition, localStudioInitialConfig, type LocalStudioCompositionOptions } from "../src/domain/studio-local-composition.js";
import { launchedApps, serverHooksRefusal, studioAddress, studioAgentHooks, studioReadyEntry, StudioStaysOff } from "../src/domain/studio-startup.js";

const options = (): LocalStudioCompositionOptions => ({
  uiEntry: "/payload/ui/server/host.mjs", uiConfigFile: "/studio/ui.json", uiPort: 9440, sdkPort: 9450,
  sdkRoot: "/payload/sdk", appsRoot: "/studio/apps", studioDir: "/studio", daemonUrl: "http://127.0.0.1:7433",
  workspaceName: "machine", ownerName: "owner", roots: { project: "/work" },
  bearerToken: "synthetic-operator", terminalBearerToken: "synthetic-terminal", environment: { PATH: "/usr/bin", STUDIO_LOCAL_OWNER: "1" },
  signIn: { home: "/studio/data/signin", box: "core-x", agentHome: "/home/owner", codexHome: "/home/owner/.codex",
    claudeConfigDir: "/home/owner/.claude", tmuxSocket: "openrig-signin-core-x", claude: "/bin/claude", codex: "/bin/codex",
    gh: "/bin/gh", vercel: "/bin/vercel", ghConfigDir: "/home/owner/.config/gh", vercelDir: "/home/owner/.local/share/com.vercel.cli", agentEnvTokens: [] },
  onError: () => {},
});

describe("the composition", () => {
  it("is the local owner's: the desk, the local owner, loopback sign-in origins, and no server hooks", () => {
    const { uiConfig, runtime } = localStudioComposition(options());
    expect(uiConfig.frontDoor).toBe("desk");
    expect(runtime.sdkEnvironment!.STUDIO_LOCAL_OWNER).toBe("1");
    expect(runtime.sdkEnvironment!.SIGNIN_ORIGINS).toBe("http://127.0.0.1:9440,http://localhost:9440");
    expect(runtime.uiEnvironment).not.toHaveProperty("SIGNIN_MODE");
    expect(runtime.sdkEnvironment).not.toHaveProperty("STUDIO_SERVER_HOOKS");
  });

  it("a new Studio lists Files, Writing and Terminal; an existing Studio keeps its own list (this is the create seed only)", () => {
    expect(localStudioInitialConfig({ project: "/work" })).toMatchObject({ apps: ["files", "content", "terminal", "accounts"], profileKeep: ["files", "content", "terminal"] });
  });
});

describe("a server hooks module the environment file didn't name keeps Studio off, with the reason and what to change", () => {
  it("a studio.json that names a server hooks module", async () => {
    expect(await serverHooksRefusal("/studio/studio.json", undefined)).toBeUndefined();
    expect(await serverHooksRefusal("/studio/studio.json", "")).toBeUndefined();
    const refusal = (await serverHooksRefusal("/studio/studio.json", ".studio-release/current/studioSdk/hooks.mjs"))!;
    expect(refusal).toBeInstanceOf(StudioStaysOff);
    expect(refusal.message).toContain("/studio/studio.json");
    expect(refusal.message).toContain("serverHooks: .studio-release/current/studioSdk/hooks.mjs");
    expect(refusal.message).toContain("Studio stays off rather than run an admission Core hasn't checked");
  });
});

describe("Core's agent hooks for the SDK: only behind a door with a local socket and an agent port", () => {
  const door = { file: "/e.json", door: "/opt/door/door.mjs", origins: [], localSocket: "/home/owner/.studio-ui/local.sock", agentPort: 24450 };
  const ui = "/payload/ui/server/host.mjs", there = async () => true, gone = async () => false;
  it("given when the file is there and studio.json names no serverHooks", async () => {
    expect(await studioAgentHooks(door, undefined, ui, there)).toEqual({ module: "/payload/ui/server/agent-hooks.mjs" });
    expect(await studioAgentHooks(door, "  ", ui, there)).toEqual({ module: "/payload/ui/server/agent-hooks.mjs" });
  });
  it("not given, with the reason, when studio.json names serverHooks or the file isn't there", async () => {
    expect(await studioAgentHooks(door, "/opt/door/door.mjs", ui, there)).toEqual({ why: "studio.json names serverHooks, which the SDK loads in place of Core's agent hooks" });
    expect(await studioAgentHooks(door, undefined, ui, gone)).toEqual({ why: "Core's agent hooks (/payload/ui/server/agent-hooks.mjs) aren't there" });
  });
  it("nothing at all for a Studio with no door, no local socket or no agent port", async () => {
    let asked = 0; const count = async () => { asked++; return true; };
    expect(await studioAgentHooks(undefined, undefined, ui, count)).toEqual({ none: true });
    expect(await studioAgentHooks({ ...door, agentPort: undefined }, undefined, ui, count)).toEqual({ none: true });
    expect(await studioAgentHooks({ ...door, localSocket: undefined, agentPort: undefined }, undefined, ui, count)).toEqual({ none: true });
    expect(asked).toBe(0);
  });
  it("the real file ships beside the UI's host.mjs", async () => {
    const here = dirname(fileURLToPath(import.meta.url));
    expect(await studioAgentHooks(door, undefined, join(here, "../../studio/server/host.mjs"))).toEqual({ module: join(here, "../../studio/server/agent-hooks.mjs") });
  });
});

// Studio's address is what `rig ui open --print`, /healthz's studio.url and the operator's lines give the person.
describe("Studio's address", () => {
  it("is the UI's loopback page, and a ready entry names it as both url and upstream", () => {
    expect(studioAddress("http://127.0.0.1:9440")).toBe("http://127.0.0.1:9440");
    expect(studioReadyEntry("http://127.0.0.1:9440", { mode: "local", apps: { version: "1.0.0" } }))
      .toEqual({ state: "ready", url: "http://127.0.0.1:9440", upstream: "http://127.0.0.1:9440", mode: "local", apps: { version: "1.0.0" } });
  });
});

describe("the Apps a start launched", () => {
  it("reads the version from the launched Apps' own package.json; unknown when it can't", async () => {
    const dir = mkdtempSync(join(tmpdir(), "studio-apps-"));
    try {
      mkdirSync(join(dir, "apps-0.2.109")); writeFileSync(join(dir, "apps-0.2.109", "package.json"), JSON.stringify({ version: "0.2.109" }));
      symlinkSync(join(dir, "apps-0.2.109"), join(dir, "current"));
      expect(await launchedApps(join(dir, "current"))).toMatchObject({ version: "0.2.109" });
      writeFileSync(join(dir, "apps-0.2.109", "package.json"), JSON.stringify({ version: "latest" }));
      expect((await launchedApps(join(dir, "current"))).version).toBeNull();
      expect(await launchedApps(join(dir, "missing"))).toEqual({ version: null, root: null });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});

it("uses the selected SDK generation receipt when distributed Apps omit package.json; foreign or inconsistent metadata stays unknown", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-apps-receipt-"));
  try {
    const state = join(dir, ".studio-release"), generation = join(state, "releases", "test-generation");
    const apps = join(generation, "studioApps");
    mkdirSync(apps, { recursive: true }); symlinkSync(generation, join(state, "current"));
    const artifact = { sha256: "a".repeat(64) };
    const receipt = (version: string) => ({ schema: "openrig.installed-release/v0",
      descriptor: { components: { studioApps: { name: "@openrig/studio-apps", version, artifact } } },
      local: { studioApps: { version, artifact } } });
    const file = join(generation, "installed.json");
    writeFileSync(file, JSON.stringify(receipt("0.2.110+example.1")));
    expect(await launchedApps(apps, dir)).toEqual({ root: apps, version: "0.2.110+example.1" });
    writeFileSync(file, JSON.stringify(receipt("0.2.109")));
    expect((await launchedApps(apps, dir)).version).toBe("0.2.109");
    const bad = receipt("0.2.110"); bad.local.studioApps.artifact = { sha256: "b".repeat(64) };
    writeFileSync(file, JSON.stringify(bad));
    expect((await launchedApps(apps, dir)).version).toBeNull();
    writeFileSync(file, JSON.stringify(receipt("0.2.110")));
    const foreign = join(dir, "foreign"); mkdirSync(foreign);
    expect((await launchedApps(foreign, dir)).version).toBeNull();
    writeFileSync(join(apps, "package.json"), JSON.stringify({ version: "not-a-version" }));
    expect((await launchedApps(apps, dir)).version).toBeNull();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
