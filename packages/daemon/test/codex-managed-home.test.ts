// OpenRig's own Codex home for the Codex seats it starts: whether the person's sign-in can be shared with it, what its
// first config carries, how it's prepared, and which new members get it. Every home here is a temporary folder; auth.json
// is a placeholder no code may read, and the person's own Codex home must keep its bytes.
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import {
  carriedProviderSecrets, codexSeatHomeChooser, codexSharedHomeNotices, codexSignInSharing, isManagedCodexHome, isOpenRigAuthLink,
  managedCodexConfig, managedCodexHomePath, nodeCodexHomeReads, prepareManagedCodexHome, type CodexHomeReads,
} from "../src/domain/codex-managed-home.js";
import { codexBootHomes } from "../src/domain/codex-boot-homes.js";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** A made-up person: a home with ~/.codex, an OpenRig home and an empty system config folder. */
function person(config?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-managed-home-")); roots.push(root);
  const userHome = path.join(root, "home"), personal = path.join(userHome, ".codex"), openrigHome = path.join(root, "openrig"), system = path.join(root, "etc-codex");
  for (const dir of [personal, openrigHome, system]) fs.mkdirSync(dir, { recursive: true });
  if (config !== undefined) fs.writeFileSync(path.join(personal, "config.toml"), config);
  return { root, userHome, personal, openrigHome, system };
}

/** Reads that fail the test if anything opens a file named auth.json. */
const guardedReads: CodexHomeReads = {
  read: (p) => { if (path.basename(p) === "auth.json") throw new Error(`auth.json was opened: ${p}`); return nodeCodexHomeReads.read(p); },
  kind: (p) => nodeCodexHomeReads.kind(p),
};

/** Every file under a folder with its bytes' hash, links by their target: the person's home must keep exactly this. */
function snapshot(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isSymbolicLink()) out.push(`${full} -> ${fs.readlinkSync(full)}`);
      else if (entry.isDirectory()) walk(full);
      else if (entry.name === "auth.json") out.push(`${full} ${fs.statSync(full).size}`);
      else out.push(`${full} ${createHash("sha256").update(fs.readFileSync(full)).digest("hex")}`);
    }
  };
  walk(dir);
  return out.sort();
}

const PERSONAL_CONFIG = `model = "gpt-5.5"
model_reasoning_effort = "high"
model_provider = "fixture-gateway"
approval_policy = "never"
sandbox_mode = "workspace-write"
forced_login_method = "chatgpt"

[sandbox_workspace_write]
writable_roots = ["/home/someone/shared"]
network_access = true
exclude_tmpdir_env_var = false
exclude_slash_tmp = false

[model_providers.fixture-gateway]
name = "Fixture gateway"
base_url = "https://gateway.invalid/v1"
env_key = "FIXTURE_GATEWAY_KEY"
requires_openai_auth = false

[model_providers.unused]
name = "Unused"
base_url = "https://unused.invalid/v1"

[mcp_servers.personal]
command = "personal-mcp"

[projects."/home/someone/project"]
trust_level = "trusted"

[[hooks.Stop]]
[[hooks.Stop.hooks]]
type = "command"
command = "personal-stop-hook"

[plugins."personal@market"]
enabled = true
`;

