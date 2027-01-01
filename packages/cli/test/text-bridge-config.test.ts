// The text bridge's private config (warned about unless owner-only, listen loopback) and the `rig gateway text-bridge`
// commands' wiring: join-phrase prints and optionally saves a phrase; run refuses a bad config before listening.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgram } from "../src/index.js";
import { prepareTextBridge } from "../src/text-bridge/bridge.js";
import { loadBridgeConfig, parseBridgeConfig, redactNumbers } from "../src/text-bridge/config.js";
import { generateJoinPhrase } from "../src/text-bridge/command.js";
import { baseConfig, INBOUND_TOKEN, OUTBOUND_TOKEN, PAT_NUMBER, ROUTER_PASSWORD, writePrivate } from "./text-bridge-fakes.js";

const posixOnly = process.platform === "win32" ? it.skip : it;

describe("text bridge config", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "text-bridge-config-"));
    writePrivate(join(dir, "relay.env"), `OPENRIG_RELAY_OUTBOUND_TOKEN=${OUTBOUND_TOKEN}\nOPENRIG_RELAY_INBOUND_TOKEN=${INBOUND_TOKEN}\n`);
    writePrivate(join(dir, "router-password"), `${ROUTER_PASSWORD}\n`);
  });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

  const writeConfig = (over: Record<string, unknown> = {}, mode = 0o600) => {
    const path = join(dir, "bridge.json");
    writePrivate(path, JSON.stringify(baseConfig(dir, "http://127.0.0.1:1", "http://127.0.0.1:7433", over)), mode);
    return path;
  };

  it("loads an owner-only config, with no warning", () => {
    const res = loadBridgeConfig(writeConfig());
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.config).toMatchObject({ listen: { host: "127.0.0.1", port: 0 }, people: { "pat-phone": PAT_NUMBER }, join: null });
      expect(res.warnings).toEqual([]);
    }
  });

  // Warned about, never refused, as the daemon treats its relay secrets file: on a machine one person uses there's nobody
  // else to keep out, and a refused start would only stop that person's texts.
  posixOnly("loads a config that group or others can read, with a warning that says how to fix it", () => {
    const res = loadBridgeConfig(writeConfig({}, 0o644));
    // Failure: { ok: false }, the bridge refusing to start over the file's mode.
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.warnings).toEqual([expect.stringMatching(/mode 0644.*chmod 600/)]);
  });

  posixOnly("prepareTextBridge starts with files others can read, and warns about each", () => {
    writePrivate(join(dir, "router-password"), ROUTER_PASSWORD, 0o640);
    const res = prepareTextBridge(writeConfig({}, 0o644));
    // Failure: a refusal over the config's or the password file's mode.
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.warnings).toEqual(expect.arrayContaining([expect.stringMatching(/^config file .* mode 0644/), expect.stringMatching(/^password file .* mode 0640/)]));
      expect(res.warnings.join("\n")).not.toContain(ROUTER_PASSWORD);
    }
  });

  it("still refuses a config or password file it can't read", () => {
    expect(loadBridgeConfig(join(dir, "missing.json"))).toMatchObject({ ok: false, error: expect.stringMatching(/config file .* can't be read \(ENOENT\)/) });
    const res = prepareTextBridge(writeConfig({ backend: { kind: "glinet", url: "http://127.0.0.1:1", username: "root", passwordFile: join(dir, "no-password"), bus: "1-1.2" } }));
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/password file .* can't be read \(ENOENT\)/) });
  });

  it("refuses a listen host that isn't loopback, and a daemon URL that isn't loopback", () => {
    expect(loadBridgeConfig(writeConfig({ listen: { host: "0.0.0.0", port: 8765 } }))).toMatchObject({ ok: false, error: expect.stringMatching(/listen.host must be loopback/) });
    expect(loadBridgeConfig(writeConfig({ daemonUrl: "http://192.0.2.10:7433" }))).toMatchObject({ ok: false, error: expect.stringMatching(/daemonUrl must be an http URL on loopback/) });
    for (const host of ["127.0.0.1", "::1", "localhost"]) expect(loadBridgeConfig(writeConfig({ listen: { host, port: 0 } })).ok).toBe(true);
  });

  it("refuses two aliases for one number without echoing the number", () => {
    const res = parseBridgeConfig(baseConfig(dir, "http://127.0.0.1:1", "http://127.0.0.1:7433", { people: { "pat-phone": PAT_NUMBER, "pat-2": "+1 555 0100" } }));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toContain("'pat-phone' and 'pat-2' have the same phone number");
      expect(res.error).not.toContain("5550100");
    }
  });

  it("refuses a config that isn't valid JSON without quoting it, so no phone number reaches the terminal or the log", () => {
    const path = join(dir, "bridge.json");
    writePrivate(path, `{"people":{"pat-phone":${PAT_NUMBER}}}`);
    const res = loadBridgeConfig(path);
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error).toMatch(/is not valid JSON/);
      // Failure: the parser's message, which quotes the text around the error, number included.
      expect(res.error).not.toContain("5550100");
    }
  });

  it("redacts number-like text to its last two digits", () => {
    expect(redactNumbers(`send to ${PAT_NUMBER} failed`)).toBe("send to <number ending 00> failed");
  });
});

