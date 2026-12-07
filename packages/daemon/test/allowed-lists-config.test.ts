// The browser boundary's two allowlists as saved settings: daemon.allowed_hosts and daemon.allowed_origins. They hold what
// OPENRIG_ALLOWED_HOSTS / OPENRIG_ALLOWED_ORIGINS hold, in the same comma format; an entry the boundary's parsers would drop is refused
// when it is saved; the daemon reads them once as it starts, and the environment variable wins whenever it is set, even to "".
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsStore, allowedListProblem } from "../src/domain/user-settings/settings-store.js";
import { allowedListProblem as cliProblem } from "../../cli/src/config-store.js";
import { bootAllowList } from "../src/server.js";
import { parseOrigin } from "../src/middleware/browser-boundary.js";

const ENVS = ["OPENRIG_ALLOWED_HOSTS", "OPENRIG_ALLOWED_ORIGINS"] as const;
describe("daemon.allowed_hosts / daemon.allowed_origins", () => {
  let dir: string; let saved: Record<string, string | undefined>;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "allowed-lists-")); saved = Object.fromEntries(ENVS.map((k) => [k, process.env[k]])); for (const k of ENVS) delete process.env[k]; });
  afterEach(() => { rmSync(dir, { recursive: true, force: true }); for (const k of ENVS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  it("default empty; saved in the boundary's comma format; a host with a port, an origin with a path or a space is refused, naming it", () => {
    const store = new SettingsStore(join(dir, "config.json"));
    expect(store.resolveOne("daemon.allowed_hosts")).toMatchObject({ value: "", source: "default" });
    store.set("daemon.allowed_hosts", "me.example.ts.net, 100.64.0.5");
    store.set("daemon.allowed_origins", "https://me.example.ts.net,https://me.example.ts.net:8443, other.example");
    expect(store.resolveOne("daemon.allowed_hosts")).toMatchObject({ value: "me.example.ts.net, 100.64.0.5", source: "file" });
    expect(() => store.set("daemon.allowed_hosts", "me.example.ts.net:8443")).toThrow(/"me\.example\.ts\.net:8443" isn't a host name/);
    expect(() => store.set("daemon.allowed_origins", "https://me.example.ts.net/app")).toThrow(/must be an origin alone/);
    expect(() => store.set("daemon.allowed_origins", "https:///me.example.ts.net")).toThrow(/isn't an origin as written/);
    expect(() => store.set("daemon.allowed_hosts", "a b")).toThrow(/space or a control character/);
    store.set("daemon.allowed_hosts", "");
    expect(store.resolveOne("daemon.allowed_hosts").value).toBe("");
  });

  it("the CLI and daemon twins judge the same values the same way", () => {
    const cases: Array<["daemon.allowed_hosts" | "daemon.allowed_origins", string]> = [
      ["daemon.allowed_hosts", "me.ts.net"], ["daemon.allowed_hosts", "me.ts.net:8443"], ["daemon.allowed_hosts", "::1"], ["daemon.allowed_hosts", "https://x.y"],
      ["daemon.allowed_origins", "https://me.ts.net"], ["daemon.allowed_origins", "https://me.ts.net:8443/"], ["daemon.allowed_origins", "https://me.ts.net/x"],
      ["daemon.allowed_origins", "app://local"], ["daemon.allowed_origins", "bare.example"], ["daemon.allowed_origins", "https://u:p@x.y"], ["daemon.allowed_origins", ""],
      ["daemon.allowed_origins", "https:///me.ts.net"], ["daemon.allowed_origins", "http:////me.ts.net/"],
    ];
    for (const [k, v] of cases) expect(cliProblem(k, v)).toBe(allowedListProblem(k, v));
  });

  it("an http(s) origin the setting accepts is one the boundary keeps (it reads the entry as written, not as URL parsing repairs it)", () => {
    const kept = (v: string) => parseOrigin(v.replace(/\/$/, "")).kind === "ok";
    for (const v of ["https://me.ts.net", "https://me.ts.net/", "https://me.ts.net:8443", "http://100.64.0.5:7433", "https:///me.ts.net",
      "https:////me.ts.net", "http:/me.ts.net", "https://me.ts.net/x"]) {
      if (allowedListProblem("daemon.allowed_origins", v) === null) expect(kept(v), v).toBe(true);
    }
    expect(allowedListProblem("daemon.allowed_origins", "https://me.ts.net/")).toBeNull();
  });

  it("read once at start: the environment variable whenever set (even empty), else the saved setting", () => {
    const store = new SettingsStore(join(dir, "config.json"));
    store.set("daemon.allowed_hosts", "me.ts.net");
    expect(bootAllowList("OPENRIG_ALLOWED_HOSTS", "daemon.allowed_hosts", store)).toBe("me.ts.net");
    process.env.OPENRIG_ALLOWED_HOSTS = "env.ts.net";
    expect(bootAllowList("OPENRIG_ALLOWED_HOSTS", "daemon.allowed_hosts", store)).toBe("env.ts.net");
    process.env.OPENRIG_ALLOWED_HOSTS = "";
    expect(bootAllowList("OPENRIG_ALLOWED_HOSTS", "daemon.allowed_hosts", store)).toBe("", "an explicit empty clears the saved list");
    delete process.env.OPENRIG_ALLOWED_HOSTS;
    expect(bootAllowList("OPENRIG_ALLOWED_ORIGINS", "daemon.allowed_origins", store)).toBeUndefined();
    expect(bootAllowList("OPENRIG_ALLOWED_HOSTS", "daemon.allowed_hosts", undefined)).toBeUndefined();
  });
});
