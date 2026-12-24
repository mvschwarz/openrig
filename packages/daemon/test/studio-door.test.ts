// No sign-in door in this release. The managed Studio is the local owner's: its composition never carries door settings, and a
// sign-in the person set up (studio.environment_file, or a studio.json naming server hooks) keeps Studio off with the reason and
// what to change, rather than running without it. The Apps version a start launched is read from that start's Apps.
import { describe, expect, it } from "vitest";
import { mkdtempSync, writeFileSync, chmodSync, symlinkSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { localStudioComposition, localStudioInitialConfig, type LocalStudioCompositionOptions } from "../src/domain/studio-local-composition.js";
import { environmentFileRefusal, launchedApps, serverHooksRefusal, studioAddress, studioReadyEntry, StudioSignInNotIncluded } from "../src/domain/studio-startup.js";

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
    expect(localStudioInitialConfig({ project: "/work" })).toMatchObject({ apps: ["files", "content", "terminal", "observatory", "rig-architect", "herdr", "accounts"], profileKeep: ["files", "content", "terminal", "observatory", "rig-architect", "herdr"] });
  });
});

describe("a sign-in the person set up keeps Studio off, with the reason and what to change", () => {
  it("a configured studio.environment_file", () => {
    expect(environmentFileRefusal("")).toBeUndefined();
    expect(environmentFileRefusal("   ")).toBeUndefined();
    const refusal = environmentFileRefusal("/home/owner/.openrig/door.json")!;
    expect(refusal).toBeInstanceOf(StudioSignInNotIncluded);
    expect(refusal.message).toContain("/home/owner/.openrig/door.json");
    expect(refusal.message).toContain("this OpenRig release has no sign-in door, so Studio stays off rather than run without it");
    expect(refusal.command).toBe('rig config set studio.environment_file ""');
  });

  it("a studio.json that names a server hooks module", () => {
    expect(serverHooksRefusal("/studio/studio.json", undefined)).toBeUndefined();
    expect(serverHooksRefusal("/studio/studio.json", "")).toBeUndefined();
    const refusal = serverHooksRefusal("/studio/studio.json", ".studio-release/current/studioSdk/hooks.mjs")!;
    expect(refusal).toBeInstanceOf(StudioSignInNotIncluded);
    expect(refusal.message).toContain("/studio/studio.json");
    expect(refusal.message).toContain("serverHooks: .studio-release/current/studioSdk/hooks.mjs");
    expect(refusal.message).toContain("Studio stays off rather than run without it");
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
