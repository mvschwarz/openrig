// What setup tells the person about the Codex home OpenRig's Codex seats use, in its text and its JSON: OpenRig's own home
// (the person's Codex config isn't changed for new seats), the person's home shared because their sign-in can't be shared
// with another home (and that OpenRig's additions there reach their own sessions), or the CODEX_HOME they chose.
import { afterEach, describe, it, expect, vi } from "vitest";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { codexSignInSharing } from "@openrig/daemon/codex-auth";
import { defaultDeps, runSetup, type SetupDeps } from "../src/commands/setup.js";
import { ConfigStore } from "../src/config-store.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

/** `unreadable`: files whose read fails with that error, as a config that exists but can't be read does (not ENOENT). */
function deps(env: NodeJS.ProcessEnv, files: Record<string, string> = {}, existing: string[] = [], unreadable: Record<string, string> = {}): SetupDeps {
  const read = (p: string) => {
    if (p in unreadable) throw Object.assign(new Error(`${unreadable[p]}: permission denied, open '${p}'`), { code: unreadable[p] });
    return files[p];
  };
  return {
    exec: () => "", writeFile: vi.fn(), mkdirp: vi.fn(), platform: "linux", env,
    readFile: (p: string) => { try { return read(p) ?? null; } catch { return null; } },
    exists: (p: string) => p in files || existing.includes(p),
    codexHomeReads: { read, kind: (p: string) => existing.includes(p) ? "file" : "absent" },
    routerLineStore: new ConfigStore(join(tmpdir(), "setup-codex-home-none", "config.json")),
    recordProviders: vi.fn(), daemonBind: () => ({ explicit: false, tailscaleIp: null }),
  } as SetupDeps;
}

/** Setup's own file reads (defaultDeps) on a real temporary home: nothing injected for the Codex home. */
function productionDeps(env: NodeJS.ProcessEnv): SetupDeps {
  return { ...defaultDeps(), exec: () => "", writeFile: vi.fn(), mkdirp: vi.fn(), platform: "linux", env,
    routerLineStore: new ConfigStore(join(tmpdir(), "setup-codex-home-none", "config.json")),
    recordProviders: vi.fn(), daemonBind: () => ({ explicit: false, tailscaleIp: null }) } as SetupDeps;
}

function realHome(): { home: string; personal: string; openrig: string } {
  const root = fs.mkdtempSync(join(tmpdir(), "setup-codex-home-")); roots.push(root);
  const home = join(root, "home"), personal = join(home, ".codex");
  fs.mkdirSync(personal, { recursive: true });
  return { home, personal, openrig: join(root, "openrig") };
}

const codexEntry = (result: Awaited<ReturnType<typeof runSetup>>) =>
  result.runtimeConfig.find((d) => d.runtime === "codex" && d.scope === "global" && d.path.includes("config.toml"))!;

