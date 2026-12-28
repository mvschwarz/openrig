import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadConfig, saveConfig, configFileExists, staticReadiness, DEFAULT_CONFIG } from "../src/domain/gateway/slack/config.js";
import { parseEnvFile, resolveSecret, checkEnvFilePermissions, type SecretFsOps } from "../src/domain/gateway/slack/secrets.js";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

describe("Slice-11 config — first-class + honest unconfigured (item 5)", () => {
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "slice11-cfg-"));
  });
  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true });
  });

  it("retains the complete Slack file after a partial data-write failure", () => {
    const file=saveConfig({...DEFAULT_CONFIG,channel:"C_OLD"},home), before=fs.readFileSync(file,"utf8");
    const write=fs.writeFileSync.bind(fs);
    const fault=vi.spyOn(fs,"writeFileSync").mockImplementation((target,data,options)=>{
      write(target,String(data).slice(0,5),options);
      throw Object.assign(new Error("disk full"),{code:"ENOSPC"});
    });
    try { expect(()=>saveConfig({...DEFAULT_CONFIG,channel:"C_NEW"},home)).toThrow("disk full"); }
    finally { fault.mockRestore(); }
    expect(fs.readFileSync(file,"utf8")).toBe(before);
    expect(loadConfig(home,{strict:true}).channel).toBe("C_OLD");
    expect(fs.readdirSync(home)).toEqual(["slack-connector.json"]);
  });

  it("saves a writable Slack mount when creating its sibling reports EROFS", () => {
    const file = saveConfig({ ...DEFAULT_CONFIG, channel: "C_OLD" }, home), open = fs.openSync.bind(fs);
    let injected = false;
    const fault = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
      if (String(target).startsWith(`${file}.tmp-`)) { injected = true; throw Object.assign(new Error("read-only filesystem"), { code: "EROFS" }); }
      return open(target, flags, mode);
    });
    try { saveConfig({ ...DEFAULT_CONFIG, channel: "C_NEW" }, home); } finally { fault.mockRestore(); }
    expect(injected).toBe(true);
    expect(loadConfig(home, { strict: true }).channel).toBe("C_NEW");
    expect(fs.readdirSync(home)).toEqual(["slack-connector.json"]);
  });

  it("does not fall back onto the old file after a staged data write reports EROFS", () => {
    const file = saveConfig({ ...DEFAULT_CONFIG, channel: "C_OLD" }, home), before = fs.readFileSync(file, "utf8");
    const write = fs.writeFileSync.bind(fs);
    const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((target, data, options) => {
      write(target, String(data).slice(0, 5), options);
      throw Object.assign(new Error("staged write failed"), { code: "EROFS" });
    });
    try { expect(() => saveConfig({ ...DEFAULT_CONFIG, channel: "C_NEW" }, home)).toThrow("staged write failed"); }
    finally { fault.mockRestore(); }
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readdirSync(home)).toEqual(["slack-connector.json"]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("saves a writable Slack file when its folder cannot create or replace files", () => {
    const file=saveConfig({...DEFAULT_CONFIG,channel:"C_OLD"},home);
    fs.chmodSync(file,0o600);fs.chmodSync(home,0o500);
    try {
      expect(()=>saveConfig({...DEFAULT_CONFIG,channel:"C_NEW"},home)).not.toThrow();
      expect(loadConfig(home,{strict:true}).channel).toBe("C_NEW");
      expect(fs.statSync(file).mode&0o777).toBe(0o600);
    } finally { fs.chmodSync(home,0o700); }
  });

  it.skipIf(process.platform === "win32")("follows a Slack file link and preserves its owner and permissions", () => {
    const target=path.join(home,"target.json"),file=path.join(home,"slack-connector.json");
    fs.writeFileSync(target,"{}");fs.chmodSync(target,0o640);fs.symlinkSync(target,file);
    const before=fs.statSync(target);
    saveConfig({...DEFAULT_CONFIG,channel:"C_LINK"},home);
    const after=fs.statSync(target);
    expect(fs.lstatSync(file).isSymbolicLink()).toBe(true);
    expect(after.mode&0o777).toBe(0o640);
    expect([after.uid,after.gid]).toEqual([before.uid,before.gid]);
    expect(JSON.parse(fs.readFileSync(target,"utf8")).channel).toBe("C_LINK");
  });

  it("keeps human-row previews off by default and accepts an explicit choice", () => {
    expect(staticReadiness(loadConfig(home), true, true).find(r => r.label === "human-row previews")?.detail).toBe("off");
    saveConfig({ ...DEFAULT_CONFIG, unfurl: "on" }, home);
    expect(loadConfig(home).unfurl).toBe("on");
    expect(staticReadiness(loadConfig(home), true, true).find(r => r.label === "human-row previews")?.detail).toBe("on");
    expect(() => saveConfig({ ...DEFAULT_CONFIG, unfurl: "bad" } as never, home)).toThrow(/unfurl must be on or off/);
    expect(loadConfig(home).unfurl).toBe("on");
  });

  it("loadConfig returns defaults when absent (no throw); inbound-dest first-class default", () => {
    expect(configFileExists(home)).toBe(false);
    const cfg = loadConfig(home);
    expect(cfg.enabled).toBe(false);
    // Unchosen: the host's default receiving agent, resolved when the connector starts.
    expect(cfg.inboundDestination).toBe("default-receiver");
    expect(cfg).not.toHaveProperty("alertTag");
  });

  it("save + reload round-trips; inbound destination is overridable (T1075)", () => {
    const p = saveConfig({ ...DEFAULT_CONFIG, inboundDestination: "ops-desk@kernel", channel: "C123", enabled: true }, home);
    expect(fs.existsSync(p)).toBe(true);
    const cfg = loadConfig(home);
    expect(cfg.inboundDestination).toBe("ops-desk@kernel");
    expect(cfg.channel).toBe("C123");
    expect(cfg.enabled).toBe(true);
    // config file carries NO secret values (only refs) — item 10
    const raw = fs.readFileSync(p, "utf8");
    expect(raw).not.toMatch(/xox[bp]-|xapp-|hooks\.slack\.com/);
  });

  it("#192: a config without channelMap loads and saves byte-identically (no new key, no new readiness row)", () => {
    const authored = { ...DEFAULT_CONFIG, channel: "C0DEFAULT", enabled: true };
    const p = saveConfig(authored, home);
    const bytes = fs.readFileSync(p, "utf8");
    expect(bytes).not.toContain("channelMap");
    expect(loadConfig(home)).not.toHaveProperty("channelMap");
    saveConfig(loadConfig(home), home);
    expect(fs.readFileSync(p, "utf8")).toBe(bytes);
    expect(staticReadiness(loadConfig(home), true, true).map((r) => r.label)).not.toContain("channel-map");
  });

  it("#192: channelMap round-trips through save and load and adds one readiness row", () => {
    const channelMap = [{ match: "my-rig", channel: "C0EXAMPLE1" }, { match: "pr@my-rig", channel: "C0EXAMPLE1" }];
    saveConfig({ ...DEFAULT_CONFIG, channel: "C0DEFAULT", channelMap }, home);
    const cfg = loadConfig(home);
    expect(cfg.channelMap).toEqual(channelMap);
    expect(staticReadiness(cfg, true, true).find((r) => r.label === "channel-map"))
      .toEqual({ ok: true, label: "channel-map", detail: "2 entries over 1 channel(s); `rig slack verify` checks membership in each" });
  });

  it("#192: an invalid channelMap is refused on save (nothing written) and on load", () => {
    const bad = { ...DEFAULT_CONFIG, channel: "C0DEFAULT", channelMap: [{ match: "my-rig", channel: "C1" }, { match: "my-rig", channel: "C2" }] };
    expect(() => saveConfig(bad, home)).toThrow(/two entries for 'my-rig'/);
    expect(configFileExists(home)).toBe(false);
    fs.writeFileSync(path.join(home, "slack-connector.json"), JSON.stringify(bad));
    expect(() => loadConfig(home)).toThrow(/two entries for 'my-rig'/);
  });

  it("#192: an entry field from a newer OpenRig loads (ignored, reported loudly) but is never saved", () => {
    const newer = { ...DEFAULT_CONFIG, enabled: true, channel: "C0DEFAULT", channelMap: [{ match: "my-rig", channel: "C0EXAMPLE1", policy: "mention-only" }] };
    fs.writeFileSync(path.join(home, "slack-connector.json"), JSON.stringify(newer));
    const cfg = loadConfig(home); // a downgrade keeps the connector loading
    expect(cfg.channelMap?.[0]?.channel).toBe("C0EXAMPLE1");
    const row = staticReadiness(cfg, true, true).find((r) => r.label === "channel-map")!;
    expect(row.ok).toBe(false);
    expect(row.detail).toContain("IGNORED unsupported field(s) channelMap[0].policy");
    const before = fs.readFileSync(path.join(home, "slack-connector.json"), "utf8");
    expect(() => saveConfig(cfg, home)).toThrow(/channelMap\[0\] \('my-rig'\) has unsupported field\(s\) policy: slack-connector\.json was written by a newer OpenRig version\. Upgrade OpenRig, or edit the file by hand/);
    expect(fs.readFileSync(path.join(home, "slack-connector.json"), "utf8")).toBe(before); // nothing lost
  });

  it("staticReadiness honestly reports what's missing without throwing (S10: bot+channel gate outbound; webhook retired)", () => {
    const cfg = loadConfig(home);
    const r = staticReadiness(cfg, /*bot*/ false, /*app*/ false);
    const byLabel = Object.fromEntries(r.map((x) => [x.label, x.ok]));
    expect(byLabel["bot-token"]).toBe(false);
    expect(byLabel["app-token (Socket Mode)"]).toBe(false);
    expect(byLabel["enabled"]).toBe(false);
    expect(byLabel["outbound-webhook"]).toBeUndefined(); // the webhook row retired with the relay
    // when secrets resolve, those flip
    const r2 = staticReadiness({ ...cfg, channel: "C1", enabled: true }, true, true);
    const by2 = Object.fromEntries(r2.map((x) => [x.label, x.ok]));
    expect(by2["bot-token"] && by2["app-token (Socket Mode)"] && by2["channel"] && by2["enabled"]).toBe(true);
  });
});

