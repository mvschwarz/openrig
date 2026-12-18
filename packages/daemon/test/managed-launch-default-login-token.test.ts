import { afterEach, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type Database from "better-sqlite3";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";

// A seat that chose Manual or Auto starts through the managed Claude launch, which keeps only the environment it selects. On a
// box whose Claude login is a CLAUDE_CODE_OAUTH_TOKEN the shell's startup files export (`claude setup-token` on a server), a
// seat on its default login keeps that token, as a seat without an explicit permission mode always has. That includes a seat
// moving back from an account home (`rig seat set-runtime --clear-account-home`), which keeps its Manual choice, and every
// relaunch after it. An account home, the seat's own token or its API key still decides the login. Synthetic values only; the
// fake claude prints what it received.
const exec = promisify(execFile);
const cleanup: Array<() => void> = [];
afterEach(() => { for (const f of cleanup.splice(0)) f(); });

const PANE_LOGIN = "synthetic-pane-login";

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "managed-default-login-"));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "bin"), cwd = path.join(root, "work"), accountHome = path.join(root, "second-account");
  for (const dir of [bin, cwd, accountHome]) mkdirSync(dir);
  writeFileSync(path.join(bin, "claude"), `#!/bin/sh
if [ "$1" = --help ]; then printf '%s\\n' '--permission-mode <mode> (choices: "acceptEdits", "auto", "default", "manual", "plan")'; exit 0; fi
printf '%s|%s|%s' "\${CLAUDE_CODE_OAUTH_TOKEN-absent}" "\${CLAUDE_CONFIG_DIR-unset}" "\${ANTHROPIC_API_KEY-absent}"
`, { mode: 0o700 });
  const db: Database.Database = createFullTestDb();
  cleanup.push(() => db.close());
  const { rigRepo } = createTestApp(db);
  const rig = rigRepo.createRig("default-login");
  const node = rigRepo.addNode(rig.id, "worker", { runtime: "claude-code", cwd });
  // The daemon's own launch environment: no provider credential named in recovery.provider_auth_env_allowlist.
  const managed = new ClaudeManagedLaunch(db, { PATH: `${bin}:/usr/bin:/bin`, HOME: root }, {}, async () => undefined);
  const launch = async (target: { accountHome?: string | null } = {}, pane: Record<string, string> = { CLAUDE_CODE_OAUTH_TOKEN: PANE_LOGIN }) => {
    const command = (await managed.prepare({ nodeId: node.id, ...target }, "manual")).command(["--permission-mode", "manual"]);
    expect(command).not.toContain("synthetic-");
    const { stdout } = await exec("/bin/sh", ["-c", command], { env: { PATH: "/usr/bin:/bin", ...pane }, timeout: 5000 });
    const [token, configDir, apiKey] = stdout.split("|");
    return { token, configDir, apiKey };
  };
  const ref = (value: object | null) => db.prepare("UPDATE nodes SET claude_token_ref = ? WHERE id = ?").run(value ? JSON.stringify(value) : null, node.id);
  const home = (value: string | null) => db.prepare("UPDATE nodes SET account_home = ? WHERE id = ?").run(value, node.id);
  const secret = (name: string, value: string) => { const file = path.join(root, name); writeFileSync(file, value, { mode: 0o600 }); return file; };
  return { accountHome, launch, ref, home, secret };
}

describe.skipIf(process.platform === "win32")("a Manual seat's default Claude login through the managed launch", () => {
  it("on its default login, keeps the CLAUDE_CODE_OAUTH_TOKEN its pane shell exports", async () => {
    const f = fixture();
    expect(await f.launch()).toEqual({ token: PANE_LOGIN, configDir: "unset", apiKey: "absent" });
  });

  it("with no token in its pane, starts on the default path with none added", async () => {
    const f = fixture();
    expect(await f.launch({}, {})).toEqual({ token: "absent", configDir: "unset", apiKey: "absent" });
  });

  it("moving back from an account home (the clear) keeps it, and so does every relaunch after the move back", async () => {
    const f = fixture();
    f.home(f.accountHome);
    expect(await f.launch({ accountHome: null })).toEqual({ token: PANE_LOGIN, configDir: "unset", apiKey: "absent" });
    // The clear's commit removes the seat's account home; an ordinary relaunch then reads the seat as it is.
    f.home(null);
    expect(await f.launch()).toEqual({ token: PANE_LOGIN, configDir: "unset", apiKey: "absent" });
  });

  it("on an account home, the pane's token is still removed: the home decides the login", async () => {
    const f = fixture();
    f.home(f.accountHome);
    expect(await f.launch()).toEqual({ token: "absent", configDir: f.accountHome, apiKey: "absent" });
    expect(await f.launch({ accountHome: f.accountHome })).toEqual({ token: "absent", configDir: f.accountHome, apiKey: "absent" });
  });

  it("with its own token, that token is the one Claude gets, over the pane's", async () => {
    const f = fixture();
    f.ref({ label: "work", tokenFile: f.secret("seat.token", "synthetic-seat-token") });
    expect((await f.launch()).token).toBe("synthetic-seat-token");
  });

  it("with its own API key, Claude gets the key and not the pane's token", async () => {
    const f = fixture();
    f.ref({ label: "api", tokenFile: f.secret("seat.key", "synthetic-seat-key"), kind: "api-key" });
    expect(await f.launch()).toEqual({ token: "absent", configDir: "unset", apiKey: "synthetic-seat-key" });
  });

  it("after a move back to its stored login (the reference cleared), the pane's token is what it uses, as on a seat with no mode", async () => {
    const f = fixture();
    f.ref({ label: "work", tokenFile: f.secret("seat.token", "synthetic-seat-token") });
    // `rig provider switch --seat … --stored-login` clears the reference; a token the seat still receives outranks the stored
    // login, which the switch's report already says (claude-seat-switch's check; the pane shell's own exports aren't read).
    f.ref(null);
    expect((await f.launch()).token).toBe(PANE_LOGIN);
  });
});
