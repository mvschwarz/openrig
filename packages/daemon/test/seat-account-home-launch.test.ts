import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { CodexResumeAdapter } from "../src/adapters/codex-resume.js";
import { mockShellCommand } from "./helpers/shell-command-mock.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

function fixture(shell = "sh", persisted = false, configured?: string) {
  const root = mkdtempSync(path.join(tmpdir(), "seat-account-home-")); roots.push(root);
  const bin = path.join(root, "bin"); mkdirSync(bin);
  const home = path.join(root, "selected-account"); mkdirSync(home);
  const cli = path.join(bin, "rig"); writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  for (const runtime of ["codex", "claude"]) writeFileSync(path.join(bin, runtime), `#!/bin/sh
printf '%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s' "\${CODEX_HOME-}" "\${CLAUDE_CONFIG_DIR-}" "\${CLAUDE_CODE_OAUTH_TOKEN+set}" "\${ANTHROPIC_API_KEY+set}" "\${OPENAI_API_KEY+set}" "\${CODEX_ACCESS_TOKEN+set}" "\${OPENAI_FEDERATION_RULE_ID+set}" "\${OPENAI_IDENTITY_TOKEN_FILE+set}" "\${OPENAI_PROJECT_ID+set}" "\${AWS_BEARER_TOKEN_BEDROCK+set}" "\${ANTHROPIC_PROFILE+set}" "\${ANTHROPIC_FEDERATION_RULE_ID+set}" "\${ANTHROPIC_ORGANIZATION_ID+set}"
`, { mode: 0o700 });
  const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
  const tmux = { getPaneCommand: async () => shell, getSessionEnv: async (_session: string, key: string) => identity[key] } as unknown as TmuxAdapter;
  const env = { PATH: `${bin}:/usr/bin:/bin`, HOME: root, OPENRIG_HOME: path.join(root, "instance") };
  const launch = new SeatLaunchEnvironment(tmux, env, root, cli, undefined, persisted ? (_node, _runtime, ignoreAccountHome) => ignoreAccountHome ? configured : home : undefined);
  return { root, home, launch, env, tmux, cli, bin };
}

describe.skipIf(process.platform === "win32")("an isolated account-home launch", () => {
  it.each(["codex", "claude-code"])("%s selects its home and removes inherited provider credentials only in its child", async runtime => {
    const f = fixture();
    const command = await f.launch.command("seat@rig", runtime === "codex" ? "codex --version" : "claude --version", {
      nodeId: "node", runtime, accountHome: f.home, ...(runtime === "codex" ? { codexCwd: f.root } : {}),
    });
    const env = { ...f.env, CLAUDE_CODE_OAUTH_TOKEN: "synthetic-old-token", ANTHROPIC_API_KEY: "synthetic-old-key", OPENAI_API_KEY: "synthetic-old-openai",
      CODEX_ACCESS_TOKEN: "synthetic-old-access", OPENAI_FEDERATION_RULE_ID: "synthetic-old-rule", OPENAI_IDENTITY_TOKEN_FILE: "/synthetic-old-identity-file",
      OPENAI_PROJECT_ID: "synthetic-old-project", AWS_BEARER_TOKEN_BEDROCK: "synthetic-old-bedrock", ANTHROPIC_PROFILE: "synthetic-profile", ANTHROPIC_FEDERATION_RULE_ID: "synthetic-rule", ANTHROPIC_ORGANIZATION_ID: "synthetic-org" };
    expect(command).not.toContain("synthetic-");
    const { stdout } = await exec("/bin/sh", ["-c", command], { env, timeout: 5000 });
    const observed = stdout.split("|");
    expect(observed[runtime === "codex" ? 0 : 1]).toBe(f.home);
    expect(observed.slice(2)).toEqual(["", "", "", "", "", "", "", "", "", "", ""]);
    expect(env.OPENAI_API_KEY).toBe("synthetic-old-openai");
    expect(env.ANTHROPIC_PROFILE).toBe("synthetic-profile");
  });

  it("a later launch reads the committed selection when no staged override is given", async () => {
    const f = fixture("sh", true);
    const command = await f.launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", codexCwd: f.root });
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: { ...f.env, OPENAI_API_KEY: "synthetic-old-key" }, timeout: 5000 });
    expect(stdout.split("|")[0]).toBe(f.home);
    expect(stdout.split("|")[4]).toBe("");
  });

  it.each(["codex", "claude-code"])("an explicit %s clear launches the configured or native default before the old selection commits away", async runtime => {
    for (const configured of [undefined, "/accounts/configured"]) {
      const f = fixture("sh", true, configured);
      const command = await f.launch.command("seat@rig", runtime === "codex" ? "codex --version" : "claude --version", {
        nodeId: "node", runtime, accountHome: null, ...(runtime === "codex" ? { codexCwd: f.root } : {}),
      });
      const { stdout } = await exec("/bin/sh", ["-c", command], { env: { ...f.env, CODEX_HOME: f.home, CLAUDE_CONFIG_DIR: f.home }, timeout: 5000 });
      expect(stdout.split("|")[runtime === "codex" ? 0 : 1]).toBe(configured ?? "");
    }
  });

  it("refuses a pane shell that cannot enforce isolation instead of starting on another account", async () => {
    const f = fixture("fish");
    const command = await f.launch.command("seat@rig", "claude --version", { nodeId: "node", runtime: "claude-code", accountHome: f.home });
    expect(command).not.toContain("claude --version");
    await expect(exec("/bin/sh", ["-c", command], { env: f.env, timeout: 5000 })).rejects.toMatchObject({ code: 1 });
  });
});

