// #5755: an ssh host entry may name the installation its commands use on that machine: its home (remote_home), its CLI
// (remote_cli) and its daemon's address (remote_url). They are validated data, never a command: the executor passes each
// as one quoted word into the command line OpenRig builds, and an entry without them runs exactly as before.
//
// The daemon twins mirror the validator and writers; parity is pinned in
// packages/daemon/test/hosts-registry-parity.test.ts.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawn as spawnChild } from "node:child_process";
import { Command } from "commander";
import { hostCommand } from "../src/commands/host.js";
import { runCrossHostCommand, type SpawnFn } from "../src/cross-host-executor.js";
import { addHostEntry, loadHostRegistry, validateHostRegistry } from "../src/host-registry.js";
import { buildRsyncArgv, planFileCopy } from "../src/lib/file-transfer.js";
import { buildSftpArgv } from "../src/lib/native-sftp-copy.js";

describe("a selected remote installation reaches a real shell as data", () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "remote-install-")); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  // The ssh hop is replaced by a local `sh -c` of the very line ssh would carry, so both quoting layers run for real. Each
  // value holds a quote, a space and shell syntax that would create a file if it were ever read as code.
  it.skipIf(process.platform === "win32")("runs the named CLI with the named home and daemon address, and no value runs as code", async () => {
    const cliDir = path.join(dir, "it's a dir");
    fs.mkdirSync(cliDir);
    const cli = path.join(cliDir, "rig cli");
    fs.writeFileSync(cli, "#!/bin/sh\nprintf '%s\\n' \"home=$OPENRIG_HOME\" \"url=$OPENRIG_URL\" \"$@\"\n", { mode: 0o755 });
    const home = `${dir}/home it's $(touch ${dir}/p1) \`touch ${dir}/p2\` ; touch ${dir}/p3`;
    // A daemon address is an origin only (no path), so it can't carry shell text; the home and the CLI path do.
    const url = "http://127.0.0.1:7533";
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", remote_home: home, remote_cli: cli, remote_url: url }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);
    const message = "msg $(touch p5); `touch p6` 'q'";

    const realShell = ((_command: string, args: readonly string[]) =>
      spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } })) as unknown as SpawnFn;
    const result = await runCrossHostCommand(loaded.registry.hosts[0]!, ["rig", "send", "dev'impl@rig", message], { spawn: realShell });

    expect(result).toMatchObject({ ok: true, failedStep: "none" });
    expect(result.ok && result.stdout).toBe([`home=${home}`, `url=${url}`, "send", "dev'impl@rig", message, ""].join("\n"));
    expect(fs.readdirSync(dir).sort()).toEqual(["it's a dir"]);
  });

  // How partial settings combine, in the shell ssh starts: the login profile there names another installation (its home,
  // its daemon's address in every form the remote CLI reads, and that address's headers file) and puts its rig on PATH.
  // A home or an address on the entry replaces that installation's address as a whole: nothing of it is left for the
  // remote CLI to fall back on, so a home alone gets the address that home records, and the host selection is set to this
  // machine so no saved selection sends the command elsewhere first. A home also replaces that installation's own state
  // the login shell names: its terminal and operator credentials and its database, so the selected home's own are read.
  // An address alone keeps those (the home is still the login shell's), and a CLI alone changes only the program.
  const LOGIN_ADDRESS = {
    OPENRIG_URL: "http://127.0.0.1:7433", RIGGED_URL: "http://127.0.0.1:7434", OPENRIG_PORT: "7433", RIGGED_PORT: "7434",
    OPENRIG_HOST: "127.0.0.1", RIGGED_HOST: "127.0.0.2", OPENRIG_HEADERS_FILE: "/login/headers.yaml",
  };
  const LOGIN_HOME_STATE = {
    OPENRIG_TERMINAL_BEARER_TOKEN: "terminal-token-of-login-shell", OPENRIG_AUTH_BEARER_TOKEN: "operator-token-of-login-shell",
    OPENRIG_DB: "/login/openrig/openrig.sqlite", RIGGED_DB: "/login/rigged/openrig.sqlite",
  };
  const LOGIN = { OPENRIG_HOME: "/login/openrig", ...LOGIN_ADDRESS, OPENRIG_HOST_SELECTED: "other-host", ...LOGIN_HOME_STATE };
  const NAMES = Object.keys(LOGIN) as (keyof typeof LOGIN)[];
  const ADDRESS_CLEARED = { ...Object.fromEntries(Object.keys(LOGIN_ADDRESS).map((k) => [k, "unset"])), OPENRIG_HOST_SELECTED: "local" };
  const HOME_STATE_CLEARED = Object.fromEntries(Object.keys(LOGIN_HOME_STATE).map((k) => [k, "unset"]));
  type PartialCase = { label: string; entry: { remote_home?: string; remote_cli?: "named"; remote_url?: string }; expected: { program: string } & Record<string, string> };
  it.skipIf(process.platform === "win32").each<PartialCase>([
    { label: "no settings: the login shell's rig, home and address, as before", entry: {}, expected: { program: "path", ...LOGIN } },
    { label: "a CLI alone: that CLI, with the login shell's home and address", entry: { remote_cli: "named" }, expected: { program: "named", ...LOGIN } },
    { label: "a home alone: that home, and no address, credential or database inherited from the login shell", entry: { remote_home: "/srv/openrig-2/state" },
      expected: { program: "path", ...LOGIN, ...ADDRESS_CLEARED, ...HOME_STATE_CLEARED, OPENRIG_HOME: "/srv/openrig-2/state" } },
    { label: "an address alone: that address, with the login shell's home", entry: { remote_url: "http://127.0.0.1:7533" },
      expected: { program: "path", ...LOGIN, ...ADDRESS_CLEARED, OPENRIG_URL: "http://127.0.0.1:7533" } },
    { label: "an address with its one root slash: the address without it, so the probe has one slash", entry: { remote_url: "https://b.example:8443/" },
      expected: { program: "path", ...LOGIN, ...ADDRESS_CLEARED, OPENRIG_URL: "https://b.example:8443" } },
    { label: "a home and an address: both, and nothing else of the login shell's address, credentials or database", entry: { remote_home: "/srv/openrig-2/state", remote_url: "http://127.0.0.1:7533" },
      expected: { program: "path", ...LOGIN, ...ADDRESS_CLEARED, ...HOME_STATE_CLEARED, OPENRIG_HOME: "/srv/openrig-2/state", OPENRIG_URL: "http://127.0.0.1:7533" } },
    { label: "all three", entry: { remote_home: "/srv/openrig-2/state", remote_cli: "named", remote_url: "http://127.0.0.1:7533" },
      expected: { program: "named", ...LOGIN, ...ADDRESS_CLEARED, ...HOME_STATE_CLEARED, OPENRIG_HOME: "/srv/openrig-2/state", OPENRIG_URL: "http://127.0.0.1:7533" } },
  ])("partial settings: $label", async ({ entry, expected }) => {
    const report = (program: string) => `#!/bin/sh\nprintf '%s\\n' program=${program} ${NAMES.map((k) => `"${k}=\${${k}-unset}"`).join(" ")} "$@"\n`;
    const bin = path.join(dir, "login bin");
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, "rig"), report("path"), { mode: 0o755 });
    const named = path.join(dir, "rig-2");
    fs.writeFileSync(named, report("named"), { mode: 0o755 });
    fs.writeFileSync(path.join(dir, ".profile"), [`PATH="${bin}:$PATH"`, ...NAMES.map((k) => `${k}='${LOGIN[k]}'`), `export PATH ${NAMES.join(" ")}`, ""].join("\n"));
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry, ...(entry.remote_cli ? { remote_cli: named } : {}) }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);

    const loginShell = ((_command: string, args: readonly string[]) =>
      spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } })) as unknown as SpawnFn;
    const result = await runCrossHostCommand(loaded.registry.hosts[0]!, ["rig", "queue", "staged", "--json"], { spawn: loginShell });

    expect(result).toMatchObject({ ok: true, failedStep: "none" });
    const { program, ...variables } = expected;
    expect(result.ok && result.stdout).toBe([`program=${program}`, ...NAMES.map((k) => `${k}=${variables[k]}`), "queue", "staged", "--json", ""].join("\n"));
  });

  // The operator credential on its own: the login profile exports only OPENRIG_AUTH_BEARER_TOKEN, which the remote CLI's
  // operator helper prefers to the home's terminal token. A selected home must not receive it; every other row keeps it.
  // This checks what the remote CLI receives, not a request: no command run over ssh asks for an operator credential.
  it.skipIf(process.platform === "win32").each([
    { label: "a home alone", entry: { remote_home: "/srv/openrig-2/state" }, expected: "unset" },
    { label: "a home and an address", entry: { remote_home: "/srv/openrig-2/state", remote_url: "http://127.0.0.1:7533" }, expected: "unset" },
    { label: "an address alone", entry: { remote_url: "http://127.0.0.1:7533" }, expected: "operator-token-of-login-shell" },
    { label: "a CLI alone", entry: { remote_cli: "/srv/openrig-2/bin/rig" }, expected: "operator-token-of-login-shell" },
    { label: "no settings", entry: {}, expected: "operator-token-of-login-shell" },
  ])("operator credential: $label gives the remote CLI OPENRIG_AUTH_BEARER_TOKEN=$expected", async ({ entry, expected }) => {
    const bin = path.join(dir, "login bin");
    fs.mkdirSync(bin);
    const report = "#!/bin/sh\nprintf '%s\\n' \"OPENRIG_AUTH_BEARER_TOKEN=${OPENRIG_AUTH_BEARER_TOKEN-unset}\"\n";
    fs.writeFileSync(path.join(bin, "rig"), report, { mode: 0o755 });
    const named = path.join(dir, "rig-2");
    fs.writeFileSync(named, report, { mode: 0o755 });
    fs.writeFileSync(path.join(dir, ".profile"), `PATH="${bin}:$PATH"\nOPENRIG_AUTH_BEARER_TOKEN='operator-token-of-login-shell'\nexport PATH OPENRIG_AUTH_BEARER_TOKEN\n`);
    const loaded = validateHostRegistry({ hosts: [{ id: "b2", transport: "ssh", target: "b", ...entry, ...("remote_cli" in entry ? { remote_cli: named } : {}) }] }, "/fixture/hosts.yaml");
    if (!loaded.ok) throw new Error(loaded.error);
    const loginShell = ((_command: string, args: readonly string[]) =>
      spawnChild("sh", ["-c", String(args[args.length - 1])], { cwd: dir, env: { HOME: dir, PATH: "/usr/bin:/bin" } })) as unknown as SpawnFn;
    const result = await runCrossHostCommand(loaded.registry.hosts[0]!, ["rig", "whoami", "--json"], { spawn: loginShell });
    expect(result).toMatchObject({ ok: true, failedStep: "none" });
    expect(result.ok && result.stdout).toBe(`OPENRIG_AUTH_BEARER_TOKEN=${expected}\n`);
  });
});

