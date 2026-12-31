import { describe, expect, it } from "vitest";
import { localStudioComposition, localStudioInitialConfig, studioFilesRoots, studioUiConfigChange, type LocalStudioCompositionOptions } from "../src/domain/studio-local-composition.js";

const options = (signIn: Partial<LocalStudioCompositionOptions["signIn"]> = {}): LocalStudioCompositionOptions => ({
  uiEntry: "/payload/ui/server/host.mjs", uiConfigFile: "/studio/ui.json", uiPort: 9440, sdkPort: 9450,
  sdkRoot: "/payload/sdk", appsRoot: "/studio/apps", studioDir: "/studio", daemonUrl: "http://127.0.0.1:7433",
  workspaceName: "machine", ownerName: "owner", roots: { project: "/work" },
  bearerToken: "synthetic-operator", terminalBearerToken: "synthetic-terminal", environment: { PATH: "/usr/bin" },
  signIn: { home: "/studio/data/signin", box: "core-x", agentHome: "/home/owner", codexHome: "/home/owner/.codex",
    claudeConfigDir: "/home/owner/.claude", tmuxSocket: "openrig-signin-core-x", claude: "/bin/claude", codex: "/bin/codex",
    gh: "/bin/gh", vercel: "/bin/vercel", ghConfigDir: "/home/owner/.config/gh", vercelDir: "/home/owner/.local/share/com.vercel.cli",
    agentEnvTokens: [], ...signIn },
  onError: () => {},
});

