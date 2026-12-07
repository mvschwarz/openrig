// A managed Codex seat leaves the person's conversation plugin (openrig@openrig-app) out of its own process: that plugin
// brings the team's replies into the person's conversation, and loaded in a seat its hook review stops the seat at
// startup. The launch override is added only when the seat's Codex home names the plugin, and nothing is written.
import { describe, expect, it, vi } from "vitest";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import {
  CODEX_CONVERSATION_PLUGIN_OFF, codexConfigNamesConversationPlugin, codexHonoursPluginOverride, type CodexConfigLayerRead,
} from "../src/domain/codex-core-plugin-install.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { provenCodexResume } from "./helpers/codex-resume-proof.js";

const OFF = " -c 'plugins.openrig@openrig-app.enabled=false'";
const NAMED = '[marketplaces.openrig-app]\nsource_type = "local"\nsource = "/opt/openrig/plugins/openrig-codex"\n\n'
  + '[plugins."openrig@openrig-app"]\nenabled = true\n\n[plugins."openrig-core@openrig"]\nenabled = true\n';
const CORE_ONLY = '[plugins."openrig-core@openrig"]\nenabled = true\n';

function layer(content: string | null, name = "user config"): CodexConfigLayerRead {
  return content === null ? { name, path: `/x/${name}`, state: "absent" } : { name, path: `/x/${name}`, state: "read", content };
}

function mockTmux(overrides?: Partial<TmuxAdapter>): TmuxAdapter {
  return mockShellCommand({
    sendText: vi.fn(async () => ({ ok: true as const })),
    hasSession: vi.fn(async () => true),
    getPaneCommand: vi.fn(async () => "codex"),
    capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
    createSession: vi.fn(async () => ({ ok: true as const })),
    killSession: vi.fn(async () => ({ ok: true as const })),
    listSessions: vi.fn(async () => []),
    listWindows: vi.fn(async () => []),
    listPanes: vi.fn(async () => []),
    sendKeys: vi.fn(async () => ({ ok: true as const })),
    getPanePid: vi.fn(async () => null),
    ...overrides,
  } as unknown as TmuxAdapter);
}

function mockFs(files: Record<string, string>): CodexAdapterFsOps & { _store: Record<string, string> } {
  const store: Record<string, string> = { ...files };
  return {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    listFiles: (dir: string) => Object.keys(store).filter((k) => k.startsWith(dir + "/")).map((k) => k.slice(dir.length + 1)),
    _store: store,
  } as CodexAdapterFsOps & { _store: Record<string, string> };
}