describe("rig host add / edit with a remote installation", () => {
  let dir: string;
  let savedEnv: Record<string, string | undefined>;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "hostcmd-install-"));
    savedEnv = {};
    for (const k of ["OPENRIG_HOME", "RIGGED_HOME", "OPENRIG_URL", "RIGGED_URL", "OPENRIG_HOST_SELECTED"]) {
      savedEnv[k] = process.env[k];
      delete process.env[k];
    }
    process.env.OPENRIG_HOME = dir;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  async function capture(argv: string[]): Promise<{ out: string[]; err: string[]; exitCode: number | undefined }> {
    const out: string[] = []; const err: string[] = [];
    const ol = console.log; const oe = console.error; const oc = process.exitCode;
    process.exitCode = undefined;
    console.log = (...a: unknown[]) => out.push(a.join(" "));
    console.error = (...a: unknown[]) => err.push(a.join(" "));
    let exitCode: number | undefined;
    try {
      const prog = new Command();
      prog.exitOverride();
      prog.addCommand(hostCommand({
        run: async () => { throw new Error("unexpected cross-host command"); },
        httpGet: async () => { throw new Error("unexpected HTTP GET"); },
        tcpProbe: async () => "open",
      }));
      await prog.parseAsync(["node", "rig", "host", ...argv]);
      exitCode = process.exitCode as number | undefined;
    } finally {
      console.log = ol; console.error = oe; process.exitCode = oc;
    }
    return { out, err, exitCode };
  }

  const registryFile = () => path.join(dir, "hosts.yaml");
  const installation = { remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" };

  it("add stores all three settings on an ssh entry", async () => {
    const { exitCode } = await capture(["add", "--id", "b2", "--transport", "ssh", "--target", "b",
      "--remote-home", installation.remote_home, "--remote-cli", installation.remote_cli, "--remote-url", installation.remote_url]);
    expect(exitCode).toBeUndefined();
    const loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts).toEqual([{ id: "b2", transport: "ssh", target: "b", ...installation }]);
  });

  it.each([
    { label: "a relative home", argv: ["--transport", "ssh", "--target", "b", "--remote-home", "srv/openrig-2"], error: "hosts[0].remote_home: optional, but if present must be an absolute path on that machine" },
    { label: "a daemon address with credentials", argv: ["--transport", "ssh", "--target", "b", "--remote-url", "http://ops:secret@b:7533"], error: "hosts[0].remote_url: optional, but if present must be the origin of that machine's daemon" },
    { label: "a daemon address with a base path", argv: ["--transport", "ssh", "--target", "b", "--remote-url", "https://b.example/openrig"], error: "hosts[0].remote_url: optional, but if present must be the origin of that machine's daemon" },
    { label: "an http daemon address on port 80", argv: ["--transport", "ssh", "--target", "b", "--remote-url", "http://b.example:80"], error: "hosts[0].remote_url: optional, but if present must be the origin of that machine's daemon" },
    { label: "an http daemon address with no port", argv: ["--transport", "ssh", "--target", "b", "--remote-url", "http://b.example"], error: "hosts[0].remote_url: optional, but if present must be the origin of that machine's daemon" },
    { label: "a CLI on an http entry", argv: ["--transport", "http", "--url", "http://b:7533", "--remote-cli", "/srv/rig"], error: "hosts[0].remote_cli: only an ssh entry runs a CLI on that machine" },
  ])("add refuses $label and writes nothing", async ({ argv, error }) => {
    const { err, exitCode } = await capture(["add", "--id", "b2", ...argv]);
    expect(exitCode).toBe(1);
    expect(err.join("\n")).toContain(error);
    expect(fs.existsSync(registryFile())).toBe(false);
  });

  it("edit sets the settings, keeps them through an unrelated edit, and clears each with an empty string", async () => {
    expect(addHostEntry({ id: "b2", transport: "ssh", target: "b" }).ok).toBe(true);
    expect((await capture(["edit", "b2", "--remote-home", installation.remote_home, "--remote-cli", installation.remote_cli, "--remote-url", installation.remote_url])).exitCode).toBeUndefined();
    expect((await capture(["edit", "b2", "--notes", "second install"])).exitCode).toBeUndefined();
    let loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "b2", transport: "ssh", target: "b", ...installation, notes: "second install" });

    const before = fs.readFileSync(registryFile(), "utf8");
    const refused = await capture(["edit", "b2", "--remote-cli", "rig"]);
    expect(refused.exitCode).toBe(1);
    expect(refused.err.join("\n")).toContain("remote_cli: optional, but if present must be an absolute path on that machine");
    expect(fs.readFileSync(registryFile(), "utf8")).toBe(before);
    // rig reaches only the daemon's origin (an http address without a port goes to 7433), so an address it would change is
    // refused, the file unchanged: a base path, a query or fragment, http on port 80 or with no port.
    for (const url of ["http://127.0.0.1:7533/base?x=1", "http://127.0.0.1:7533/base#section", "http://127.0.0.1:7533/base?", "https://b.example/open%20rig/base", "http://b.example:80", "http://b.example"]) {
      const withQuery = await capture(["edit", "b2", "--remote-url", url]);
      expect(withQuery.exitCode, url).toBe(1);
      expect(withQuery.err.join("\n"), url).toContain("remote_url: optional, but if present must be the origin of that machine's daemon, as rig reaches it unchanged");
      expect(fs.readFileSync(registryFile(), "utf8"), url).toBe(before);
    }
    // An https origin with one root slash is kept as written.
    expect((await capture(["edit", "b2", "--remote-url", "https://b.example/"])).exitCode).toBeUndefined();
    const withSlash = loadHostRegistry(registryFile());
    expect(withSlash.ok && withSlash.registry.hosts[0]).toMatchObject({ remote_url: "https://b.example/" });
    expect((await capture(["edit", "b2", "--remote-url", installation.remote_url])).exitCode).toBeUndefined();

    const { out, exitCode } = await capture(["edit", "b2", "--remote-home", "", "--remote-cli", "", "--remote-url", ""]);
    expect(exitCode).toBeUndefined();
    expect(out.join("\n")).toContain(`remote_home: ${installation.remote_home} → (cleared)`);
    loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "b2", transport: "ssh", target: "b", notes: "second install" });
  });

  // Partial settings are kept as written: a setting left out stays out (its default applies), and an edit or a clear of one
  // leaves the others as they were.
  it("add stores only the settings given, and edit and clear change one setting at a time", async () => {
    expect((await capture(["add", "--id", "b2", "--transport", "ssh", "--target", "b", "--remote-home", installation.remote_home])).exitCode).toBeUndefined();
    let loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts).toEqual([{ id: "b2", transport: "ssh", target: "b", remote_home: installation.remote_home }]);

    expect((await capture(["edit", "b2", "--remote-url", installation.remote_url])).exitCode).toBeUndefined();
    loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "b2", transport: "ssh", target: "b", remote_home: installation.remote_home, remote_url: installation.remote_url });

    expect((await capture(["edit", "b2", "--remote-home", ""])).exitCode).toBeUndefined();
    loaded = loadHostRegistry(registryFile());
    expect(loaded.ok && loaded.registry.hosts[0]).toEqual({ id: "b2", transport: "ssh", target: "b", remote_url: installation.remote_url });
  });

  it.each(["add", "edit"])("host %s --help says how the settings combine", (name) => {
    const sub = hostCommand().commands.find((c) => c.name() === name)!;
    let text = "";
    sub.configureOutput({ writeOut: (s) => { text += s; } });
    sub.outputHelp();
    for (const line of [
      "  none of them                    the login shell's rig, home and daemon, as before",
      "  --remote-cli alone              that CLI, with the login shell's home and daemon",
      "  --remote-home alone             that home, and the daemon that home records (its daemon.json, else its config)",
      "  --remote-url alone              that daemon, with the login shell's home",
      "  --remote-home and --remote-url  that home and that daemon",
    ]) expect(text).toContain(line);
    for (const line of [
      "A home or a daemon URL first unsets the daemon address the login shell sets (OPENRIG_URL, OPENRIG_PORT, OPENRIG_HOST,",
      "their RIGGED_ names and OPENRIG_HEADERS_FILE) and sets OPENRIG_HOST_SELECTED=local, so neither another installation's",
      "address nor a host selection saved on that machine sends the command elsewhere. A home also unsets the credentials and",
      "database the login shell names in place of a home's own (OPENRIG_TERMINAL_BEARER_TOKEN, OPENRIG_AUTH_BEARER_TOKEN,",
      "OPENRIG_DB and RIGGED_DB), so that home's own are used; with a daemon URL alone they are kept. --remote-url is the",
      "daemon's origin as rig reaches it unchanged: http://<host>:<port> with a port other than 80, or https://<host> with an",
      "optional port, and at most one slash after it. A path, query, fragment, credentials, a backslash or port 0 are refused.",
      "With --remote-url alone the command keeps the login shell's home, and with it that home's identity, so rig queue pull",
      "from a separate installation needs its --remote-home too. With --remote-home and no --remote-url, a command that",
      "needs a daemon uses the selected home's daemon.json. If that file is unusable, rig warns on stderr. If the file",
      "is missing or unusable, rig uses a valid daemon.port from the same home's config.json. Without a valid endpoint,",
      "the command stops with an error naming the home. It never falls back to the default address or the login user's legacy",
      "record. An older remote rig that ignores this setting can still fall back as before. Commands that need no daemon,",
      "such as rig auth list, run without one.",
    ]) expect(text).toContain(line);
    // The help no longer says a home with no daemon stops every command.
    expect(text).not.toContain("records no daemon stops the command");
  });

  it.each([
    { label: "an http entry", add: { id: "h2", transport: "http", url: "http://b:7533" } },
    { label: "a pull receiver", add: { id: "p2", queue_delivery: "pull" } },
  ])("edit refuses an installation setting on $label and leaves the file as it was", async ({ add }) => {
    expect(addHostEntry(add).ok).toBe(true);
    const before = fs.readFileSync(registryFile(), "utf8");
    for (const flag of ["--remote-home", "--remote-cli"]) {
      const refused = await capture(["edit", add.id, flag, "/srv/openrig-2/x"]);
      expect(refused.exitCode, flag).toBe(1);
      expect(refused.err.join("\n"), flag).toMatch(/remote_(home|cli)/);
    }
    const refused = await capture(["edit", add.id, "--remote-url", installation.remote_url]);
    expect(refused.exitCode).toBe(1);
    expect(refused.err.join("\n")).toContain("remote_url");
    expect(fs.readFileSync(registryFile(), "utf8")).toBe(before);
  });
});

describe("what a remote installation leaves unchanged", () => {
  // Raw copies run rsync or sftp against the entry's target and user only: no remote CLI, home or daemon is involved.
  it("rig file builds the same rsync and sftp command for an entry with or without an installation", () => {
    const plain = { id: "b2", transport: "ssh" as const, target: "ops@b.lan" };
    const withInstallation = { ...plain, remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" };
    const plan = (host: typeof plain) => {
      const planned = planFileCopy("./notes.txt", "b2:/srv/drop/notes.txt", { registryLoader: () => ({ ok: true, registry: { hosts: [host] } }) });
      if (!planned.ok) throw new Error(planned.error);
      return planned.plan;
    };
    expect(buildRsyncArgv(plan(withInstallation))).toEqual(buildRsyncArgv(plan(plain)));
    expect(buildSftpArgv(plan(withInstallation))).toEqual(buildSftpArgv(plan(plain)));
  });
});