describe("whether the person's sign-in can be shared", () => {
  it("shares a file sign-in, a sign-in made later, and a linked one, without opening auth.json", () => {
    const p = person(PERSONAL_CONFIG);
    expect(codexSignInSharing(p.personal, guardedReads, p.system)).toEqual({ share: true });
    fs.writeFileSync(path.join(p.personal, "auth.json"), "placeholder, never read", { mode: 0o600 });
    expect(codexSignInSharing(p.personal, guardedReads, p.system)).toEqual({ share: true });
    fs.rmSync(path.join(p.personal, "auth.json"));
    fs.symlinkSync(path.join(p.root, "elsewhere.json"), path.join(p.personal, "auth.json"));
    expect(codexSignInSharing(p.personal, guardedReads, p.system)).toEqual({ share: true });
  });

  it.each([
    ["keyring", 'cli_auth_credentials_store = "keyring"\n', /system keyring.*"keyring"/],
    ["auto", 'cli_auth_credentials_store = "auto"\n', /may keep the sign-in in the system keyring.*"auto"/],
    ["ephemeral", 'cli_auth_credentials_store = "ephemeral"\n', /only in memory/],
    ["a legacy profile", 'profile = "work"\n', /selects the profile "work"/],
    ["a config that isn't TOML", "model = \n", /can't be read as TOML/],
  ])("keeps the person's home for %s, saying why", (_case, config, why) => {
    const p = person(config);
    const answer = codexSignInSharing(p.personal, guardedReads, p.system);
    expect(answer.share).toBe(false);
    if (!answer.share) expect(answer.why).toMatch(why);
  });

  it("follows the layers Codex reads: the system config under the person's, and requirements over both", () => {
    const p = person();
    fs.writeFileSync(path.join(p.system, "config.toml"), 'cli_auth_credentials_store = "keyring"\n');
    expect(codexSignInSharing(p.personal, guardedReads, p.system)).toMatchObject({ share: false, why: expect.stringContaining("config.toml") });
    fs.writeFileSync(path.join(p.personal, "config.toml"), 'cli_auth_credentials_store = "file"\n');
    expect(codexSignInSharing(p.personal, guardedReads, p.system)).toEqual({ share: true });
    fs.writeFileSync(path.join(p.system, "requirements.toml"), 'cli_auth_credentials_store = "keyring"\n');
    const forced = codexSignInSharing(p.personal, guardedReads, p.system);
    expect(forced).toMatchObject({ share: false, why: expect.stringContaining("for every Codex home") });
  });

  it("keeps the person's home when auth.json is a folder or can't be told", () => {
    const p = person();
    fs.mkdirSync(path.join(p.personal, "auth.json"));
    expect(codexSignInSharing(p.personal, guardedReads, p.system)).toMatchObject({ share: false, why: expect.stringContaining("isn't a file or a link") });
    const unknown: CodexHomeReads = { read: guardedReads.read, kind: (q) => { if (path.basename(q) === "auth.json") throw new Error("EACCES"); return guardedReads.kind(q); } };
    expect(codexSignInSharing(p.personal, unknown, p.system)).toMatchObject({ share: false, why: expect.stringContaining("couldn't tell") });
  });
});

describe("the managed home's first config", () => {
  it("carries only the sign-in, the selected provider, the model choices and the permission choices, with the file store", () => {
    const carried = parseToml(managedCodexConfig(PERSONAL_CONFIG, "/home/someone/.codex")) as Record<string, unknown>;
    expect(carried).toEqual({
      cli_auth_credentials_store: "file", model: "gpt-5.5", model_reasoning_effort: "high", model_provider: "fixture-gateway",
      forced_login_method: "chatgpt", approval_policy: "never", sandbox_mode: "workspace-write",
      sandbox_workspace_write: { writable_roots: ["/home/someone/shared"], network_access: true, exclude_tmpdir_env_var: false, exclude_slash_tmp: false },
      model_providers: { "fixture-gateway": { name: "Fixture gateway", base_url: "https://gateway.invalid/v1", env_key: "FIXTURE_GATEWAY_KEY", requires_openai_auth: false } },
    });
    // Nothing the person keeps for their own sessions: MCP servers, hooks, plugins, trust, other providers.
    for (const key of ["mcp_servers", "hooks", "plugins", "projects"]) expect(carried).not.toHaveProperty(key);
    expect(carried["model_providers"]).not.toHaveProperty("unused");
    expect(managedCodexConfig(undefined, "/home/someone/.codex")).toContain('cli_auth_credentials_store = "file"');
  });

  it("carries the person's approval and sandbox choices as written, so a seat with no OpenRig permission choice keeps them", () => {
    const config = `approval_policy = "on-request"\nsandbox_mode = "read-only"\n\n[sandbox_workspace_write]\nnetwork_access = false\nwritable_roots = []\n`;
    const text = managedCodexConfig(config, "/home/someone/.codex");
    const carried = parseToml(text) as Record<string, unknown>;
    expect(carried["approval_policy"]).toBe("on-request");
    expect(carried["sandbox_mode"]).toBe("read-only");
    expect(carried["sandbox_workspace_write"]).toEqual({ network_access: false, writable_roots: [] });
    expect(text).toContain("permission settings");
    // A person who chose none of them gets none: Codex's own defaults apply, as in their home.
    const none = parseToml(managedCodexConfig('model = "gpt-5.5"\n', "/home/someone/.codex")) as Record<string, unknown>;
    for (const key of ["approval_policy", "sandbox_mode", "sandbox_workspace_write"]) expect(none).not.toHaveProperty(key);
  });
});

describe("a selected provider's secret in the first config", () => {
  // Codex's own provider settings mark these values secret (RedactedString in model-provider-info at rust-v0.171.0).
  const SECRET = 'model_provider = "keyed"\n\n[model_providers.keyed]\nname = "Keyed"\nbase_url = "https://llm.example.invalid/v1"\n'
    + 'experimental_bearer_token = "SYNTHETIC-SECRET-VALUE"\n\n[model_providers.keyed.http_headers]\nX-Api-Key = "SYNTHETIC-HEADER-VALUE"\n'
    + '\n[model_providers.unused]\nname = "Unused"\nexperimental_bearer_token = "SYNTHETIC-UNUSED-VALUE"\n';

  it("is copied as written, only for the selected provider, and the header names its fields without their values", () => {
    const text = managedCodexConfig(SECRET, "/home/someone/.codex");
    const carried = parseToml(text) as { model_providers: Record<string, Record<string, unknown>> };
    expect(carried.model_providers).toEqual({ keyed: { name: "Keyed", base_url: "https://llm.example.invalid/v1",
      experimental_bearer_token: "SYNTHETIC-SECRET-VALUE", http_headers: { "X-Api-Key": "SYNTHETIC-HEADER-VALUE" } } });
    expect(text).not.toContain("SYNTHETIC-UNUSED-VALUE");
    const header = text.split("\n").filter((line) => line.startsWith("#")).join("\n");
    for (const said of ['provider "keyed"', "experimental_bearer_token", "http_headers", "0600"]) expect(header).toContain(said);
    expect(header).not.toContain("SYNTHETIC-");
  });

  it("is named only when the selected provider's table holds one", () => {
    expect(carriedProviderSecrets(SECRET)).toEqual({ provider: "keyed", keys: ["experimental_bearer_token", "http_headers"] });
    expect(carriedProviderSecrets(PERSONAL_CONFIG)).toBeUndefined();
    expect(carriedProviderSecrets('model_provider = "keyed"\n\n[model_providers.keyed]\nenv_key = "KEYED_KEY"\n')).toBeUndefined();
    expect(carriedProviderSecrets(undefined)).toBeUndefined();
    expect(managedCodexConfig(PERSONAL_CONFIG, "/home/someone/.codex")).not.toContain("0600");
  });

  it("lands in a config only the person can read", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-managed-secret-")); roots.push(root);
    const personal = path.join(root, "home", ".codex"), home = path.join(root, "openrig", "codex-home");
    fs.mkdirSync(personal, { recursive: true });
    fs.writeFileSync(path.join(personal, "config.toml"), SECRET);
    expect(prepareManagedCodexHome(home, personal)).toMatchObject({ ok: true });
    expect(fs.statSync(path.join(home, "config.toml")).mode & 0o777).toBe(0o600);
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
  });
});