describe("setup's Codex home disclosure", () => {
  it("names OpenRig's own Codex home for new seats, the linked sign-in, and that the person's config isn't changed for them", async () => {
    const result = await runSetup(deps({ HOME: "/synthetic/home", OPENRIG_HOME: "/synthetic/openrig" },
      { "/synthetic/home/.codex/config.toml": 'model = "fixture"\n' }, ["/synthetic/home/.codex/auth.json"]), { dryRun: true });
    expect(result.codexSeatHome).toEqual({ kind: "own", home: "/synthetic/openrig/codex-home", personalHome: "/synthetic/home/.codex" });
    const entry = codexEntry(result);
    expect(entry.path).toBe("/synthetic/openrig/codex-home/config.toml (OpenRig's own Codex home for its Codex seats)");
    for (const said of ["Your own Codex sessions don't read it.", "linked to /synthetic/home/.codex/auth.json",
      "not a copy", "permission settings, copied once, from /synthetic/home/.codex/config.toml", "Codex seats that already use /synthetic/home/.codex stay there",
      "rig runtime-config report"]) expect(entry.purpose).toContain(said);
    expect(entry.purpose).not.toContain("These reach your own Codex sessions that use the same Codex home.");
  });

  it("says the person's home is shared, why, and that OpenRig's additions there reach their own sessions, when the sign-in can't be shared", async () => {
    const result = await runSetup(deps({ HOME: "/synthetic/home", OPENRIG_HOME: "/synthetic/openrig" },
      { "/synthetic/home/.codex/config.toml": 'cli_auth_credentials_store = "keyring"\n' }), { dryRun: true });
    expect(result.codexSeatHome).toMatchObject({ kind: "shared", home: "/synthetic/home/.codex", why: expect.stringContaining("keyring") });
    const entry = codexEntry(result);
    expect(entry.path).toBe("$CODEX_HOME/config.toml (default: ~/.codex/config.toml)");
    expect(entry.purpose).toContain("These reach your own Codex sessions that use the same Codex home.");
    expect(entry.purpose).toContain("New Codex seats share /synthetic/home/.codex with your own Codex sessions");
    expect(entry.purpose).toContain("rig auth login <name> --codex-home <dir>");
    expect(JSON.stringify(result)).not.toMatch(/isolat/i);
  });

  it("a config that exists but can't be read is the shared home, with why, in the JSON and the words, as the daemon decides it", async () => {
    const result = await runSetup(deps({ HOME: "/synthetic/home", OPENRIG_HOME: "/synthetic/openrig" }, {}, ["/synthetic/home/.codex/auth.json"],
      { "/synthetic/home/.codex/config.toml": "EACCES" }), { dryRun: true });
    expect(result.codexSeatHome).toMatchObject({ kind: "shared", home: "/synthetic/home/.codex",
      why: expect.stringContaining("couldn't read /synthetic/home/.codex/config.toml") });
    const entry = codexEntry(result);
    expect(entry.purpose).toContain("New Codex seats share /synthetic/home/.codex with your own Codex sessions");
    expect(entry.purpose).not.toContain("Your own Codex sessions don't read it.");
    expect(JSON.stringify(result)).not.toMatch(/isolat/i);
  });

  it("with setup's own reads, an unreadable config gives the same answer as the daemon's check, and a missing one is an empty layer", async () => {
    const unreadable = realHome();
    fs.mkdirSync(join(unreadable.personal, "config.toml")); // there, but not readable as a file (EISDIR)
    const shared = await runSetup(productionDeps({ HOME: unreadable.home, OPENRIG_HOME: unreadable.openrig }), { dryRun: true });
    const daemon = codexSignInSharing(unreadable.personal);
    expect(daemon.share).toBe(false);
    expect(shared.codexSeatHome).toEqual({ kind: "shared", home: unreadable.personal, why: daemon.share ? "" : daemon.why });
    expect(codexEntry(shared).purpose).toContain(`New Codex seats share ${unreadable.personal} with your own Codex sessions`);
    const missing = realHome();
    const own = await runSetup(productionDeps({ HOME: missing.home, OPENRIG_HOME: missing.openrig }), { dryRun: true });
    expect(codexSignInSharing(missing.personal)).toEqual({ share: true });
    expect(own.codexSeatHome).toMatchObject({ kind: "own", home: join(missing.openrig, "codex-home") });
  });

  it("says a provider's secret is copied once into the home's 0600 config, naming the fields and never their values", async () => {
    const config = 'model_provider = "keyed"\n\n[model_providers.keyed]\nname = "Keyed"\nbase_url = "https://llm.example.invalid/v1"\n'
      + 'experimental_bearer_token = "SYNTHETIC-SECRET-VALUE"\n\n[model_providers.keyed.http_headers]\nX-Api-Key = "SYNTHETIC-HEADER-VALUE"\n';
    const result = await runSetup(deps({ HOME: "/synthetic/home", OPENRIG_HOME: "/synthetic/openrig" },
      { "/synthetic/home/.codex/config.toml": config }, ["/synthetic/home/.codex/auth.json"]), { dryRun: true });
    expect(result.codexSeatHome).toMatchObject({ kind: "own", providerSecrets: { provider: "keyed", keys: ["experimental_bearer_token", "http_headers"] } });
    const entry = codexEntry(result);
    for (const said of ['provider "keyed"', "experimental_bearer_token", "http_headers", "0600", "aren't shown"]) expect(entry.purpose).toContain(said);
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC-SECRET-VALUE");
    expect(JSON.stringify(result)).not.toContain("SYNTHETIC-HEADER-VALUE");
    const plain = await runSetup(deps({ HOME: "/synthetic/home", OPENRIG_HOME: "/synthetic/openrig" },
      { "/synthetic/home/.codex/config.toml": 'model = "fixture"\n' }, ["/synthetic/home/.codex/auth.json"]), { dryRun: true });
    expect(plain.codexSeatHome).not.toHaveProperty("providerSecrets");
  });

  it("keeps the CODEX_HOME the person chose, as before", async () => {
    const result = await runSetup(deps({ HOME: "/synthetic/home", OPENRIG_HOME: "/synthetic/openrig", CODEX_HOME: "/synthetic/chosen" }), { dryRun: true });
    expect(result.codexSeatHome).toEqual({ kind: "chosen", home: "/synthetic/chosen" });
    const entry = codexEntry(result);
    expect(entry.path).toBe("$CODEX_HOME/config.toml (default: ~/.codex/config.toml)");
    expect(entry.purpose).toContain("These reach your own Codex sessions that use the same Codex home.");
    expect(entry.purpose).not.toContain("New Codex seats share");
  });
});