function binding(overrides: Partial<NodeBinding> = {}): NodeBinding {
  return { id: "b1", nodeId: "n1", tmuxSession: "r01-qa", tmuxWindow: null, tmuxPane: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/project", ...overrides };
}

function adapter(files: Record<string, string>, extra: Partial<ConstructorParameters<typeof CodexRuntimeAdapter>[0]> = {}) {
  const tmux = mockTmux();
  const fsOps = mockFs(files);
  const codex = new CodexRuntimeAdapter({ tmux, fsOps, codexHome: "/codex-home", codexSystemConfigDir: "/codex-system",
    listProcesses: () => [], sleep: async () => {}, ...extra });
  return { codex, tmux, fsOps, sent: () => (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[1] as string) };
}

describe("which config names the conversation plugin", () => {
  it("is named by an entry for openrig@openrig-app in any readable layer, whatever its enabled value", () => {
    expect(codexConfigNamesConversationPlugin([layer(null, "system config"), layer(NAMED)])).toBe(true);
    expect(codexConfigNamesConversationPlugin([layer('[plugins."openrig@openrig-app"]\nenabled = false\n', "system config")])).toBe(true);
  });

  it("isn't named by the team plugin alone, an absent or unparseable file, or another marketplace's openrig", () => {
    expect(codexConfigNamesConversationPlugin([layer(CORE_ONLY)])).toBe(false);
    expect(codexConfigNamesConversationPlugin([layer(null)])).toBe(false);
    expect(codexConfigNamesConversationPlugin([layer("[plugins\nbroken")])).toBe(false);
    expect(codexConfigNamesConversationPlugin([layer('[plugins."openrig@other"]\nenabled = true\n')])).toBe(false);
    expect(codexConfigNamesConversationPlugin([{ name: "user config", path: "/x", state: "unreadable", reason: "EACCES" }])).toBe(false);
  });

  it("keeps the key unquoted with .enabled, the form Codex's dot-splitting override parser targets", () => {
    expect(CODEX_CONVERSATION_PLUGIN_OFF).toBe("plugins.openrig@openrig-app.enabled=false");
  });

  it("the override reaches plugin loading from Codex 0.151.0", () => {
    for (const v of ["0.151.0", "0.153.4", "0.171.0", "0.174.0", "1.0.0", " 0.164.0\n"]) expect(codexHonoursPluginOverride(v), v).toBe(true);
    for (const v of ["0.150.1", "0.126.0", "codex-cli", ""]) expect(codexHonoursPluginOverride(v), v).toBe(false);
  });
});

describe("a managed Codex launch leaves the conversation plugin out", () => {
  it("fresh: adds the override right after OpenRig's operational flags, and writes nothing", async () => {
    const { codex, sent, fsOps } = adapter({ "/codex-home/config.toml": NAMED });
    const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(result.ok).toBe(true);
    expect(sent()[0]).toContain(`'-c' 'check_for_update_on_startup=false'${OFF} -c 'allow_login_shell=false'`);
    expect(sent()[0]).not.toContain("openrig-core@openrig");
    expect(fsOps._store["/codex-home/config.toml"]).toBe(NAMED);
    expect(result.ok && result.warnings).toBeFalsy();
  });

  it("fork and resume compose the same override", async () => {
    const forked = adapter({ "/codex-home/config.toml": NAMED });
    await forked.codex.launchHarness(binding(), { name: "dev-qa@test-rig", forkSource: { kind: "native_id", value: "parent-thread-id" } });
    expect(forked.sent()[0]).toMatch(/ codex .*-c 'plugins\.openrig@openrig-app\.enabled=false'.* fork /);

    const proof = provenCodexResume("sess-456");
    const tmux = mockTmux({ getPanePid: proof.getPanePid });
    const resumed = new CodexRuntimeAdapter({ tmux, fsOps: mockFs({ "/codex-home/config.toml": NAMED }), codexHome: "/codex-home",
      codexSystemConfigDir: "/codex-system", listProcesses: proof.listProcesses as never, readResumeEvidence: proof.readResumeEvidence });
    const result = await resumed.launchHarness(binding(), { name: "dev-qa@test-rig", resumeToken: "sess-456" });
    expect(result.ok).toBe(true);
    const command = (tmux.sendText as ReturnType<typeof vi.fn>).mock.calls[0]![1] as string;
    expect(command).toMatch(/ codex .*-c 'plugins\.openrig@openrig-app\.enabled=false'.* resume 'sess-456'/);
  });

  it("adds nothing when the Codex home doesn't name it, so a person without the plugin sees no change", async () => {
    const { codex, sent } = adapter({ "/codex-home/config.toml": CORE_ONLY });
    await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(sent()[0]).not.toContain("openrig@openrig-app");
  });

  it("reads the Codex home the seat runs in: its own CODEX_HOME, not the default one", async () => {
    const seatHome = (id: string) => id === "n1" ? "/seat-home" : undefined;
    const own = adapter({ "/codex-home/config.toml": NAMED, "/seat-home/config.toml": CORE_ONLY }, { seatHome });
    const ownResult = await own.codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(ownResult.ok, JSON.stringify(ownResult)).toBe(true);
    expect(own.sent()[0]).toContain("CODEX_HOME='/seat-home'");
    expect(own.sent()[0]).not.toContain("openrig@openrig-app");

    const ownNamed = adapter({ "/codex-home/config.toml": CORE_ONLY, "/seat-home/config.toml": NAMED }, { seatHome });
    await ownNamed.codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(ownNamed.sent()[0]).toContain(OFF);
  });

  it("counts the system config Codex reads too", async () => {
    const { codex, sent } = adapter({ "/codex-system/config.toml": NAMED });
    await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(sent()[0]).toContain(OFF);
  });

  it("on a Codex older than 0.151.0 still passes it, and says the seat may stop at the plugin's hook review", async () => {
    const { codex } = adapter({ "/codex-home/config.toml": NAMED },
      { resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.150.1" }) });
    const result = await codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(result.ok && result.warnings).toEqual([expect.stringContaining(
      "Codex 0.150.1 can't leave your conversation plugin openrig@openrig-app out of this seat (that needs Codex 0.151.0 or later)")]);

    const current = adapter({ "/codex-home/config.toml": NAMED },
      { resolveManagedConfigSettings: async () => ({ enabled: false, codexVersion: "0.171.0" }) });
    const ok = await current.codex.launchHarness(binding(), { name: "dev-qa@test-rig" });
    expect(ok.ok && ok.warnings).toBeFalsy();
  });
});

describe("restore's resume path leaves it out the same way", () => {
  it("asks for the home it resumes in and carries the override and any note", async () => {
    const sendText = vi.fn(async () => ({ ok: true as const }));
    const tmux = mockShellCommand({
      sendText, sendKeys: vi.fn(async () => ({ ok: true as const })),
      getPaneCommand: vi.fn(async () => "codex"),
      capturePaneContent: vi.fn(async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything"),
      createSession: async () => ({ ok: true as const }), killSession: async () => ({ ok: true as const }),
      listSessions: async () => [], listWindows: async () => [], listPanes: async () => [], hasSession: async () => false,
    } as unknown as TmuxAdapter);
    const asked: Array<string | undefined> = [];
    const resume = new CodexResumeAdapter(tmux, { codexHome: "/codex-home",
      conversationPluginOff: async (home) => { asked.push(home); return { arg: OFF, warning: "a note" }; } });
    const result = await resume.resume("r99-demo1-impl", "codex_id", "uuid-123", "/repo");
    expect(asked).toEqual(["/codex-home"]);
    expect(sendText.mock.calls[0]![1]).toContain(`'-c' 'check_for_update_on_startup=false'${OFF}`);
    expect(result.ok && result.warnings).toEqual(["a note"]);
  });
});