describe("preparing the managed home", () => {
  it("makes the folder, writes its config once and links the sign-in, leaving the person's home as it was", () => {
    const p = person(PERSONAL_CONFIG);
    fs.writeFileSync(path.join(p.personal, "auth.json"), "placeholder, never read", { mode: 0o000 });
    const before = snapshot(p.personal);
    const home = managedCodexHomePath(p.openrigHome);
    expect(prepareManagedCodexHome(home, p.personal, guardedReads)).toEqual({ ok: true, signIn: "linked" });
    expect(fs.statSync(home).mode & 0o777).toBe(0o700);
    expect(fs.statSync(path.join(home, "config.toml")).mode & 0o777).toBe(0o600);
    expect(fs.readlinkSync(path.join(home, "auth.json"))).toBe(path.join(p.personal, "auth.json"));
    expect(isOpenRigAuthLink(path.join(home, "auth.json"))).toBe(true);
    const first = fs.readFileSync(path.join(home, "config.toml"), "utf8");
    // A later change to the person's config isn't copied: the file is written once.
    fs.writeFileSync(path.join(p.personal, "config.toml"), 'model = "changed"\n');
    expect(prepareManagedCodexHome(home, p.personal, guardedReads)).toEqual({ ok: true, signIn: "linked" });
    expect(fs.readFileSync(path.join(home, "config.toml"), "utf8")).toBe(first);
    fs.writeFileSync(path.join(p.personal, "config.toml"), PERSONAL_CONFIG);
    expect(snapshot(p.personal)).toEqual(before);
  });

  it("puts back a link that went missing, and leaves a login of the home's own or another link alone", () => {
    const p = person();
    const home = managedCodexHomePath(p.openrigHome);
    prepareManagedCodexHome(home, p.personal, guardedReads);
    fs.rmSync(path.join(home, "auth.json"));
    expect(prepareManagedCodexHome(home, p.personal, guardedReads)).toEqual({ ok: true, signIn: "linked" });
    expect(fs.lstatSync(path.join(home, "auth.json")).isSymbolicLink()).toBe(true);
    fs.rmSync(path.join(home, "auth.json"));
    fs.writeFileSync(path.join(home, "auth.json"), "a login made in this home");
    expect(prepareManagedCodexHome(home, p.personal, guardedReads)).toEqual({ ok: true, signIn: "own" });
    expect(fs.readFileSync(path.join(home, "auth.json"), "utf8")).toBe("a login made in this home");
    fs.rmSync(path.join(home, "auth.json"));
    fs.rmSync(path.join(home, ".openrig-auth-link"));
    fs.symlinkSync(path.join(p.root, "someone-elses.json"), path.join(home, "auth.json"));
    expect(prepareManagedCodexHome(home, p.personal, guardedReads)).toEqual({ ok: true, signIn: "other_link" });
    expect(fs.readlinkSync(path.join(home, "auth.json"))).toBe(path.join(p.root, "someone-elses.json"));
    expect(isOpenRigAuthLink(path.join(home, "auth.json"))).toBe(false);
  });

  it("says why when the home can't be made, and names it by value", () => {
    const p = person();
    const home = managedCodexHomePath(p.openrigHome);
    fs.writeFileSync(home, "a file where the folder goes");
    expect(prepareManagedCodexHome(home, p.personal, guardedReads)).toMatchObject({ ok: false, why: expect.stringContaining(home) });
    expect(isManagedCodexHome(`${p.openrigHome}/./codex-home/`, p.openrigHome)).toBe(true);
    expect(isManagedCodexHome(path.join(p.personal), p.openrigHome)).toBe(false);
  });
});