describe("Slice-11 secrets — resolution + hygiene (item 7 + 10)", () => {
  it("parseEnvFile parses KEY=VALUE, trims quotes, ignores comments/blanks", () => {
    const m = parseEnvFile('# c\nSLACK_WEBHOOK_URL="https://x"\n\nSLACK_APP_TOKEN=xapp-1\nbad line\n');
    expect(m.SLACK_WEBHOOK_URL).toBe("https://x");
    expect(m.SLACK_APP_TOKEN).toBe("xapp-1");
    expect(Object.keys(m)).toHaveLength(2);
  });

  it("resolveSecret: env var wins; env-file fallback; null when unset", () => {
    const fsops: SecretFsOps = { readFileSync: () => "SLACK_WEBHOOK_URL=https://from-file", statMode: () => 0o600 };
    // env var precedence
    expect(resolveSecret("SLACK_WEBHOOK_URL", { env: { SLACK_WEBHOOK_URL: "https://from-env" }, envFile: "/x", fsops })).toBe("https://from-env");
    // env-file fallback
    expect(resolveSecret("SLACK_WEBHOOK_URL", { env: {}, envFile: "/x", fsops })).toBe("https://from-file");
    // B4: the NORMAL OPENRIG_SLACK_* alias (OPENRIG_ + name) resolves
    expect(resolveSecret("SLACK_APP_TOKEN", { env: { OPENRIG_SLACK_APP_TOKEN: "xapp-EXAMPLE-fake" } })).toBe("xapp-EXAMPLE-fake");
    expect(resolveSecret("SLACK_WEBHOOK_URL", { env: { OPENRIG_SLACK_WEBHOOK_URL: "https://from-alias" } })).toBe("https://from-alias");
    // B4 regression pin: the DOUBLED OPENRIG_SLACK_SLACK_* form must NOT resolve
    expect(resolveSecret("SLACK_APP_TOKEN", { env: { OPENRIG_SLACK_SLACK_APP_TOKEN: "doubled-wrong" } })).toBeNull();
    // unresolved → null (honest)
    expect(resolveSecret("MISSING", { env: {} })).toBeNull();
  });

  it("checkEnvFilePermissions flags group/world-readable secret files (item 10)", () => {
    const strict: SecretFsOps = { readFileSync: () => "", statMode: () => 0o600 };
    const loose: SecretFsOps = { readFileSync: () => "", statMode: () => 0o644 };
    const absent: SecretFsOps = { readFileSync: () => "", statMode: () => null };
    expect(checkEnvFilePermissions("/s.env", strict)).toBeNull();
    expect(checkEnvFilePermissions("/s.env", loose)).toMatch(/0600/);
    expect(checkEnvFilePermissions("/s.env", absent)).toBeNull();
  });
});