describe("rig gateway text-bridge", () => {
  let dir: string;
  let logs: string[];
  let errors: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "text-bridge-cli-"));
    writePrivate(join(dir, "relay.env"), `OPENRIG_RELAY_OUTBOUND_TOKEN=${OUTBOUND_TOKEN}\nOPENRIG_RELAY_INBOUND_TOKEN=${INBOUND_TOKEN}\n`);
    writePrivate(join(dir, "router-password"), `${ROUTER_PASSWORD}\n`);
    process.exitCode = undefined;
    logs = []; errors = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => { logs.push(args.join(" ")); });
    vi.spyOn(console, "error").mockImplementation((...args: unknown[]) => { errors.push(args.join(" ")); });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
    process.exitCode = undefined;
  });

  const run = async (...args: string[]) => {
    const p = createProgram(); p.exitOverride();
    await p.parseAsync(["node", "rig", "gateway", "text-bridge", ...args]);
  };

  it("generateJoinPhrase gives 'openrig join' and 4 to 6 digits with no leading zero", () => {
    for (let i = 0; i < 50; i++) expect(generateJoinPhrase()).toMatch(/^openrig join [1-9]\d{3}$/);
    expect(generateJoinPhrase(6)).toMatch(/^openrig join [1-9]\d{5}$/);
    expect(() => generateJoinPhrase(3)).toThrow(/4, 5 or 6/);
  });

  it("join-phrase prints a fresh phrase", async () => {
    await run("join-phrase");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^openrig join \d{4}$/);
    expect(process.exitCode).toBeUndefined();
  });

  it("join-phrase --config --alias saves the phrase in the config and keeps the file 0600", async () => {
    const path = join(dir, "bridge.json");
    writePrivate(path, JSON.stringify(baseConfig(dir, "http://127.0.0.1:1", "http://127.0.0.1:7433", { extraField: "kept" })));
    await run("join-phrase", "--config", path, "--alias", "pat-phone", "--digits", "6", "--json");
    const out = JSON.parse(logs[0]!) as { phrase: string };
    expect(out.phrase).toMatch(/^openrig join \d{6}$/);
    const saved = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    expect(saved.join).toEqual({ alias: "pat-phone", phrase: out.phrase });
    expect(saved.extraField).toBe("kept");
    if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("run refuses a config it can't use, before listening", async () => {
    const path = join(dir, "bridge.json");
    writePrivate(path, JSON.stringify(baseConfig(dir, "http://127.0.0.1:1", "http://127.0.0.1:7433", { listen: { host: "0.0.0.0", port: 8765 } })));
    await run("run", "--config", path);
    expect(errors.join("\n")).toMatch(/^refused: listen.host must be loopback/);
    expect(process.exitCode).toBe(1);
  });

  posixOnly("join-phrase --config saves into a config others can read and warns about it", async () => {
    const path = join(dir, "bridge.json");
    writePrivate(path, JSON.stringify(baseConfig(dir, "http://127.0.0.1:1", "http://127.0.0.1:7433")), 0o644);
    await run("join-phrase", "--config", path, "--alias", "pat-phone");
    // Failure: "refused:", and no phrase saved.
    expect(process.exitCode).toBeUndefined();
    expect((JSON.parse(readFileSync(path, "utf8")) as { join: { phrase: string } }).join.phrase).toBe(logs[0]);
    expect(errors.join("\n")).toMatch(/^warning: config file .* mode 0/);
  });
});