describe("local Studio composition", () => {
  it("activates and keeps Files, Writing and Terminal in a new Studio, and enables accounts for Sign-ins without listing it", () => {
    const config = localStudioInitialConfig({ project: "/work" });
    // accounts requires the Sign-ins and 1Password calls, which is what makes the Studio SDK start those providers.
    expect(config.apps).toEqual(["files", "content", "terminal", "accounts"]);
    expect(config.profileKeep).toEqual(["files", "content", "terminal"]);
  });

  it("carries press.enabled false into the UI config as pressDuties, and leaves it out when on", () => {
    expect(localStudioComposition(options()).uiConfig).not.toHaveProperty("pressDuties");
    expect(localStudioComposition({ ...options(), pressEnabled: true }).uiConfig).not.toHaveProperty("pressDuties");
    expect(localStudioComposition({ ...options(), pressEnabled: false }).uiConfig).toMatchObject({ pressDuties: false });
  });

  it("always runs the UI with its SDK runtime, the shape Studio's live-sdk-routes test loads", () => {
    // packages/studio/test/live-sdk-routes.test.mjs builds this config to prove Live's /api/live/* stay with the UI host.
    expect(localStudioComposition(options()).uiConfig).toMatchObject({ port: 9440, frontDoor: "desk", sdkRuntime: "http://127.0.0.1:9450",
      origins: ["http://127.0.0.1:9440", "http://localhost:9440"], publicOrigins: [] });
  });

  it("names versioned roots for the UI only when Core gives some", () => {
    expect(localStudioComposition(options()).uiConfig).not.toHaveProperty("versioned");
    expect(localStudioComposition({ ...options(), versioned: [] }).uiConfig).not.toHaveProperty("versioned");
    expect(localStudioComposition({ ...options(), roots: { project: "/work", writing: "/studio/data/writing" }, versioned: ["writing"] }).uiConfig)
      .toMatchObject({ versioned: ["writing"], roots: { project: "/work", writing: "/studio/data/writing" } });
  });

  it("keeps the apps' marks in a file in Studio's own data, so they survive a restart", () => {
    expect(localStudioComposition(options()).runtime.sdkEnvironment).toMatchObject({ OPENRIG_STUDIO_ANNOTATIONS: "/studio/data/annotations.json" });
  });

  it("keeps an operator's own marks file when Core's environment already names one", () => {
    const own = { ...options(), environment: { ...options().environment, OPENRIG_STUDIO_ANNOTATIONS: "/srv/marks.json" } };
    expect(localStudioComposition(own).runtime.sdkEnvironment).toMatchObject({ OPENRIG_STUDIO_ANNOTATIONS: "/srv/marks.json" });
    const blank = { ...options(), environment: { ...options().environment, OPENRIG_STUDIO_ANNOTATIONS: "" } };
    expect(localStudioComposition(blank).runtime.sdkEnvironment).toMatchObject({ OPENRIG_STUDIO_ANNOTATIONS: "/studio/data/annotations.json" });
  });

  it("tells the SDK's providers which daemon is this box's own, and leaves Tailscale sign-in to the owner", () => {
    const { runtime } = localStudioComposition(options());
    expect(runtime.sdkEnvironment).toMatchObject({ STUDIO_HOSTS_DAEMON: "http://127.0.0.1:7433", STUDIO_LOCAL_OWNER: "1" });
    // Core never turns it on itself, whatever is installed.
    const effective = (environment: NodeJS.ProcessEnv) => {
      const composed = localStudioComposition({ ...options(), environment }).runtime;
      return { ...composed.environment, ...composed.sdkEnvironment };
    };
    expect(effective({ PATH: "/usr/bin" })).not.toHaveProperty("SIGNIN_TAILSCALE");
    expect(effective({ PATH: "/usr/bin" })).not.toHaveProperty("SIGNIN_TAILSCALE_SINGLE_TENANT");
    // The owner's own choice in Core's environment reaches the SDK unchanged.
    expect(effective({ PATH: "/usr/bin", SIGNIN_TAILSCALE: "/opt/homebrew/bin/tailscale", SIGNIN_TAILSCALE_SINGLE_TENANT: "1" }))
      .toMatchObject({ SIGNIN_TAILSCALE: "/opt/homebrew/bin/tailscale", SIGNIN_TAILSCALE_SINGLE_TENANT: "1" });
  });

  it("gives Studio's GitHub and Vercel sign-in their CLIs and the folders those CLIs read", () => {
    const { runtime } = localStudioComposition(options());
    expect({ ...runtime.environment, ...runtime.sdkEnvironment }).toMatchObject({
      SIGNIN_GH: "/bin/gh", SIGNIN_GH_CONFIG_DIR: "/home/owner/.config/gh",
      SIGNIN_VERCEL: "/bin/vercel", SIGNIN_VERCEL_DIR: "/home/owner/.local/share/com.vercel.cli",
    });
  });

  it("tells Studio's sign-in which provider credentials Core passes to seats, by name, over any value in Core's environment", () => {
    const effective = (signIn: Partial<LocalStudioCompositionOptions["signIn"]>, environment: NodeJS.ProcessEnv = { PATH: "/usr/bin" }) => {
      const composed = localStudioComposition({ ...options(signIn), environment }).runtime;
      return { ...composed.environment, ...composed.sdkEnvironment };
    };
    expect(effective({ agentEnvTokens: ["CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY"] }).SIGNIN_AGENT_ENV_TOKENS)
      .toBe("CLAUDE_CODE_OAUTH_TOKEN,OPENAI_API_KEY");
    expect(effective({ agentEnvTokens: [] }).SIGNIN_AGENT_ENV_TOKENS).toBe("");
    expect(effective({ agentEnvTokens: undefined }).SIGNIN_AGENT_ENV_TOKENS).toBe("");
    // A stale list in Core's own environment never reaches the SDK; the names carry no value.
    const stale = { PATH: "/usr/bin", SIGNIN_AGENT_ENV_TOKENS: "ANTHROPIC_API_KEY", CLAUDE_CODE_OAUTH_TOKEN: "fake-token" };
    expect(effective({ agentEnvTokens: ["CLAUDE_CODE_OAUTH_TOKEN"] }, stale).SIGNIN_AGENT_ENV_TOKENS).toBe("CLAUDE_CODE_OAUTH_TOKEN");
    expect(effective({ agentEnvTokens: [] }, stale).SIGNIN_AGENT_ENV_TOKENS).toBe("");
    expect(effective({ agentEnvTokens: ["CLAUDE_CODE_OAUTH_TOKEN"] }, stale).SIGNIN_AGENT_ENV_TOKENS).not.toContain("fake-token");
  });

  it("with no Serve address, the UI and every SDK origin check get the two loopback origins", () => {
    const { uiConfig, runtime } = localStudioComposition(options());
    const loopback = ["http://127.0.0.1:9440", "http://localhost:9440"];
    expect(uiConfig).toMatchObject({ origins: loopback, publicOrigins: [] });
    expect(runtime.sdkEnvironment).toMatchObject({ STUDIO_ALLOWED_ORIGINS: loopback.join(","), SIGNIN_ORIGINS: loopback.join(",") });
  });

  // The public Sign-ins provider's inputs, all in the SDK's environment only: the machine's id under its public name, and
  // Claude's sign-in mode matching how the seats run Claude.
  it("gives Sign in its machine id as SIGNIN_MACHINE and the seats' Claude mode, and the UI none of them", () => {
    const { runtime } = localStudioComposition(options());
    expect(runtime.sdkEnvironment).toMatchObject({ SIGNIN_MACHINE: "core-x", SIGNIN_CLAUDE: "/bin/claude", SIGNIN_CODEX: "/bin/codex" });
    expect(runtime.sdkEnvironment).not.toHaveProperty("SIGNIN_BOX");
    expect(runtime.sdkEnvironment).not.toHaveProperty("STUDIO_COLLAB_ORIGINS");
    expect(runtime.sdkEnvironment.SIGNIN_CLAUDE_AGENTS_ENV).toBeUndefined();
    const defaultHome = localStudioComposition(options({ claudeAgentsEnv: "default" }));
    expect(defaultHome.runtime.sdkEnvironment.SIGNIN_CLAUDE_AGENTS_ENV).toBe("default");
    expect(Object.keys(runtime.uiEnvironment ?? {}).filter((key) => key.startsWith("SIGNIN_"))).toEqual([]);
  });

  it("lists the owner's tailnet Serve addresses first for the UI and the SDK's own check; with no door, never a funneled one, which is named apart", () => {
    const served = { origins: ["https://box.tailnet.example", "https://box.tailnet.example:8443"], publicOrigins: ["https://box.tailnet.example:8443"] };
    const { uiConfig, runtime } = localStudioComposition({ ...options(), served });
    // The Funnel address is the public internet, and nothing asks a desk Studio's visitor who they are: it isn't admitted.
    const admitted = ["https://box.tailnet.example", "http://127.0.0.1:9440", "http://localhost:9440"];
    expect(uiConfig.origins).toEqual(admitted);
    expect(uiConfig.publicOrigins).toEqual(["https://box.tailnet.example:8443"]);
    expect(runtime.sdkEnvironment.STUDIO_ALLOWED_ORIGINS).toBe(admitted.join(","));
    // The UI reads them at start, so a change restarts it.
    expect(studioUiConfigChange(localStudioComposition(options()).uiConfig, uiConfig, ["config-reload:lead"])).toBe("restart");
  });

  it("a Serve address the owner then funnels leaves a desk Studio's admitted addresses, and the change restarts it", () => {
    const serve = { origins: ["https://box.tailnet.example"], publicOrigins: [] };
    const funnel = { origins: ["https://box.tailnet.example"], publicOrigins: ["https://box.tailnet.example"],
      funnel: { tailscaleVersion: "1.76.1", ports: [{ origin: "https://box.tailnet.example", target: "127.0.0.1:9440", handler: "http" as const }] } };
    const before = localStudioComposition({ ...options(), served: serve });
    const after = localStudioComposition({ ...options(), served: funnel });
    expect(before.uiConfig.origins).toContain("https://box.tailnet.example");
    expect(after.uiConfig.origins).not.toContain("https://box.tailnet.example");
    expect(after.runtime.sdkEnvironment.STUDIO_ALLOWED_ORIGINS).not.toContain("box.tailnet.example");
    expect(after.runtime.sdkEnvironment.STUDIO_LOCAL_SERVE_ORIGINS).toBe("");
    expect(studioUiConfigChange(before.uiConfig, after.uiConfig, ["config-reload:lead", "config-reload:roots"])).toBe("restart");
  });

  it("tells the UI what's funneled, as Core read it, only when something is", () => {
    const facts = { tailscaleVersion: null, ports: [{ origin: "https://box.tailnet.example:10000", target: "127.0.0.1:9440", handler: "tcp" as const }] };
    const served = { origins: [], publicOrigins: [], funnel: facts };
    expect(localStudioComposition({ ...options(), served }).uiConfig.funnel).toEqual(facts);
    expect(localStudioComposition(options()).uiConfig).not.toHaveProperty("funnel");
    expect(localStudioComposition({ ...options(), served: { origins: ["https://box.tailnet.example"], publicOrigins: [] } }).uiConfig).not.toHaveProperty("funnel");
  });

  it("closes the SDK (STUDIO_FUNNEL_EXPOSED) when a funnel may reach its port where Tailscale's mark can't be relied on", () => {
    // options() puts the SDK on 9450 and the UI on 9440.
    const exposedBy = (version: string | null, ...ports: Array<{ origin: string; target: string | null; handler: "http" | "tcp" }>) =>
      localStudioComposition({ ...options(), served: { origins: [], publicOrigins: [], funnel: { tailscaleVersion: version, ports } } })
        .runtime.sdkEnvironment.STUDIO_FUNNEL_EXPOSED;
    const at = (target: string | null, handler: "http" | "tcp" = "tcp") => ({ origin: "https://box.tailnet.example:10000", target, handler });
    // A TCP forward carries whatever Host the visitor writes, so it can reach the SDK's loopback admission.
    expect(exposedBy("1.98.4", at("127.0.0.1:9450"))).toBe(
      "Tailscale Funnel forwards https://box.tailnet.example:10000 (a TCP forward) to this Studio's SDK, and this Studio has no sign-in");
    expect(exposedBy("1.98.4", at("localhost:9450"))).toMatch(/TCP forward/);
    expect(exposedBy("1.98.4", at("[::1]:9450"))).toMatch(/TCP forward/);
    // Tailscale's HTTP proxy marks a Funnel request from 1.72, and the SDK refuses a marked request, so that alone isn't exposure.
    expect(exposedBy("1.72.0", at("127.0.0.1:9450", "http"))).toBe("");
    expect(exposedBy("1.71.9", at("127.0.0.1:9450", "http"))).toMatch(/too old to mark it/);
    expect(exposedBy(null, at("127.0.0.1:9450", "http"))).toMatch(/too old to mark it, or of unknown version/);
    // A funnel whose target Core can't read may be the SDK's.
    expect(exposedBy("1.98.4", at(null))).toMatch(/to a target Core can't read/);
    // Not the SDK's port: the UI's own (Studio closes itself for that), or the SDK's port on another computer.
    expect(exposedBy("1.98.4", at("127.0.0.1:9440"))).toBe("");
    expect(exposedBy("1.98.4", at("10.0.0.5:9450"))).toBe("");
    // Every one that may reach it is named.
    expect(exposedBy("1.98.4", at("127.0.0.1:9450"), { origin: "https://box.tailnet.example:8443", target: null, handler: "tcp" }))
      .toMatch(/:10000 \(a TCP forward\), https:\/\/box\.tailnet\.example:8443 \(to a target Core can't read\)/);
    // Always set: empty with nothing funneled, so a stale value in Core's own environment never reaches the SDK.
    const stale = localStudioComposition({ ...options(), environment: { ...options().environment, STUDIO_FUNNEL_EXPOSED: "stale" } });
    expect(stale.runtime.sdkEnvironment.STUDIO_FUNNEL_EXPOSED).toBe("");
  });

  it("gives the Apps the owner's tailnet Serve addresses as STUDIO_LOCAL_SERVE_ORIGINS, never a funneled one", () => {
    // Apps that read it: a local owner's own Serve addresses join the providers' Origin
    // allow-set (writes from a page opened by the Serve name). The Apps can't tell Serve from Funnel by the URL, so Core
    // leaves the funneled ones out; plain-HTTP Serve counts.
    const served = { origins: ["http://box.tailnet.example:8080", "https://box.tailnet.example", "https://box.tailnet.example:8443"],
      publicOrigins: ["https://box.tailnet.example:8443"] };
    const { runtime } = localStudioComposition({ ...options(), served });
    expect(runtime.sdkEnvironment.STUDIO_LOCAL_SERVE_ORIGINS).toBe("http://box.tailnet.example:8080,https://box.tailnet.example");
  });

  it("sets STUDIO_LOCAL_SERVE_ORIGINS empty without Serve, so a stale value in Core's own environment never reaches the Apps", () => {
    const { runtime } = localStudioComposition({ ...options(), environment: { ...options().environment, STUDIO_LOCAL_SERVE_ORIGINS: "https://stale.example" } });
    expect(runtime.sdkEnvironment.STUDIO_LOCAL_SERVE_ORIGINS).toBe("");
    // Only funneled addresses: none are the owner's tailnet-only ones.
    const funnelOnly = { origins: ["https://box.tailnet.example"], publicOrigins: ["https://box.tailnet.example"] };
    expect(localStudioComposition({ ...options(), served: funnelOnly }).runtime.sdkEnvironment.STUDIO_LOCAL_SERVE_ORIGINS).toBe("");
  });

  it("keeps the Apps' local-owner lists loopback-only with Serve configured, as STUDIO_LOCAL_OWNER=1 requires", () => {
    // With STUDIO_LOCAL_OWNER=1, SIGNIN_ORIGINS must
    // name only http loopback origins, or the sign-in and hosts providers stop at start and Studio's SDK never becomes ready
    // (seen in an integrated run). The same check, as the Apps run it:
    const loopbackOnly = (list: string) => list.split(",").every((o) => { const u = new URL(o); return u.protocol === "http:"
      && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) && u.origin === o; });
    const served = { origins: ["https://box.tailnet.example", "http://box.tailnet.example:8080"], publicOrigins: [] };
    const { runtime } = localStudioComposition({ ...options(), served });
    expect(runtime.sdkEnvironment.STUDIO_LOCAL_OWNER).toBe("1");
    for (const key of ["SIGNIN_ORIGINS"] as const) {
      expect(runtime.sdkEnvironment[key]).toBe("http://127.0.0.1:9440,http://localhost:9440");
      expect(loopbackOnly(runtime.sdkEnvironment[key]!)).toBe(true);
    }
  });

  it("gives the UI host both daemon credentials and the SDK neither", () => {
    const { uiConfig, runtime } = localStudioComposition(options());
    expect(uiConfig).toMatchObject({ bearerEnv: "OPENRIG_AUTH_BEARER_TOKEN", terminalBearerEnv: "OPENRIG_TERMINAL_BEARER_TOKEN" });
    expect(runtime.uiEnvironment).toMatchObject({ OPENRIG_AUTH_BEARER_TOKEN: "synthetic-operator", OPENRIG_TERMINAL_BEARER_TOKEN: "synthetic-terminal" });
    expect(runtime.sdkEnvironment).toMatchObject({ OPENRIG_AUTH_BEARER_TOKEN: undefined, OPENRIG_TERMINAL_BEARER_TOKEN: undefined });
  });

  it("gives the UI host the daemon's key for agents' app requests, and the SDK never; with no key, neither has one, whatever Core's environment says", () => {
    const stale = { PATH: "/usr/bin", OPENRIG_STUDIO_DAEMON_KEY: "stale" };
    const keyed = localStudioComposition({ ...options(), environment: stale, daemonKey: "k-1" }).runtime;
    expect([{ ...keyed.environment, ...keyed.uiEnvironment }, { ...keyed.environment, ...keyed.sdkEnvironment }].map((c) => c.OPENRIG_STUDIO_DAEMON_KEY)).toEqual(["k-1", undefined]);
    const none = localStudioComposition({ ...options(), environment: stale }).runtime;
    expect([{ ...none.environment, ...none.uiEnvironment }, { ...none.environment, ...none.sdkEnvironment }].map((c) => c.OPENRIG_STUDIO_DAEMON_KEY)).toEqual([undefined, undefined]);
  });

  it("tells both children the vendored openrig-core folder, the copy seats load; without one, nothing, whatever Core's environment says", () => {
    const told = (corePluginDir?: string, environment: NodeJS.ProcessEnv = { PATH: "/usr/bin" }) => {
      const { runtime } = localStudioComposition({ ...options(), environment, ...(corePluginDir ? { corePluginDir } : {}) });
      return [{ ...runtime.environment, ...runtime.uiEnvironment }, { ...runtime.environment, ...runtime.sdkEnvironment }]
        .map((child) => child.OPENRIG_CORE_PLUGIN_DIR);
    };
    expect(told("/home/owner/.openrig/plugins/openrig-core")).toEqual(["/home/owner/.openrig/plugins/openrig-core", "/home/owner/.openrig/plugins/openrig-core"]);
    expect(told(undefined, { PATH: "/usr/bin", OPENRIG_CORE_PLUGIN_DIR: "/stale" })).toEqual([undefined, undefined]);
    expect(told("/h/plugins/openrig-core", { PATH: "/usr/bin", OPENRIG_CORE_PLUGIN_DIR: "/stale" })).toEqual(["/h/plugins/openrig-core", "/h/plugins/openrig-core"]);
  });
});

// Never the owner's home folder by default; Files shares the folders the person's teams work in and what the person configured.
describe("the teams' folders in Files, and no automatic home folder", () => {
  const configured = { project: "/home/owner/.openrig/workspace", media: "/studio/data/media" };

  it.each([undefined, true])("keeps Home implicit when automatic folders are %s, including Core's precomputed location", autoTeamRoots => {
    const composed = localStudioComposition({ ...options(), roots: {}, autoTeamRoots,
      teamRoots: [{ folder: "/srv/team", team: "team" }],
      home: { editions: { folder: "/srv/team", path: "project/briefings" } } });
    expect(composed.uiConfig).not.toHaveProperty("home");
    expect(composed.uiConfig.roots).toEqual({ team: "/srv/team" });
  });

  it.each([["~/work", "/fixture/home/work"], ["relative", "/studio/relative"]])("keeps Home at the UI host's resolved content location for %s", (folder, resolved) => {
    const composed = localStudioComposition({ ...options(), studioDir: "/studio", environment: { HOME: "/fixture/home" },
      roots: { project: folder }, autoTeamRoots: false });
    expect(composed.uiConfig.home?.editions.folder).toBe(resolved);
    expect(composed.uiConfig.roots).toEqual({ project: folder });
  });

  it("Studio never adds the owner's home folder by itself; a root the owner configured stays as configured", () => {
    expect(localStudioComposition({ ...options(), roots: configured }).uiConfig.roots).toEqual(configured);
    expect(localStudioComposition({ ...options(), roots: { ...configured, home: "/home/owner" } }).uiConfig.roots)
      .toEqual({ ...configured, home: "/home/owner" });
  });

  it("each team's folder is a root named after the folder, after the configured ones", () => {
    const roots = studioFilesRoots(configured, [{ folder: "/home/owner/bakery", team: "starter" }, { folder: "/srv/lab", team: "research" }]);
    expect(Object.entries(roots)).toEqual([
      ["project", configured.project], ["media", configured.media], ["bakery", "/home/owner/bakery"], ["lab", "/srv/lab"],
    ]);
  });

  it("a name already taken is the folder's name and its team's, then numbered", () => {
    expect(studioFilesRoots(configured, [
      { folder: "/a/app", team: "starter" }, { folder: "/b/app", team: "factory" }, { folder: "/c/app", team: "factory" },
      { folder: "/x/project", team: "starter" },
    ])).toEqual({ ...configured, app: "/a/app", "app · factory": "/b/app", "app · factory 2": "/c/app", "project · starter": "/x/project" });
  });

  // Studio's Press and briefings folders follow the FIRST root. A key of digits
  // only would be listed first (JavaScript orders integer keys first) and move the Press into that team's folder.
  it("a folder named with digits only is named with its team, so the configured roots stay first", () => {
    const roots = studioFilesRoots(configured, [{ folder: "/home/owner/2026", team: "starter" }]);
    expect(Object.keys(roots)).toEqual(["project", "media", "2026 · starter"]);
    expect(roots["2026 · starter"]).toBe("/home/owner/2026");
  });

  it("a folder a configured root already opens adds nothing", () => {
    expect(studioFilesRoots(configured, [{ folder: `${configured.project}/specs`, team: "starter" }, { folder: configured.media, team: "lab" }]))
      .toEqual(configured);
  });

  it("can use only configured roots without adding team folders, including an empty selection", () => {
    const teamRoots = [{ folder: "/srv/lab", team: "research" }];
    expect(studioFilesRoots(configured, teamRoots, false)).toEqual(configured);
    expect(studioFilesRoots({}, teamRoots, false)).toEqual({});
    const composed = localStudioComposition({ ...options(), roots: configured, teamRoots, autoTeamRoots: false });
    expect(composed.uiConfig.roots).toEqual({ ...configured, lab: "/srv/lab" });
    expect(composed.uiConfig.filesRoots).toEqual(configured);
    expect(composed.sdkConfig.roots).toEqual(configured);
    expect(composed.uiConfig).not.toHaveProperty("pressDuties", false);
  });

  it("composes them into the UI's roots, and never into the saved configuration", () => {
    const teamRoots = [{ folder: "/srv/lab", team: "research" }];
    const composed = localStudioComposition({ ...options(), roots: configured, teamRoots });
    expect(composed.uiConfig.roots).toEqual({ ...configured, lab: "/srv/lab" });
    expect(composed.sdkConfig.roots).toEqual(configured);
  });
});

describe("how a running UI takes a change to its config file", () => {
  const CAPABLE = ["config-reload:lead"];
  const before = { port: 9440, frontDoor: "desk", owner: { name: "Ada" }, lead: "operator@kernel", customer: "owner@external",
    humanPrincipals: ["owner@external"], agentRigs: "all", roots: { project: "/work", media: "/studio/data/media" } };
  const changed = (edit: (config: Record<string, unknown>) => void) => {
    const config: Record<string, unknown> = structuredClone(before);
    edit(config);
    return config;
  };

  it.each([
    ["a new lead", (c: Record<string, unknown>) => { c.lead = "builder@project"; }],
    ["a lead removed", (c: Record<string, unknown>) => { delete c.lead; }],
    ["a lead added", (c: Record<string, unknown>) => { c.lead = "builder@project"; }, (c: Record<string, unknown>) => { delete c.lead; }],
    ["a new customer", (c: Record<string, unknown>) => { c.customer = "ada@external"; }],
    ["a customer removed", (c: Record<string, unknown>) => { delete c.customer; }],
    ["a new owner name", (c: Record<string, unknown>) => { c.owner = { name: "Ada Lovelace" }; }],
    ["new human principals", (c: Record<string, unknown>) => { c.humanPrincipals = ["owner@external", "ada@external"]; }],
    ["all four at once", (c: Record<string, unknown>) => {
      Object.assign(c, { lead: "b@p", customer: "c@external", owner: { name: "D" }, humanPrincipals: [] });
    }],
  ])("a UI that re-reads its identity takes %s in place; one that doesn't restarts", (_name, edit, start = () => {}) => {
    const previous = changed(start);
    const next = changed(config => { start(config); edit(config); });
    expect(studioUiConfigChange(previous, next, CAPABLE)).toBe("reload");
    expect(studioUiConfigChange(previous, next, [])).toBe("restart");
    expect(studioUiConfigChange(previous, next, ["something-else"])).toBe("restart");
  });

  it.each([
    ["the port", (c: Record<string, unknown>) => { c.port = 9442; }],
    ["agentRigs", (c: Record<string, unknown>) => { c.agentRigs = ["kernel"]; }],
    ["a root inside roots", (c: Record<string, unknown>) => { c.roots = { project: "/elsewhere", media: "/studio/data/media" }; }],
    ["a new key", (c: Record<string, unknown>) => { c.writes = true; }],
    ["a removed key", (c: Record<string, unknown>) => { delete c.frontDoor; }],
    ["a new lead together with the port", (c: Record<string, unknown>) => { c.lead = "builder@project"; c.port = 9442; }],
  ])("any change to %s restarts, even a UI that re-reads its identity", (_name, edit) => {
    expect(studioUiConfigChange(before, changed(edit), CAPABLE)).toBe("restart");
  });

  // A UI that declares config-reload:roots restarts only its Files host on a roots change; the page stays up.
  it("a roots change reloads in place for a UI that re-reads its roots; together with another key, or without it, it restarts", () => {
    const next = changed(c => { c.roots = { project: "/work", media: "/studio/data/media", lab: "/srv/lab" }; });
    expect(studioUiConfigChange(before, next, ["config-reload:roots"])).toBe("reload");
    expect(studioUiConfigChange(before, next, [...CAPABLE, "config-reload:roots"])).toBe("reload");
    expect(studioUiConfigChange(before, next, CAPABLE)).toBe("restart");
    const withLead = changed(c => { c.roots = next.roots; c.lead = "builder@project"; });
    expect(studioUiConfigChange(before, withLead, ["config-reload:roots"])).toBe("restart");
    expect(studioUiConfigChange(before, withLead, [...CAPABLE, "config-reload:roots"])).toBe("reload");
  });

  it("needs nothing when nothing changed, whatever the key order or whitespace of the text it came from", () => {
    const text = JSON.stringify(before, null, 2);
    const reordered = `{ "roots": {"media":"/studio/data/media","project":"/work"}, "agentRigs":"all", "humanPrincipals":["owner@external"],
      "customer":"owner@external","lead":"operator@kernel","owner":{"name":"Ada"},"frontDoor":"desk","port":9440 }`;
    for (const capabilities of [CAPABLE, []]) {
      expect(studioUiConfigChange(JSON.parse(text), JSON.parse(reordered), capabilities)).toBe("none");
      expect(studioUiConfigChange(before, structuredClone(before), capabilities)).toBe("none");
    }
  });
});

// The preview slots (the UI port +41..44) in the UI's config, each with its loopback origin first and the owner's Serve
// address for that slot after it. `origin` stays for a Studio UI that reads only that one.
describe("preview slots in the UI's config", () => {
  const loopback = (port: number) => `http://127.0.0.1:${port}`;

  it("writes the four slots with their loopback origin, and only loopback without Serve", () => {
    const want = { slots: [9481, 9482, 9483, 9484].map((port) => ({ port, origin: loopback(port), origins: [loopback(port)] })) };
    expect(localStudioComposition(options()).uiConfig.previews).toEqual(want);
  });

  it("adds a slot's Serve address after its loopback origin", () => {
    const served = { origins: [], publicOrigins: [], slots: { 9482: { origins: ["https://box.tailnet.example:9482"], publicOrigins: [] } } };
    const slots = localStudioComposition({ ...options(), served }).uiConfig.previews.slots;
    expect(slots[1]).toEqual({ port: 9482, origin: loopback(9482), origins: [loopback(9482), "https://box.tailnet.example:9482"] });
    expect(slots[0]).toEqual({ port: 9481, origin: loopback(9481), origins: [loopback(9481)] });
  });

  it("leaves a funneled slot address out of that slot's origins", () => {
    const served = { origins: [], publicOrigins: [], slots: {
      9482: { origins: ["https://box.tailnet.example:9482"], publicOrigins: [] },
      9484: { origins: ["https://box.tailnet.example:9484"], publicOrigins: ["https://box.tailnet.example:9484"] } } };
    const desk = localStudioComposition({ ...options(), served }).uiConfig.previews.slots;
    expect(desk[1]!.origins).toEqual([loopback(9482), "https://box.tailnet.example:9482"]);
    expect(desk[3]).toEqual({ port: 9484, origin: loopback(9484), origins: [loopback(9484)] });
  });
});