describe("which new Codex members get the managed home", () => {
  const chooser = (p: ReturnType<typeof person>, daemonCodexHome?: string) =>
    codexSeatHomeChooser({ openrigHome: p.openrigHome, daemonCodexHome, userHome: p.userHome, systemDir: p.system, reads: guardedReads });

  it("records it in the member's env, keeping what the member declared, and prepares it first", () => {
    const p = person();
    const choice = chooser(p)({ runtime: "codex", env: { KEEP: "1" } });
    expect(choice).toEqual({ env: { KEEP: "1", CODEX_HOME: managedCodexHomePath(p.openrigHome) } });
    expect(fs.lstatSync(path.join(managedCodexHomePath(p.openrigHome), "auth.json")).isSymbolicLink()).toBe(true);
  });

  it.each([
    ["a Claude member", { runtime: "claude-code" }],
    ["a terminal", { runtime: "terminal" }],
    ["a member that declares CODEX_HOME", { runtime: "codex", env: { CODEX_HOME: "/chosen/codex" } }],
    ["a rig that declares CODEX_HOME", { runtime: "codex", rigEnv: { CODEX_HOME: "/chosen/codex" } }],
    ["an account home", { runtime: "codex", accountHome: "/accounts/work" }],
  ])("leaves %s as declared, with nothing to say", (_case, input) => {
    const p = person();
    const choice = chooser(p)(input);
    expect(choice.env?.CODEX_HOME).toBe(input.env?.CODEX_HOME);
    expect(choice.shared).toBeUndefined();
    expect(fs.existsSync(managedCodexHomePath(p.openrigHome))).toBe(false);
  });

  it("leaves every member alone when the daemon has its own CODEX_HOME", () => {
    const p = person();
    expect(chooser(p, "/daemon/codex")({ runtime: "codex" })).toEqual({});
  });

  it.each([
    ["a Codex profile", { runtime: "codex", codexConfigProfile: "fast" }, /profile "fast"/],
    ["a fork of an existing conversation", { runtime: "codex", sessionSource: { mode: "fork" } }, /existing Codex conversation/],
    ["an agent image", { runtime: "codex", sessionSource: { mode: "agent_image" } }, /existing Codex conversation/],
  ])("keeps the person's home for %s and says so", (_case, input, why) => {
    const p = person();
    const choice = chooser(p)(input);
    expect(choice.env?.CODEX_HOME).toBeUndefined();
    expect(choice.shared).toMatchObject({ home: p.personal, why: expect.stringMatching(why) });
  });

  it("keeps the person's home when the sign-in can't be shared, and the notice names it as shared, never isolated", () => {
    const p = person('cli_auth_credentials_store = "keyring"\n');
    const choice = chooser(p)({ runtime: "codex" });
    expect(choice.env).toBeUndefined();
    expect(choice.shared?.home).toBe(p.personal);
    const [line] = codexSharedHomeNotices([{ seat: "dev.impl", ...choice.shared! }, { seat: "dev.qa", ...choice.shared! }]);
    expect(line).toContain(`Codex seats dev.impl, dev.qa use the Codex home ${p.personal}, the one your own Codex sessions use`);
    expect(line).toContain("also reach your own Codex sessions");
    expect(line).toContain("rig auth login <name> --codex-home <dir>");
    expect(line).not.toMatch(/isolat/i);
  });
});

