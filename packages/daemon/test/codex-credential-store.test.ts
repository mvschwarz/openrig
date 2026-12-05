import { afterEach, beforeEach, describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { codexCredentialStore } from "../src/domain/codex-auth.js";

let home: string;
beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), "credential-store-")); });
afterEach(() => { fs.rmSync(home, { recursive: true, force: true }); });

describe("#4321 credential-store TOML root", () => {
  it.each([
    ['"cli_auth_credentials_store" = "keyring"', "keyring"],
    ["'cli_auth_credentials_store' = 'keyring'", "keyring"],
    ['cli_auth_credentials_store = "file"\n[profile]\ncli_auth_credentials_store = "keyring"', "file"],
    ['[profile]\ncli_auth_credentials_store = "keyring"', null],
    ["cli_auth_credentials_store = 123", null],
  ] as const)("reads only the root string from %s", (text, expected) => {
    fs.writeFileSync(path.join(home, "config.toml"), text);
    expect(codexCredentialStore(home)).toBe(expected);
  });

  it("keeps an absent file null and unreadable or malformed content undefined", () => {
    expect(codexCredentialStore(home)).toBeNull();
    const config = path.join(home, "config.toml");
    fs.mkdirSync(config);
    expect(codexCredentialStore(home)).toBeUndefined();
    fs.rmdirSync(config);
    fs.writeFileSync(config, "[not valid TOML");
    expect(codexCredentialStore(home)).toBeUndefined();
  });
});