// #3703, Root's decision (12-08 11:21Z): a legacy pod-less Codex resume with a selected account home or a launch wrapper
// whose launch-environment correction fails starts anyway, with a truthful warning, instead of the refusal the node made it
// reach. The inherited provider keys are still removed and the selected account's home is still the one Codex reads. Every
// other launch keeps its refusal. These run the command under /bin/sh: the fallback is a plain `env` invocation, the same
// shape as the existing legacy fallback; fish and Nushell panes themselves weren't run.
describe.skipIf(process.platform === "win32")("a legacy Codex resume whose launch correction fails warns and starts", () => {
  const synthetic = { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-old-token", ANTHROPIC_API_KEY: "synthetic-old-key", OPENAI_API_KEY: "synthetic-old-openai",
    CODEX_ACCESS_TOKEN: "synthetic-old-access", OPENAI_FEDERATION_RULE_ID: "synthetic-old-rule", OPENAI_IDENTITY_TOKEN_FILE: "/synthetic-old-identity-file",
    OPENAI_PROJECT_ID: "synthetic-old-project", AWS_BEARER_TOKEN_BEDROCK: "synthetic-old-bedrock", ANTHROPIC_PROFILE: "synthetic-profile",
    ANTHROPIC_FEDERATION_RULE_ID: "synthetic-rule", ANTHROPIC_ORGANIZATION_ID: "synthetic-org", CODEX_HOME: "/synthetic/pane-codex-home" };

  it.each([
    ["the pane's shell isn't POSIX", "fish", "node", /pane's shell \(fish\)/],
    ["the session names another seat", "sh", "another-node", /another seat/],
  ])("%s: it starts on the selected account's home with inherited provider keys removed, and says what wasn't corrected", async (_case, shell, nodeId, why) => {
    const f = fixture(shell);
    const warnings: string[] = [];
    const command = await f.launch.command("seat@rig", "codex --version", { nodeId, runtime: "codex", accountHome: f.home, codexCwd: f.root,
      startOnFailedCorrection: (warning: string) => warnings.push(warning) });
    expect(command).toContain("codex --version");
    expect(command).not.toContain("synthetic-");
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: { ...f.env, ...synthetic }, timeout: 5000 });
    const observed = stdout.split("|");
    expect(observed[0]).toBe(f.home);
    expect(observed.slice(2)).toEqual(["", "", "", "", "", "", "", "", "", "", ""]);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(why);
    expect(warnings[0]).toContain("started without OpenRig's session identity and rig commands");
    expect(warnings[0]).toContain("on the selected account's home (CODEX_HOME) with inherited provider keys removed");
    expect(warnings[0]).not.toContain("synthetic-");
  });

  // #3703 r2 F1 (both halves): the pane's command is whatever tmux reports, so the warning names only a fixed label for a
  // shell OpenRig recognises, and one fixed fallback for anything else; the launch proceeds either way.
  it("names only a fixed label for the pane's shell: an arbitrary pane command never reaches the warning, and the launch proceeds", async () => {
    const marker = "marker-7f3a-not-a-shell";
    const f = fixture(marker);
    const warnings: string[] = [];
    const command = await f.launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", accountHome: f.home, codexCwd: f.root,
      startOnFailedCorrection: (warning: string) => warnings.push(warning) });
    expect(command).toContain("codex --version");
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: { ...f.env, ...synthetic }, timeout: 5000 });
    expect(stdout.split("|")[0]).toBe(f.home);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).not.toContain(marker);
    expect(warnings[0]).toContain("the pane's shell is an unsupported or unreadable one");
    // A pane command that names an object's own property is no label either.
    const g = fixture("constructor");
    const named: string[] = [];
    await g.launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", accountHome: g.home, codexCwd: g.root,
      startOnFailedCorrection: (warning: string) => named.push(warning) });
    expect(named[0]).toContain("the pane's shell is an unsupported or unreadable one");
  });

  it("never starts on another credential: the selected home wins over the daemon's and the pane's CODEX_HOME", async () => {
    const f = fixture("fish");
    const launch = new SeatLaunchEnvironment(f.tmux, f.env, f.root, f.cli, "/synthetic/daemon-codex-home");
    const command = await launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", accountHome: f.home, codexCwd: f.root,
      startOnFailedCorrection: () => {} });
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: { ...f.env, ...synthetic }, timeout: 5000 });
    expect(stdout.split("|")[0]).toBe(f.home);
  });

  it("starts through a launch wrapper it can resolve, and keeps the refusal for one it can't", async () => {
    const f = fixture("fish");
    writeFileSync(path.join(f.bin, "wrap"), "#!/bin/sh\nexec \"$@\"\n", { mode: 0o700 });
    const warnings: string[] = [];
    const wrapped = await f.launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", accountHome: f.home, codexCwd: f.root,
      launchWrapper: ["wrap"], startOnFailedCorrection: (warning: string) => warnings.push(warning) });
    expect(wrapped).toContain(path.join(f.bin, "wrap"));
    const { stdout } = await exec("/bin/sh", ["-c", wrapped], { env: { ...f.env, ...synthetic }, timeout: 5000 });
    expect(stdout.split("|")[0]).toBe(f.home);
    expect(warnings[0]).toContain("through its launch wrapper");
    const missing = await f.launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", accountHome: f.home, codexCwd: f.root,
      launchWrapper: ["missing-wrapper"], startOnFailedCorrection: () => {} });
    expect(missing).not.toContain("codex --version");
    expect(missing).toContain("no agent started");
  });

  it("every other launch keeps its refusal: the same failure without the legacy resume's opt-in starts nothing", async () => {
    const f = fixture("fish");
    const command = await f.launch.command("seat@rig", "codex --version", { nodeId: "node", runtime: "codex", accountHome: f.home, codexCwd: f.root });
    expect(command).not.toContain("codex --version");
    await expect(exec("/bin/sh", ["-c", command], { env: f.env, timeout: 5000 })).rejects.toMatchObject({ code: 1 });
  });
  // #3703 r3 F1 (CodeRabbit BLbdT; both review halves): a legacy seat's restore prepares Codex for the account home it read (A).
  // If the valid writer records another home (B) while that preparation awaits, the launch still runs on A, the home the
  // managed config, plugin and probes were prepared for, with inherited provider keys removed.
  it("keeps the prepared account home through dispatch when the seat's selection changes during preparation", async () => {
    const f = fixture();
    const other = path.join(f.root, "account-b"); mkdirSync(other);
    let selected = f.home;
    const launch = new SeatLaunchEnvironment(f.tmux, f.env, f.root, f.cli, undefined,
      (_node, _runtime, ignoreAccountHome) => ignoreAccountHome ? undefined : selected);
    const prepared: Array<string | undefined> = [];
    const sent: string[] = [];
    const tmux = mockShellCommand({
      sendText: async (_target: string, text: string) => { sent.push(text); return { ok: true as const }; },
      sendKeys: async () => ({ ok: true as const }),
      getPaneCommand: async () => "codex",
      capturePaneContent: async () => "OpenAI Codex (v0.0.0)\n› Ask Codex to do anything",
    } as unknown as TmuxAdapter);
    const adapter = new CodexResumeAdapter(tmux, { seatLaunchEnvironment: launch,
      ensureManagedConfig: async (home?: string) => { prepared.push(home); selected = other; } });
    const res = await adapter.resume("seat@rig", "codex_id", "uuid-123", f.root, null, "floor", undefined, undefined,
      false, false, false, f.home, undefined, undefined, undefined, undefined, "node", f.home);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(prepared).toEqual([f.home]);
    expect(sent[0]).not.toContain(other);
    const { stdout } = await exec("/bin/sh", ["-c", sent[0]!], { env: { ...f.env, ...synthetic }, timeout: 5000 });
    expect(stdout.split("|")[0]).toBe(f.home);
    expect(stdout.split("|").slice(2)).toEqual(["", "", "", "", "", "", "", "", "", "", ""]);
  });
});