describe("the Codex homes boot writes", () => {
  it("lists each home Codex seats use once, the daemon's own first, and which hold a seat that selected openrig-core", () => {
    const db = createFullTestDb();
    try {
      const repo = new RigRepository(db);
      const rig = repo.createRig("boot-homes");
      const plain = repo.addNode(rig.id, "a", { runtime: "codex" });
      const managedA = repo.addNode(rig.id, "b", { runtime: "codex", env: { CODEX_HOME: "/fixture/openrig/codex-home" } });
      const managedB = repo.addNode(rig.id, "c", { runtime: "codex", env: { CODEX_HOME: "/fixture/openrig/codex-home" } });
      const account = repo.addNode(rig.id, "d", { runtime: "codex" });
      db.prepare("UPDATE nodes SET account_home = ? WHERE id = ?").run("/fixture/accounts/work", account.id);
      repo.addNode(rig.id, "e", { runtime: "claude-code", env: { CODEX_HOME: "/fixture/not-a-codex-seat" } });
      const homes = codexBootHomes(db, (id) => id === managedB.id);
      expect(homes).toEqual([
        { home: undefined, seats: [plain.id], corePlugin: false },
        { home: "/fixture/accounts/work", seats: [account.id], corePlugin: false },
        { home: "/fixture/openrig/codex-home", seats: [managedA.id, managedB.id].sort(), corePlugin: true },
      ]);
      expect(codexBootHomes(createFullTestDb(), () => true)).toEqual([]);
    } finally { db.close(); }
  });
});
