import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { claudeSeatTokenFallbackNotice, claudeSeatTokenStep, isClaudeSeatTokenFallback, isClaudeSeatTokenUnknown } from "../src/domain/claude-seat-token.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import { claudeTokenStepSessionProblem, SeatLaunchEnvironment } from "../src/domain/seat-launch-environment.js";
import { TmuxAdapter, type TmuxFileOps } from "../src/adapters/tmux.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { createFullTestDb } from "./helpers/test-app.js";

// A Claude seat can be given its own subscription credential: an operator label and a token file. The managed launch
// reads the file when Claude starts, so the value never passes through OpenRig (its records, the launch command, argv or
// logs), and Claude doesn't start on another login when the file can't be read.

const exec = promisify(execFile);
const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });
const SYNTHETIC = "synthetic-fixture-value-not-a-credential";

function fixture(ref?: { label: string; tokenFile: string; kind?: "api-key" }, daemonEnv: Record<string, string> = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"), home = path.join(root, "home"), cwd = path.join(root, "work");
  for (const dir of [bin, home, cwd]) mkdirSync(dir);
  const claude = path.join(bin, "claude");
  writeFileSync(claude, `#!/bin/sh
if [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; exit 0; fi
if [ -n "\${ANTHROPIC_API_KEY-}" ]; then printf '{"API":"%s","TOKEN":"%s"}' "$ANTHROPIC_API_KEY" "\${CLAUDE_CODE_OAUTH_TOKEN-absent}"; else printf '{"TOKEN":"%s"}' "\${CLAUDE_CODE_OAUTH_TOKEN-absent}"; fi
`);
  chmodSync(claude, 0o700);
  const db = new Database(":memory:"); cleanup.push(() => { db.close(); });
  db.exec(`CREATE TABLE rigs(id TEXT, env_json TEXT);
    CREATE TABLE nodes(id TEXT, rig_id TEXT, runtime TEXT, cwd TEXT, env_json TEXT, claude_token_ref TEXT);
    CREATE TABLE bindings(id TEXT, node_id TEXT, tmux_session TEXT, tmux_pane TEXT);
    CREATE TABLE occupant_tenures(node_id TEXT, generation_uuid TEXT, generation_ordinal INTEGER);`);
  db.prepare("INSERT INTO rigs VALUES ('rig', NULL)").run();
  db.prepare("INSERT INTO nodes VALUES ('node', 'rig', 'claude-code', ?, NULL, ?)").run(cwd, ref ? JSON.stringify(ref) : null);
  db.exec("INSERT INTO bindings VALUES ('b', 'node', 'seat@rig', '%1'); INSERT INTO occupant_tenures VALUES ('node', 'gen', 1)");
  const managed = new ClaudeManagedLaunch(db, { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ...daemonEnv }, {}, async () => undefined);
  const events: unknown[] = [];
  managed.onTokenNotApplied = (event) => { events.push(event); };
  const prepare = () => managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1" }, "auto");
  const command = async (accountHome?: string, accountToken?: { label: string; tokenFile: string }) => (await managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", ...(accountHome ? { accountHome, accountToken: accountToken ?? null } : {}) }, "auto")).command(["--permission-mode", "auto"]);
  // `pane` is what the pane shell itself exports.
  const run = (cmd: string, pane: Record<string, string> = {}) => exec("/bin/sh", ["-c", cmd], { env: { PATH: "/usr/bin:/bin", ...pane }, timeout: 5000 });
  return { root, command, prepare, run, events, db, managed };
}

describe.skipIf(process.platform === "win32")("a Claude seat's own subscription token file", () => {
  it.each(["missing-key", "relative-cwd", "conflicting-settings"])("classic launch and resume return structured credential failure: %s", async problem => {
    const f = fixture();
    const tokenFile = path.join(f.root, "key");
    if (problem !== "missing-key") writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    f.db.prepare("UPDATE nodes SET claude_token_ref = ?").run(JSON.stringify({ label: "api", tokenFile, kind: "api-key" }));
    if (problem === "relative-cwd") f.db.exec("UPDATE nodes SET cwd = 'relative'");
    if (problem === "conflicting-settings") {
      mkdirSync(path.join(f.root, "work", ".claude"));
      writeFileSync(path.join(f.root, "work", ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "synthetic-conflict" } }));
    }
    const sendText = vi.fn(), sendKeys = vi.fn(), sendShellCommand = vi.fn();
    const tmux = { sendText, sendKeys, sendShellCommand } as unknown as TmuxAdapter;
    const adapter = new ClaudeCodeAdapter({ tmux, claudeManagedLaunch: f.managed });
    await expect(adapter.launchHarness({ nodeId: "node", tmuxSession: "seat@rig", cwd: path.join(f.root, "work") } as never,
      { name: "seat" })).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Selected API-key|Claude credential settings/) });
    const resume = new ClaudeResumeAdapter(tmux, { claudeManagedLaunch: f.managed });
    await expect(resume.resume("seat@rig", "claude_id", "original", path.join(f.root, "work"), undefined, undefined, undefined, "node"))
      .resolves.toMatchObject({ ok: false, code: "api_key_unavailable" });
    expect(sendText).not.toHaveBeenCalled();
    expect(sendKeys).not.toHaveBeenCalled();
    expect(sendShellCommand).not.toHaveBeenCalled();
  });

  it("a staged API successor rechecks its own reference and home rather than the predecessor's missing key", async () => {
    const f = fixture({ label: "old-api", tokenFile: "/synthetic/missing-old-api", kind: "api-key" });
    const selected = path.join(f.root, "next-account"); mkdirSync(selected);
    const tokenFile = path.join(f.root, "new-key"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT");
    f.db.prepare("UPDATE nodes SET account_home = ? WHERE id = 'node'").run(path.join(f.root, "old-account"));
    const prepared = await f.managed.prepare({ nodeId: "node", session: "staging", pane: "%2", generation: "next-gen", accountHome: selected,
      accountToken: { label: "new-api", tokenFile, kind: "api-key" },
      runtimeSwitch: { fromRuntime: "claude-code", session: "seat@rig", pane: "%1", generation: "gen" } }, "auto");
    expect(prepared.configDir).toBe(selected);
    expect(JSON.parse((await f.run(prepared.command([]))).stdout)).toEqual({ API: SYNTHETIC, TOKEN: "absent" });
    writeFileSync(path.join(selected, "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "synthetic-conflict" } }));
    expect(() => prepared.command([])).toThrow(/credential settings could override/);
  });

  it("an API-key reference works inside a persisted account home without losing its allowed helper", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "integrated-account-api-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const selected = path.join(root, "selected"); mkdirSync(selected);
    writeFileSync(path.join(selected, "settings.json"), JSON.stringify({ apiKeyHelper: "synthetic-unused-helper" }));
    const tokenFile = path.join(root, "api-key"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "api", tokenFile, kind: "api-key" });
    f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT");
    f.db.prepare("UPDATE nodes SET account_home = ? WHERE id = 'node'").run(selected);
    expect((await f.prepare()).configDir).toBe(selected);
    expect(JSON.parse((await f.run(await f.command())).stdout)).toEqual({ API: SYNTHETIC, TOKEN: "absent" });
  });

  it("an explicit account home ignores the old seat token and inherited provider credentials", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "isolated-claude-home-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "old-token");
    writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "old-account", tokenFile }, {
      CLAUDE_CODE_OAUTH_TOKEN: "old-fixture", ANTHROPIC_API_KEY: "old-api-fixture", CODEX_ACCESS_TOKEN: "old-access-fixture",
      OPENAI_FEDERATION_RULE_ID: "old-rule-fixture", OPENAI_IDENTITY_TOKEN_FILE: "/old-identity-file-fixture",
      OPENAI_PROJECT_ID: "old-project-fixture", AWS_BEARER_TOKEN_BEDROCK: "old-bedrock-fixture", ANTHROPIC_PROFILE: "synthetic-profile", ANTHROPIC_FEDERATION_RULE_ID: "synthetic-rule", ANTHROPIC_ORGANIZATION_ID: "synthetic-org",
    });
    const selected = path.join(root, "selected-account"); mkdirSync(selected);
    writeFileSync(path.join(f.root, "bin", "claude"), `#!/bin/sh
if [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; exit 0; fi
printf '%s|%s|%s|%s|%s|%s|%s|%s|%s|%s|%s' "$CLAUDE_CONFIG_DIR" "\${CLAUDE_CODE_OAUTH_TOKEN+set}" "\${ANTHROPIC_API_KEY+set}" "\${CODEX_ACCESS_TOKEN+set}" "\${OPENAI_FEDERATION_RULE_ID+set}" "\${OPENAI_IDENTITY_TOKEN_FILE+set}" "\${OPENAI_PROJECT_ID+set}" "\${AWS_BEARER_TOKEN_BEDROCK+set}" "\${ANTHROPIC_PROFILE+set}" "\${ANTHROPIC_FEDERATION_RULE_ID+set}" "\${ANTHROPIC_ORGANIZATION_ID+set}"
`);
    const command = await f.command(selected);
    expect(command).not.toContain(tokenFile);
    expect(command).not.toContain(SYNTHETIC);
    const result = await f.run(command, {
      CLAUDE_CODE_OAUTH_TOKEN: "pane-old-fixture", ANTHROPIC_API_KEY: "pane-old-api-fixture", CODEX_ACCESS_TOKEN: "pane-old-access-fixture",
      OPENAI_FEDERATION_RULE_ID: "pane-old-rule-fixture", OPENAI_IDENTITY_TOKEN_FILE: "/pane-old-identity-file-fixture",
      OPENAI_PROJECT_ID: "pane-old-project-fixture", AWS_BEARER_TOKEN_BEDROCK: "pane-old-bedrock-fixture", ANTHROPIC_PROFILE: "pane-profile", ANTHROPIC_FEDERATION_RULE_ID: "pane-rule", ANTHROPIC_ORGANIZATION_ID: "pane-org",
    });
    expect(result.stdout).toBe(`${selected}||||||||||`);
    expect(f.events).toEqual([]);
  });

  // A staged clear takes the seat back to its configured default login, so each credential here is named by where it comes from.
  // - The old account's own token is the seat's saved reference: a readable file holding its own value. The clear passes no
  //   reference, so it is never applied, read or recovered as the default, readable or not.
  // - The old account's home, which the shell may still name, isn't the successor's: it gets the configured one.
  // - A CLAUDE_CODE_OAUTH_TOKEN the new staging shell exports comes from the configured default environment (its startup
  //   files, here), so the successor keeps it, as any launch on the default login does. With none there, it gets none.
  // That the staging session is built only from configured environment, never the predecessor's, is pinned in
  // successor-session-launcher.test.ts.
  it.each([undefined, "/accounts/member", "/accounts/daemon"])("a staged managed clear uses configured home %s, never the old account's token, and keeps only a default environment's token", async baseline => {
    const oldRoot = mkdtempSync(path.join(tmpdir(), "staged-clear-old-account-")); cleanup.push(() => rmSync(oldRoot, { recursive: true, force: true }));
    const oldTokenFile = path.join(oldRoot, "old-account.token");
    writeFileSync(oldTokenFile, "synthetic-old-account-token", { mode: 0o600 });
    const f = fixture({ label: "old", tokenFile: oldTokenFile }, baseline === "/accounts/daemon" ? { CLAUDE_CONFIG_DIR: baseline } : {});
    f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT");
    f.db.prepare("UPDATE nodes SET account_home = ?, env_json = ? WHERE id = 'node'")
      .run(path.join(f.root, "old-account"), baseline === "/accounts/member" ? JSON.stringify({ CLAUDE_CONFIG_DIR: baseline }) : null);
    writeFileSync(path.join(f.root, "bin", "claude"), `#!/bin/sh
if [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "auto", "default")'; exit 0; fi
printf '%s|%s' "\${CLAUDE_CONFIG_DIR-}" "\${CLAUDE_CODE_OAUTH_TOKEN-absent}"
`);
    const managed = await f.managed.prepare({ nodeId: "node", session: "staging", pane: "%2", generation: "next-gen", accountHome: null, accountToken: null,
      runtimeSwitch: { fromRuntime: "claude-code", session: "seat@rig", pane: "%1", generation: "gen" } }, "auto");
    expect(managed.configDir).toBe(baseline ?? path.join(f.root, "home", ".claude"));
    expect(f.managed.configPaths(path.join(f.root, "work"), "node", null).statePath).toBe(baseline ? path.join(baseline, ".claude.json") : path.join(f.root, "home", ".claude.json"));
    expect(managed.seatToken).toBeUndefined();
    const command = managed.command([]);
    expect(command).not.toContain(oldTokenFile);
    // The new staging shell exports the default environment's token: kept.
    expect((await f.run(command, { CLAUDE_CONFIG_DIR: "/accounts/old", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-default-login" })).stdout)
      .toBe(`${baseline ?? ""}|synthetic-default-login`);
    // It exports none: the successor gets none, and never the old account's.
    expect((await f.run(command, { CLAUDE_CONFIG_DIR: "/accounts/old" })).stdout).toBe(`${baseline ?? ""}|absent`);
  });

  it("an account-home plan uses its explicit setup-token file and fails closed if that file disappears", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "selected-claude-plan-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "plan-token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const accountHome = path.join(root, "plan-home"); mkdirSync(accountHome);
    const f = fixture(undefined, { CLAUDE_CODE_OAUTH_TOKEN: "unselected-fixture" });
    const command = await f.command(accountHome, { label: "plan", tokenFile });
    expect(command).not.toContain(SYNTHETIC);
    expect(JSON.parse((await f.run(command)).stdout)).toEqual({ TOKEN: SYNTHETIC });
    rmSync(tokenFile);
    await expect(f.run(command)).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it("a resume whose required account token can't be read reports that no agent started, not a fallback", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "selected-claude-plan-aborted-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "plan-token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const accountHome = path.join(root, "plan-home"); mkdirSync(accountHome);
    const f = fixture(undefined, { CLAUDE_CODE_OAUTH_TOKEN: "unselected-fixture" });
    f.managed.launchResultRoot = path.join(root, "launch-results");
    const prepared = await f.managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", accountHome,
      accountToken: { label: "plan", tokenFile }, recordToken: true }, "auto");
    rmSync(tokenFile);
    // The required token stops the launch: Claude never runs.
    await expect(f.run(prepared.command([]))).rejects.toMatchObject({ code: 1, stdout: "" });
    const warnings = f.managed.tokenLaunchWarnings("node", prepared.seatToken!);
    expect(warnings).toEqual([expect.stringContaining("selected account token (plan) couldn't be read or was empty when Claude was to start, so no agent started")]);
    expect(warnings.some(isClaudeSeatTokenFallback)).toBe(false);
    expect(warnings.some(isClaudeSeatTokenUnknown)).toBe(false);
    expect(f.events).toEqual([]);
    expect(existsSync(prepared.seatToken!.record!.file)).toBe(false);
  });

  it("a later managed launch restores the stored account home and its setup-token reference", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "stored-claude-plan-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "plan-token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const selected = path.join(root, "plan-home"); mkdirSync(selected);
    const f = fixture({ label: "plan", tokenFile }, { CLAUDE_CODE_OAUTH_TOKEN: "wrong-daemon-fixture", ANTHROPIC_API_KEY: "wrong-api-fixture" });
    f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT");
    f.db.prepare("UPDATE nodes SET account_home = ? WHERE id = 'node'").run(selected);
    expect((await f.prepare()).configDir).toBe(selected);
    const command = await f.command();
    expect(command).not.toContain(SYNTHETIC);
    expect(JSON.parse((await f.run(command)).stdout)).toEqual({ TOKEN: SYNTHETIC });
  });

  it("refuses a selected plan home whose API helper would outrank its explicit token, including edits after preparation", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "conflicting-claude-plan-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "plan-token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const selected = path.join(root, "plan-home"); mkdirSync(selected);
    const f = fixture({ label: "plan", tokenFile });
    f.db.exec("ALTER TABLE nodes ADD COLUMN account_home TEXT");
    f.db.prepare("UPDATE nodes SET account_home = ? WHERE id = 'node'").run(selected);
    const prepared = await f.prepare();
    writeFileSync(path.join(selected, "settings.json"), JSON.stringify({ apiKeyHelper: "printf synthetic-api-helper" }));
    expect(() => prepared.command(["--permission-mode", "auto"])).toThrow(/credential settings could override/);
    await expect(f.command()).rejects.toThrow(/credential settings could override/);
  });

  it("an API home without a selected token keeps its intended user-scope API helper", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "selected-claude-api-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const selected = path.join(root, "api-home"); mkdirSync(selected);
    writeFileSync(path.join(selected, "settings.json"), JSON.stringify({ apiKeyHelper: "printf synthetic-api-helper" }));
    const f = fixture(undefined, { CLAUDE_CODE_OAUTH_TOKEN: "wrong-daemon-fixture" });
    const command = await f.command(selected);
    expect(JSON.parse((await f.run(command)).stdout)).toEqual({ TOKEN: "absent" });
    expect((await f.managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", accountHome: selected, accountToken: null }, "auto")).configDir).toBe(selected);
  });

  it("an API key reaches only the child, overrides inherited auth, and fails closed if its file disappears", async () => {
    const file = path.join(mkdtempSync(path.join(tmpdir(), "claude-api-key-")), "api-key");
    cleanup.push(() => rmSync(path.dirname(file), { recursive: true, force: true }));
    writeFileSync(file, SYNTHETIC, { mode: 0o600 });
    const command = claudeSeatTokenStep({ label: "api", tokenFile: file, kind: "api-key" }, shellQuote)
      + ` && "${process.execPath}" -e 'process.stdout.write(JSON.stringify({api:process.env.ANTHROPIC_API_KEY,oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN,profile:process.env.ANTHROPIC_PROFILE}))'`;
    expect(command).not.toContain(SYNTHETIC);
    const pane = { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-old-token", ANTHROPIC_PROFILE: "synthetic-profile", ANTHROPIC_AUTH_TOKEN: "synthetic-old-auth" };
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: pane });
    expect(JSON.parse(stdout)).toEqual({ api: SYNTHETIC });
    const traced = await exec("/bin/sh", ["-c", "set -x; " + command], { env: pane });
    expect(traced.stderr).not.toContain(SYNTHETIC);
    expect(pane.CLAUDE_CODE_OAUTH_TOKEN).toBe("synthetic-old-token");
    rmSync(file);
    await expect(exec("/bin/sh", ["-c", command], { env: pane })).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it.each(["", "two lines\nnot-a-key", "null\0byte", "x".repeat(8193)])("an invalid API-key file cannot start a child", async value => {
    const dir = mkdtempSync(path.join(tmpdir(), "invalid-api-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokenFile = path.join(dir, "key"); writeFileSync(tokenFile, value, { mode: 0o600 });
    const command = claudeSeatTokenStep({ label: "api", tokenFile, kind: "api-key" }, shellQuote) + "; printf started";
    await expect(exec("/bin/sh", ["-c", command], { env: {} })).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it("a credential setting added after preparation refuses API dispatch", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "changed-api-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokenFile = path.join(dir, "key"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "api", tokenFile, kind: "api-key" });
    const prepared = await f.prepare();
    mkdirSync(path.join(f.root, "work", ".claude"));
    writeFileSync(path.join(f.root, "work", ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: "synthetic-conflict" } }));
    expect(() => prepared.command([])).toThrow("credential settings could override");
  });

  it("the classic launch reads the API-key file only in its staged child", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "classic-api-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const cli = path.join(dir, "rig"); writeFileSync(cli, "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    const tokenFile = path.join(dir, "key"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
    const tmux = { getPaneCommand: async () => "sh", getSessionEnv: async (_session: string, key: string) => identity[key] } as unknown as TmuxAdapter;
    const launch = new SeatLaunchEnvironment(tmux, { OPENRIG_HOME: path.join(dir, "instance") }, dir, cli);
    const step = claudeSeatTokenStep({ label: "api", tokenFile, kind: "api-key" }, shellQuote);
    const child = `claude() { "${process.execPath}" -e 'process.stdout.write(JSON.stringify({api:process.env.ANTHROPIC_API_KEY,oauth:process.env.CLAUDE_CODE_OAUTH_TOKEN}))'; }; `;
    const command = child + await launch.command("seat@rig", "claude --resume synthetic-session", { nodeId: "node", runtime: "claude-code", claudeTokenStep: step });
    expect(command).not.toContain(SYNTHETIC);
    const env = { PATH: "/usr/bin:/bin", CLAUDE_CODE_OAUTH_TOKEN: "synthetic-old" };
    expect(JSON.parse((await exec("/bin/sh", ["-c", command], { env })).stdout)).toEqual({ api: SYNTHETIC });
    rmSync(tokenFile);
    await expect(exec("/bin/sh", ["-c", command], { env })).rejects.toMatchObject({ code: 1, stdout: "" });
  });

  it("managed launch retains the selected API key through environment reduction and persistence", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "managed-api-")); cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const tokenFile = path.join(dir, "key"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "api", tokenFile, kind: "api-key" }, { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-old" });
    expect(JSON.parse((await f.run(await f.command())).stdout)).toEqual({ API: SYNTHETIC, TOKEN: "absent" });
    rmSync(tokenFile);
    await expect(f.command()).rejects.toThrow("Selected API-key file unavailable");
  });

  it("reaches only that seat's Claude process; the value never enters the launch command", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-file-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "claude-work.token");
    writeFileSync(tokenFile, `${SYNTHETIC}\n`, { mode: 0o600 });
    const f = fixture({ label: "work", tokenFile });
    const command = await f.command();
    expect(command).not.toContain(SYNTHETIC);
    expect(command).toContain(tokenFile);
    expect(JSON.parse((await f.run(command)).stdout)).toEqual({ TOKEN: SYNTHETIC });
    expect(f.events).toEqual([]);
  });

  it("starts Claude on its stored login when the token file can't be read, and the pane says so", async () => {
    const tokenFile = path.join(tmpdir(), "no-such-dir-claude-seat-token", "claude-work.token");
    const f = fixture({ label: "work", tokenFile });
    const { stdout, stderr } = await f.run(await f.command());
    expect(JSON.parse(stdout)).toEqual({ TOKEN: "absent" });
    expect(stderr).toContain("subscription token (work) wasn't applied");
    // The launch result says so too, checked without reading the file.
    expect((await f.prepare()).warnings).toEqual([expect.stringContaining("subscription token (work) wasn't applied")]);
    // And each launch records it: the seat ran without its own token, and why.
    expect(f.events).toEqual(Array(2).fill({ type: "seat.claude_token_not_applied", rigId: "rig", nodeId: "node", label: "work", tokenFile,
      reason: `the token file ${tokenFile} doesn't exist` }));
  });

  // A resume reads what its token step did as Claude started, so a file the earlier check passed but the step couldn't use is
  // reported as not applied, which is what the switch's tokenApplied reads (isClaudeSeatTokenFallback).
  const resumeWith = async (contents: string | null) => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-record-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "claude-work.token");
    writeFileSync(tokenFile, contents ?? SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "work", tokenFile });
    f.managed.launchResultRoot = path.join(root, "launch-results");
    const prepared = await f.managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", recordToken: true }, "auto");
    expect(prepared.warnings).toEqual([]);
    // null: the file is gone by the time Claude starts.
    if (contents === null) rmSync(tokenFile);
    const { stdout } = await f.run(prepared.command(["--permission-mode", "auto"]));
    return { f, stdout, warnings: f.managed.tokenLaunchWarnings("node", prepared.seatToken!), record: prepared.seatToken!.record!, tokenFile };
  };

  it("a resume reports actual fallback for empty, newline-only and missing-at-start files", async () => {
    for (const contents of ["", "\n\n", null]) {
      const { f, stdout, warnings, tokenFile } = await resumeWith(contents);
      expect(JSON.parse(stdout)).toEqual({ TOKEN: "absent" });
      expect(warnings).toEqual([expect.stringContaining(`subscription token (work) wasn't applied: ${tokenFile} couldn't be read or was empty when Claude started`)]);
      expect(warnings.every(isClaudeSeatTokenFallback)).toBe(true);
      expect(warnings[0]).toContain("whatever credential it would otherwise receive");
      expect(f.events).toEqual([expect.objectContaining({ type: "seat.claude_token_not_applied", label: "work" })]);
    }
  });


  it.each([
    ["managed", "empty"], ["managed", "missing"], ["classic", "empty"], ["classic", "missing"],
  ])("%s resume reports the actual step when an initially %s file is repaired before launch", async (shape, initial) => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-token-repaired-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "token");
    if (initial === "empty") writeFileSync(tokenFile, "", { mode: 0o600 });
    const f = fixture({ label: "work", tokenFile });
    f.managed.launchResultRoot = path.join(root, "launch-results");
    const prepared = shape === "managed"
      ? await f.managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", recordToken: true }, "auto")
      : undefined;
    const token = prepared?.seatToken ?? f.managed.seatTokenLaunch("node", { recordFor: "seat@rig" })!;
    writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const command = prepared ? prepared.command([]) : `${token.step} && ${shellQuote(path.join(f.root, "bin", "claude"))}`;
    expect(JSON.parse((await f.run(command)).stdout)).toEqual({ TOKEN: SYNTHETIC });
    const warnings = [...(prepared?.warnings ?? token.warnings), ...f.managed.tokenLaunchWarnings("node", token)];
    expect(warnings).toEqual([]);
    expect(f.events).toEqual([]);
    expect(token.record).toBeDefined();
    expect(existsSync(token.record!.file)).toBe(false);
  });

  it("a failed record write leaves the real launch running and its token result unknown", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-token-unwritten-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "work", tokenFile });
    f.managed.launchResultRoot = path.join(root, "launch-results");
    const prepared = await f.managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", recordToken: true }, "auto");
    rmSync(prepared.seatToken!.record!.dir, { recursive: true });
    expect(JSON.parse((await f.run(prepared.command([]))).stdout)).toEqual({ TOKEN: SYNTHETIC });
    const warnings = f.managed.tokenLaunchWarnings("node", prepared.seatToken!);
    expect(warnings).toHaveLength(1);
    expect(warnings.every(isClaudeSeatTokenUnknown)).toBe(true);
  });

  it("overlapping attempts keep their own results, and a repeated or stale read stays unknown", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-token-attempts-"));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "work", tokenFile });
    f.managed.launchResultRoot = path.join(root, "launch-results");
    const first = f.managed.seatTokenLaunch("node", { recordFor: "seat@rig" })!;
    const second = f.managed.seatTokenLaunch("node", { recordFor: "seat@rig" })!;
    const run = (step: string) => f.run(`${step} && ${shellQuote(path.join(f.root, "bin", "claude"))}`);
    expect(first.record!.attempt).not.toBe(second.record!.attempt);
    expect(JSON.parse((await run(first.step)).stdout)).toEqual({ TOKEN: SYNTHETIC });
    writeFileSync(tokenFile, "\n\n");
    expect(JSON.parse((await run(second.step)).stdout)).toEqual({ TOKEN: "absent" });
    const fallback = f.managed.tokenLaunchWarnings("node", second);
    expect(fallback).toHaveLength(1);
    expect(fallback.every(isClaudeSeatTokenFallback)).toBe(true);
    expect(f.managed.tokenLaunchWarnings("node", first)).toEqual([]);
    const repeated = f.managed.tokenLaunchWarnings("node", first);
    expect(repeated).toHaveLength(1);
    expect(repeated.every(isClaudeSeatTokenUnknown)).toBe(true);
    const third = f.managed.seatTokenLaunch("node", { recordFor: "seat@rig" })!;
    writeFileSync(third.record!.file, JSON.stringify({ format: 1, attempt: first.record!.attempt, claudeToken: "applied" }));
    const stale = f.managed.tokenLaunchWarnings("node", third);
    expect(stale).toHaveLength(1);
    expect(stale.every(isClaudeSeatTokenUnknown)).toBe(true);
  });

  it("a resume whose token step applied the file reports nothing, and its record is removed once read", async () => {
    const { stdout, warnings, record, f } = await resumeWith(`${SYNTHETIC}\n`);
    expect(JSON.parse(stdout)).toEqual({ TOKEN: SYNTHETIC });
    expect(warnings).toEqual([]);
    expect(f.events).toEqual([]);
    expect(existsSync(record.file)).toBe(false);
  });

  it("a resume with no record of its token step reads unknown, never applied", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-record-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "claude-work.token");
    writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const f = fixture({ label: "work", tokenFile });
    f.managed.launchResultRoot = path.join(root, "launch-results");
    const prepared = await f.managed.prepare({ nodeId: "node", session: "seat@rig", pane: "%1", recordToken: true }, "auto");
    // The command never ran, so its step wrote nothing.
    const warnings = f.managed.tokenLaunchWarnings("node", prepared.seatToken!);
    expect(warnings).toEqual([expect.stringContaining("subscription token (work): OpenRig couldn't tell whether it was applied when Claude started")]);
    expect(warnings.every(isClaudeSeatTokenUnknown)).toBe(true);
    expect(warnings.some(isClaudeSeatTokenFallback)).toBe(false);
  });

  it("the resume adapter asks for the record and reports what it read once Claude has resumed", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-resume-record-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cli = path.join(root, "rig");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
    const tmux = { getPaneCommand: vi.fn().mockResolvedValueOnce("claude.exe").mockResolvedValue("claude"), capturePaneContent: async () => "", getPanePid: async () => null,
      getSessionEnv: async (_session: string, key: string) => identity[key], sendShellCommand: vi.fn(async () => ({ ok: true as const })),
      sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
    const launch = new SeatLaunchEnvironment(tmux, { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
    const ref = { label: "work", tokenFile: "/fixture/work.token" };
    const token = { step: fixtureStep, ref, warnings: [], record: { attempt: "a", dir: root, file: path.join(root, "a.json") } };
    const fellBack = `This seat's Claude subscription token (work) wasn't applied: ${ref.tokenFile} couldn't be read or was empty when Claude started.`;
    const seatTokenLaunch = vi.fn(() => token);
    const tokenLaunchWarnings = vi.fn(() => [fellBack]);
    const resume = new ClaudeResumeAdapter(tmux, { seatLaunchEnvironment: launch, pollMs: 1, maxWaitMs: 2, sleep: async () => {},
      claudeManagedLaunch: { seatTokenLaunch, tokenLaunchWarnings } as never });
    const result = await resume.resume("seat@rig", "claude_id", "conversation", root, undefined, undefined, undefined, "node");
    expect(result).toMatchObject({ ok: true, warnings: expect.arrayContaining([fellBack]) });
    expect(seatTokenLaunch).toHaveBeenCalledWith("node", { recordFor: "seat@rig" });
    expect(tokenLaunchWarnings).toHaveBeenCalledWith("node", token);
  });

  it("a resume retained for attention after its command was sent reports what its token step recorded too", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-resume-retained-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cli = path.join(root, "rig");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
    // The launch is sent, then its observation fails: the launch is retained as attention_required.
    const tmux = { getPaneCommand: vi.fn().mockResolvedValueOnce("claude.exe").mockResolvedValue("claude"),
      capturePaneContent: async () => { throw new Error("fixture: the pane can't be read"); }, getPanePid: async () => null,
      getSessionEnv: async (_session: string, key: string) => identity[key], sendShellCommand: vi.fn(async () => ({ ok: true as const })),
      sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
    const launch = new SeatLaunchEnvironment(tmux, { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
    const ref = { label: "work", tokenFile: "/fixture/work.token" };
    const token = { step: fixtureStep, ref, warnings: [], record: { attempt: "a", dir: root, file: path.join(root, "a.json") } };
    const fellBack = `This seat's Claude subscription token (work) wasn't applied: ${ref.tokenFile} couldn't be read or was empty when Claude started.`;
    const tokenLaunchWarnings = vi.fn(() => [fellBack]);
    const resume = new ClaudeResumeAdapter(tmux, { seatLaunchEnvironment: launch, pollMs: 1, maxWaitMs: 2, sleep: async () => {},
      claudeManagedLaunch: { seatTokenLaunch: () => token, tokenLaunchWarnings } as never });
    const result = await resume.resume("seat@rig", "claude_id", "conversation", root, undefined, undefined, undefined, "node");
    expect(result).toMatchObject({ ok: false, code: "attention_required", warnings: [fellBack] });
    expect(tokenLaunchWarnings).toHaveBeenCalledWith("node", token);
  });

  const classicLaunch = (shell: string | null, identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" }, missingCli = false) => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-classic-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cli = path.join(root, "rig");
    // A missing paired CLI fails the PATH correction after the identity checks.
    if (!missingCli) writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const tmux = { getPaneCommand: async () => shell, getSessionEnv: async (_session: string, key: string) => identity[key] } as unknown as TmuxAdapter;
    return new SeatLaunchEnvironment(tmux, { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
  };
  const fixtureStep = "{ __openrig_token_step_fixture; }";

  // Claude's own name (as tmux reports it on macOS and Linux), an unreadable pane and another shell: the sender runs the
  // staged launch with /bin/sh there.
  it.each([["bash", true], ["zsh", true], ["fish", false], ["tcsh", true], ["claude.exe", true], ["claude", true], [null, true]] as const)(
    "a launch without an explicit permission mode runs the token step before Claude in a %s pane: %s",
    async (shell, included) => {
      const command = await classicLaunch(shell).command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node", claudeTokenStep: fixtureStep });
      expect(command.includes(fixtureStep)).toBe(included);
      if (included) expect(command.indexOf(fixtureStep)).toBeLessThan(command.indexOf("claude --resume abc"));
    });

  it("a pane whose foreground isn't a shell keeps the launch it had, with the token step first", async () => {
    const tidy = (command: string) => command.replace(/\/seat-bin\/[0-9a-f]+/, "/seat-bin/<cli>").replace(/'[^']*claude-seat-token-classic-[^']*'/g, "'<root>'");
    for (const shell of ["claude.exe", null]) {
      const withStep = await classicLaunch(shell).command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node", claudeTokenStep: fixtureStep });
      const without = await classicLaunch(shell).command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node" });
      expect(tidy(withStep)).toBe(tidy(`${fixtureStep}\n${without}`));
      expect(without).not.toContain("_openrig_claude_executable");
    }
  });

  it("a session that doesn't prove it's this seat's gets the previous command without the token step", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // No OpenRig identity in the session, and another node's identity: neither is proven to be this seat's.
      const unproven: Array<Record<string, string>> = [{}, { OPENRIG_NODE_ID: "other-node", OPENRIG_SESSION_NAME: "seat@rig" }];
      for (const identity of unproven) {
        for (const shell of ["zsh", "claude.exe"]) {
          const command = await classicLaunch(shell, identity).command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node", claudeTokenStep: fixtureStep });
          expect(command).toBe("claude --resume abc");
        }
      }
      expect(warn.mock.calls.flat().join("\n")).not.toContain(fixtureStep);
    } finally { warn.mockRestore(); }
  });

  it("when a correction fails after the session proved it's this seat's, the previous command still runs the token step first, except in a fish pane", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const shell of ["zsh", "claude.exe"]) {
        const command = await classicLaunch(shell, undefined, true).command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node", claudeTokenStep: fixtureStep });
        expect(command).toBe(`${fixtureStep}\nclaude --resume abc`);
      }
      expect(await classicLaunch("fish", undefined, true).command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node", claudeTokenStep: fixtureStep }))
        .toBe("claude --resume abc");
      expect(warn).toHaveBeenCalledWith("[seat launch] Environment correction unavailable; using the previous launch command.");
      expect(warn.mock.calls.flat().join("\n")).not.toContain(fixtureStep);
    } finally { warn.mockRestore(); }
  });

  it("a switch's resume in a pane that still reads as Claude stages the seat's token step, with no not-applied warning", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-resume-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cli = path.join(root, "rig");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
    const sendShellCommand = vi.fn(async (_target: string, _command: string, _beforeInput?: () => void, _options?: object) => ({ ok: true as const }));
    // The launch reads Claude's own name in the pane; the resume probe afterwards sees the resumed Claude.
    const tmux = { getPaneCommand: vi.fn().mockResolvedValueOnce("claude.exe").mockResolvedValue("claude"), capturePaneContent: async () => "", getPanePid: async () => null,
      getSessionEnv: async (_session: string, key: string) => identity[key], sendShellCommand,
      sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
    const launch = new SeatLaunchEnvironment(tmux, { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
    const resume = new ClaudeResumeAdapter(tmux, { seatLaunchEnvironment: launch, pollMs: 1, maxWaitMs: 2, sleep: async () => {},
      claudeManagedLaunch: { seatTokenLaunch: () => ({ step: fixtureStep, ref: { label: "work", tokenFile: "/fixture/work.token" }, warnings: [] }) } as never });
    const result = await resume.resume("seat@rig", "claude_id", "conversation", root, undefined, undefined, undefined, "node");
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toContain("wasn't applied");
    expect(sendShellCommand.mock.calls[0]![1]).toContain(fixtureStep);
    expect(sendShellCommand.mock.calls[0]![3]).toEqual({ sourceInPane: true, posix: true });
  });

  it("a launch that leaves the token step out says which check left it out, with no value read from the pane or the session", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const omittedBy = async (launch: SeatLaunchEnvironment) => {
        const reasons: string[] = [];
        const command = await launch.command("seat@rig", "claude --resume abc", { runtime: "claude-code", nodeId: "node", claudeTokenStep: fixtureStep,
          onClaudeTokenOmitted: (reason) => reasons.push(reason) });
        return { included: command.includes(fixtureStep), reasons };
      };
      const leak = "pane-or-session-value-not-for-the-warning";
      const proven: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
      const failingRead = (getPaneCommand: () => Promise<string | null>, getSessionEnv: (session: string, key: string) => Promise<string | undefined>) => {
        const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-omitted-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
        const cli = path.join(root, "rig");
        writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
        return new SeatLaunchEnvironment({ getPaneCommand, getSessionEnv } as unknown as TmuxAdapter,
          { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
      };
      const unproven = (why: string) => `${why}, so the pane wasn't proven to be this seat's`;
      const noIdentity = unproven("the tmux session has no OpenRig identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset)");
      const cases: Array<[SeatLaunchEnvironment, string]> = [
        [classicLaunch("fish"), "the seat's pane shell is fish, which can't run the token step"],
        [classicLaunch("fish", undefined, true), "the seat's pane shell is fish, which can't run the token step"],
        [classicLaunch("nu"), "the seat's pane shell is Nushell, which can't run the token step"],
        [classicLaunch("zsh", {}), noIdentity],
        [classicLaunch("zsh", { OPENRIG_SESSION_NAME: "seat@rig" }), noIdentity],
        [classicLaunch("zsh", { OPENRIG_NODE_ID: leak, OPENRIG_SESSION_NAME: "seat@rig" }), unproven("the tmux session's OPENRIG_NODE_ID names another seat")],
        [failingRead(async () => { throw new Error(leak); }, async (_session, key) => proven[key]), unproven("the seat's pane shell couldn't be read")],
        [failingRead(async () => "zsh", async () => { throw new Error(leak); }), unproven("the tmux session's OpenRig identity couldn't be read")],
      ];
      for (const [launch, reason] of cases) expect(await omittedBy(launch)).toEqual({ included: false, reasons: [reason] });
      // A launch that keeps the step names no reason, including one whose correction failed after the session proved it's this seat's.
      for (const launch of [classicLaunch("zsh"), classicLaunch("claude.exe"), classicLaunch(null), classicLaunch("zsh", undefined, true)]) {
        expect(await omittedBy(launch)).toEqual({ included: true, reasons: [] });
      }
      expect(warn.mock.calls.flat().join("\n")).not.toContain(leak);
    } finally { warn.mockRestore(); }
  });

  it("the session check a switch reads before it relaunches a seat gives the launch's own reason, and says when it couldn't check", async () => {
    const sessionWith = (identity: Record<string, string>) => ({ getSessionEnv: async (_session: string, key: string) => identity[key] });
    const leak = "session-value-not-for-the-report";
    // #5311: the relaunch writes the identity a session lacks before its launch reads it, so that's no problem to forecast.
    for (const identity of [{}, { OPENRIG_SESSION_NAME: "seat@rig" }, { OPENRIG_NODE_ID: "node" }]) {
      expect(await claudeTokenStepSessionProblem(sessionWith(identity), "seat@rig", "node")).toBeNull();
    }
    // One it won't write, because the name it would complete holds another value, is still forecast.
    expect(await claudeTokenStepSessionProblem(sessionWith({ OPENRIG_SESSION_NAME: leak }), "seat@rig", "node")).toEqual({
      problem: "the tmux session has no OpenRig identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset), so the pane wasn't proven to be this seat's" });
    expect(await claudeTokenStepSessionProblem(sessionWith({ OPENRIG_NODE_ID: leak, OPENRIG_SESSION_NAME: "seat@rig" }), "seat@rig", "node"))
      .toEqual({ problem: "the tmux session's OPENRIG_NODE_ID names another seat, so the pane wasn't proven to be this seat's" });
    expect(await claudeTokenStepSessionProblem(sessionWith({ OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" }), "seat@rig", "node")).toBeNull();
    // A read that fails now, or no tmux adapter to read with, is unchecked: the relaunch's own launch decides. Nothing read is named.
    const failed = await claudeTokenStepSessionProblem({ getSessionEnv: async () => { throw new Error(leak); } }, "seat@rig", "node");
    expect(failed).toEqual({ unchecked: true });
    expect(JSON.stringify(failed)).not.toContain(leak);
    expect(await claudeTokenStepSessionProblem(undefined, "seat@rig", "node")).toEqual({ unchecked: true });
  });

  // #5311: "Fix the file" sent the person to a token file that was fine when the seat's session was the problem.
  it("a not-applied notice gives the remedy its reason needs: the token file's, or the seat's session's", () => {
    const ref = { label: "work", tokenFile: "/fixture/work.token" };
    const fileRemedy = "Fix the file, or choose another with rig provider switch --seat.";
    // The notice ends with the file's remedy, compared as text: no pattern, so nothing in it needs escaping.
    const fileNotice = claudeSeatTokenFallbackNotice(ref, "/fixture/work.token couldn't be read or was empty when Claude started");
    expect(fileNotice.slice(-fileRemedy.length)).toBe(fileRemedy);
    for (const why of ["the tmux session has no OpenRig identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset)",
      "the tmux session's OPENRIG_NODE_ID names another seat", "the seat's pane shell couldn't be read"]) {
      const notice = claudeSeatTokenFallbackNotice(ref, `${why}, so the pane wasn't proven to be this seat's`);
      expect(notice).not.toContain("Fix the file");
      expect(notice).toContain("The token file isn't the problem. Switch the seat again with rig provider switch --seat");
      expect(isClaudeSeatTokenFallback(notice)).toBe(true);
    }
  });

  it("a resume in a pane whose session doesn't name this seat says so in its not-applied warning", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-unproven-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
      const cli = path.join(root, "rig");
      writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
      const sendShellCommand = vi.fn(async (_target: string, _command: string, _beforeInput?: () => void, _options?: object) => ({ ok: true as const }));
      // The kept pane's new shell, then the resumed Claude; the tmux session carries no OpenRig identity.
      const tmux = { getPaneCommand: vi.fn().mockResolvedValueOnce("zsh").mockResolvedValue("claude"), capturePaneContent: async () => "", getPanePid: async () => null,
        getSessionEnv: async () => undefined, sendShellCommand,
        sendText: vi.fn(async () => ({ ok: true as const })), sendKeys: vi.fn(async () => ({ ok: true as const })) } as unknown as TmuxAdapter;
      const launch = new SeatLaunchEnvironment(tmux, { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
      const ref = { label: "work", tokenFile: "/fixture/work.token" };
      const tokenNotApplied = vi.fn((_nodeId: string, notAppliedRef: typeof ref, reason: string) => claudeSeatTokenFallbackNotice(notAppliedRef, reason));
      const resume = new ClaudeResumeAdapter(tmux, { seatLaunchEnvironment: launch, pollMs: 1, maxWaitMs: 2, sleep: async () => {},
        claudeManagedLaunch: { seatTokenLaunch: () => ({ step: fixtureStep, ref, warnings: [] }), tokenNotApplied } as never });
      const result = await resume.resume("seat@rig", "claude_id", "conversation", root, undefined, undefined, undefined, "node");
      const reason = "the tmux session has no OpenRig identity (OPENRIG_NODE_ID or OPENRIG_SESSION_NAME is unset), so the pane wasn't proven to be this seat's";
      expect(result).toMatchObject({ ok: true });
      // The recorded not-applied event and the warning both carry the check that failed, not "the pane shell".
      expect(tokenNotApplied).toHaveBeenCalledWith("node", ref, reason);
      expect((result as { warnings?: string[] }).warnings).toContain(
        `This seat's Claude subscription token (work) wasn't applied: ${reason}. Claude started without it, on whatever credential it would `
        + "otherwise receive (its config dir's stored login, a token the daemon gives every seat, or one in the seat's env:), which may be "
        + "another account. The token file isn't the problem. Switch the seat again with rig provider switch --seat: its relaunch "
        + "writes the seat's OpenRig identity into a tmux session that has none. A session that names another seat is left as it "
        + "is, so check which seat it belongs to first.");
      expect(sendShellCommand.mock.calls[0]![1]).not.toContain(fixtureStep);
    } finally { warn.mockRestore(); }
  });

  // Through the real sender, which reads the pane again on its own (a first read that names nothing: a pane being respawned).
  const throughSender = async (reads: Array<string | null>, withToken: boolean) => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-sender-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const cli = path.join(root, "rig");
    writeFileSync(cli, "#!/bin/sh\n", { mode: 0o700 });
    const identity: Record<string, string> = { OPENRIG_NODE_ID: "node", OPENRIG_SESSION_NAME: "seat@rig" };
    const scriptPath = "/tmp/launch.sh";
    const files = new Map<string, string>();
    let names = 0;
    const fileOps: TmuxFileOps = {
      tmpName: () => names++ === 0 ? scriptPath : "/tmp/paste.txt",
      bufferName: () => "buffer",
      writeFile: vi.fn(async (file, text) => { files.set(file, text); }),
      unlink: vi.fn(async file => { files.delete(file); }),
    };
    const tmux = new TmuxAdapter(vi.fn(async () => ""), fileOps);
    const probe = vi.spyOn(tmux, "getPaneCommand");
    for (const read of reads) probe.mockResolvedValueOnce(read);
    probe.mockResolvedValue("claude");
    vi.spyOn(tmux, "getSessionEnv").mockImplementation(async (_session, key) => identity[key]);
    vi.spyOn(tmux, "capturePaneContent").mockResolvedValue("");
    vi.spyOn(tmux, "getPanePid").mockResolvedValue(null);
    const launch = new SeatLaunchEnvironment(tmux, { PATH: "/usr/bin:/bin", HOME: root, OPENRIG_HOME: path.join(root, "instance") }, root, cli);
    const resume = new ClaudeResumeAdapter(tmux, { seatLaunchEnvironment: launch, pollMs: 1, maxWaitMs: 2, sleep: async () => {},
      ...(withToken ? { claudeManagedLaunch: { seatTokenLaunch: () => ({ step: fixtureStep, ref: { label: "work", tokenFile: "/fixture/work.token" }, warnings: [] }) } as never } : {}) });
    const result = await resume.resume("seat@rig", "claude_id", "conversation", root, undefined, undefined, undefined, "node");
    return { result, invocation: vi.mocked(fileOps.writeFile).mock.calls[1]![1], script: files.get(scriptPath)! };
  };
  const fishSource = "if eval 'OPENRIG_FISH_ASSIGNMENT_PROBE=1 /bin/sh -c :'; source '/tmp/launch.sh'; else; /bin/sh '/tmp/launch.sh'; end";

  it("with no token, a pane read as nothing and then as fish gets the launch fish sources, as before", async () => {
    const { result, invocation, script } = await throughSender([null, "fish"], false);
    expect(result).toMatchObject({ ok: true });
    expect(invocation).toBe(fishSource);
    expect(script).not.toContain("_openrig_claude_executable");
    expect(script.split("\n").some(line => line.startsWith("if "))).toBe(false);
  });

  it.each([[[null, "fish"]], [[null, null]]] as const)("with a token, the sender runs the launch with /bin/sh when the pane reads %j", async reads => {
    const { result, invocation, script } = await throughSender([...reads], true);
    expect(result).toMatchObject({ ok: true });
    expect(invocation).toBe("/bin/sh '/tmp/launch.sh'");
    expect(script).toContain(fixtureStep);
  });

  it("a pane read as fish both times gets the fish source form without the token step", async () => {
    const { result, invocation, script } = await throughSender(["fish", "fish"], true);
    expect(result).toMatchObject({ ok: true });
    expect(invocation).toBe(fishSource);
    expect(script).not.toContain(fixtureStep);
  });

  it("wins over a CLAUDE_CODE_OAUTH_TOKEN the pane shell already exports, and over one the daemon forwards", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-file-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "claude-work.token");
    writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const pane = fixture({ label: "work", tokenFile });
    expect(JSON.parse((await pane.run(await pane.command(), { CLAUDE_CODE_OAUTH_TOKEN: "older-fixture-value" })).stdout)).toEqual({ TOKEN: SYNTHETIC });
    const forwarded = fixture({ label: "work", tokenFile }, { CLAUDE_CODE_OAUTH_TOKEN: "older-fixture-value" });
    expect(JSON.parse((await forwarded.run(await forwarded.command(), { CLAUDE_CODE_OAUTH_TOKEN: "older-fixture-value" })).stdout)).toEqual({ TOKEN: SYNTHETIC });
  });

  it("when the file can't be read, a token only the pane shell exports is still removed, and one the daemon forwards is kept", async () => {
    const tokenFile = path.join(tmpdir(), "no-such-dir-claude-seat-token", "claude-work.token");
    const pane = fixture({ label: "work", tokenFile });
    expect(JSON.parse((await pane.run(await pane.command(), { CLAUDE_CODE_OAUTH_TOKEN: "older-fixture-value" })).stdout)).toEqual({ TOKEN: "absent" });
    const forwarded = fixture({ label: "work", tokenFile }, { CLAUDE_CODE_OAUTH_TOKEN: "older-fixture-value" });
    expect(JSON.parse((await forwarded.run(await forwarded.command(), { CLAUDE_CODE_OAUTH_TOKEN: "older-fixture-value" })).stdout)).toEqual({ TOKEN: "older-fixture-value" });
  });

  it("with its token, Claude's process doesn't get the names Claude Code ranks above it, even ones the pane shell exports", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-file-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const tokenFile = path.join(root, "claude-work.token");
    writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const report = `printf '%s|%s|%s|%s' "\${CLAUDE_CODE_OAUTH_TOKEN-absent}" "\${ANTHROPIC_API_KEY-absent}" "\${ANTHROPIC_AUTH_TOKEN-absent}" "\${CLAUDE_CODE_USE_BEDROCK-absent}"`;
    const pane = { PATH: "/usr/bin:/bin", ANTHROPIC_API_KEY: "fixture-key", ANTHROPIC_AUTH_TOKEN: "fixture-auth", CLAUDE_CODE_USE_BEDROCK: "1" };
    const withToken = await exec("/bin/sh", ["-c", `${claudeSeatTokenStep({ label: "work", tokenFile }, shellQuote)} && ${report}`], { env: pane, timeout: 5000 });
    expect(withToken.stdout).toBe(`${SYNTHETIC}|absent|absent|absent`);
    // Without it, nothing is unset: the launch is as it would have been.
    const missing = path.join(root, "missing.token");
    const without = await exec("/bin/sh", ["-c", `${claudeSeatTokenStep({ label: "work", tokenFile: missing }, shellQuote)} && ${report}`], { env: pane, timeout: 5000 });
    expect(without.stdout).toBe("absent|fixture-key|fixture-auth|1");
  });

  // NixOS, for one, has no /bin/cat. The step reads the file as the API-key step does: the daemon's own Node under
  // `env -i`, so neither the pane's PATH, its shell functions nor its NODE_OPTIONS take part, in any POSIX pane shell.
  it.each(["/bin/sh", "/bin/bash", "/bin/zsh"].filter(existsSync))("reads the file without /bin/cat, the pane's PATH or its shell functions (%s)", async shell => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-read-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const bin = path.join(root, "bin"), calls = path.join(root, "calls"); mkdirSync(bin);
    for (const name of ["cat", "head", "node", "read"]) writeFileSync(path.join(bin, name), `#!/bin/sh\nprintf '%s ' ${name} >> ${shellQuote(calls)}\n`, { mode: 0o700 });
    const report = `printf '%s' "\${CLAUDE_CODE_OAUTH_TOKEN-absent}"`;
    const functions = "cat() { printf shell-function; }; read() { __openrig_token=shell-function; }; node() { printf shell-function; };";
    const run = (tokenFile: string) => exec(shell, ["-c", `${functions} ${claudeSeatTokenStep({ label: "work", tokenFile }, shellQuote)} && ${report}`],
      { env: { PATH: bin, HOME: root, ZDOTDIR: root, NODE_OPTIONS: "--require /no-such-dir-openrig/preload.js" }, timeout: 5000 });

    expect(claudeSeatTokenStep({ label: "work", tokenFile: "/x" }, shellQuote)).not.toMatch(/\bcat\b/);
    for (const contents of [SYNTHETIC, `${SYNTHETIC}\n`]) {
      const tokenFile = path.join(root, "claude-work.token"); writeFileSync(tokenFile, contents, { mode: 0o600 });
      expect((await run(tokenFile)).stdout).toBe(SYNTHETIC);
    }
    expect(existsSync(calls)).toBe(false);
    // A missing file falls back as before: only the notice on stderr, no shell or Node error.
    const none = await run(path.join(root, "missing.token"));
    expect(none.stdout).toBe("absent");
    expect(none.stderr.trim().split("\n")).toEqual([expect.stringContaining("wasn't applied")]);
  });

  // Each token here is named by where it comes from. A seat on its default login has no token of its own, and the daemon
  // forwards none here, so the only token is one its pane shell exports (its startup files, for example after
  // `claude setup-token`). That is its login, as on a launch without an explicit permission mode.
  it("a seat without one applies no token of its own: Claude gets the token its pane shell exports, or none", async () => {
    const f = fixture();
    expect((await f.prepare()).seatToken).toBeUndefined();
    const command = await f.command();
    expect(JSON.parse((await f.run(command, { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-pane-login" })).stdout)).toEqual({ TOKEN: "synthetic-pane-login" });
    expect(JSON.parse((await f.run(command)).stdout)).toEqual({ TOKEN: "absent" });
    expect(f.events).toEqual([]);
  });

  // What decides the login is unchanged: an account home, the seat's own token or its API key. None of them keeps a token
  // the pane shell exports.
  it("a seat with an account home, its own token or its API key launches as before: the pane shell's token never reaches Claude", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "claude-seat-token-decides-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const pane = { CLAUDE_CODE_OAUTH_TOKEN: "synthetic-pane-login" };
    const accountHome = path.join(root, "account-home"); mkdirSync(accountHome);
    const homed = fixture();
    expect(JSON.parse((await homed.run(await homed.command(accountHome), pane)).stdout)).toEqual({ TOKEN: "absent" });
    const tokenFile = path.join(root, "claude-work.token"); writeFileSync(tokenFile, SYNTHETIC, { mode: 0o600 });
    const own = fixture({ label: "work", tokenFile });
    expect(JSON.parse((await own.run(await own.command(), pane)).stdout)).toEqual({ TOKEN: SYNTHETIC });
    const keyFile = path.join(root, "api-key"); writeFileSync(keyFile, SYNTHETIC, { mode: 0o600 });
    const keyed = fixture({ label: "api", tokenFile: keyFile, kind: "api-key" });
    expect(JSON.parse((await keyed.run(await keyed.command(), pane)).stdout)).toEqual({ API: SYNTHETIC, TOKEN: "absent" });
  });

  it("is kept on the seat as a reference only, and can be cleared", () => {
    const db = createFullTestDb(); cleanup.push(() => db.close());
    const repo = new RigRepository(db);
    const rig = repo.createRig("token-rig");
    const node = repo.addNode(rig.id, "owner", { runtime: "claude-code" });
    const read = () => repo.getRig(rig.id)?.nodes.find((n) => n.id === node.id)?.claudeTokenRef ?? null;
    expect(repo.setNodeClaudeTokenRef(node.id, { label: "work", tokenFile: "/secrets/claude-work.token" })).toBe(true);
    expect(read()).toEqual({ label: "work", tokenFile: "/secrets/claude-work.token" });
    expect(repo.setNodeClaudeTokenRef(node.id, { label: "api", tokenFile: "/secrets/api-key", kind: "api-key" })).toBe(true);
    expect(read()).toEqual({ label: "api", tokenFile: "/secrets/api-key", kind: "api-key" });
    expect(repo.setNodeClaudeTokenRef(node.id, null)).toBe(true);
    expect(read()).toBeNull();
  });
});
