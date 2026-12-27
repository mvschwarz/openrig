// The settings view shows what a person needs to understand a machine's settings:
// - a list a host entry holds (its typing_off list of sessions) as its items, each checked like a single value,
//   never "withheld" only because it is a list;
// - which settings a profile that manages this machine sets (profile-managed.json), so a page can show them read only;
// - and the settings.changed record names the person a Studio says made the change (a claim).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { settingsBrowser } from "../src/domain/user-settings/settings-browser.js";
import { configRoutes } from "../src/routes/config.js";
import { EventBus } from "../src/domain/event-bus.js";
import { createDb } from "../src/db/connection.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";

let home: string, store: SettingsStore;
const read = () => settingsBrowser(store, null, home);
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "settings-lists-"));
  store = new SettingsStore(join(home, "config.json"));
  for (const key of Object.keys(process.env).filter((k) => /^(OPENRIG_|RIGGED_|SLACK_)/.test(k))) vi.stubEnv(key, "");
  vi.stubEnv("OPENRIG_HOME", home);
  vi.stubEnv("OPENRIG_WORKSPACE_ROOT", join(home, "workspace"));
});
afterEach(() => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); });

describe("a host entry's list", () => {
  // typing_off is read for a machine reached over http (or one that dials in); the registry takes any non-empty text items.
  const far = (typing_off: unknown) => writeFileSync(join(home, "hosts.yaml"),
    stringify({ hosts: [{ id: "far", transport: "http", url: "https://far.example", typing_off }] }));
  const listOf = (result: ReturnType<typeof read>) => result.entries.find((x) => x.group === "hosts" && x.key.endsWith(".typing_off"));

  it("shows a typing_off list as its sessions, not withheld", () => {
    far(["desk@ops", "admin@ops"]);
    expect(listOf(read())).toMatchObject({ visibility: "shown", value: "desk@ops, admin@ops", reason: null });
  });

  it("withholds the whole list when any item is unsafe, and shows none of its items", () => {
    far(["desk@ops", "token=fixture-private-value"]);
    const result = read();
    expect(listOf(result)).toMatchObject({ visibility: "withheld", value: null });
    expect(JSON.stringify(result)).not.toMatch(/fixture-private-value|desk@ops/);
  });

  // A guard: the registry refuses a list of anything but text, so nothing from it shows.
  it("shows nothing from a list of anything but text", () => {
    far([{ nested: "fixture-object" }]);
    const result = read();
    expect(result.sources.find((s) => s.id === "hosts")?.state).toBe("malformed");
    expect(JSON.stringify(result)).not.toContain("fixture-object");
  });
});

describe("who can reach this computer", () => {
  // Studio offers Change on these two lists. Once set, the view must still show them, so the person can see and change what they set: a list
  // Core itself would accept, each entry an origin or a host name alone, is shown; one it wouldn't, or any entry carrying a user, a path, a
  // query or a fragment under any scheme, is withheld.
  // (Before: after one change, daemon.allowed_origins read "Unreviewed string value withheld." with no way to change it back.)
  const set = (daemon: Record<string, string>) => writeFileSync(join(home, "config.json"), JSON.stringify({ daemon }));
  const entry = (key: string) => read().entries.find((x) => x.key === key);

  it("shows the origins and host names a person set", () => {
    set({ allowedOrigins: "https://studio.example, http://127.0.0.1:44989", allowedHosts: "studio.example,127.0.0.1" });
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "shown", value: "https://studio.example, http://127.0.0.1:44989", reason: null });
    expect(entry("daemon.allowed_hosts")).toMatchObject({ visibility: "shown", value: "studio.example,127.0.0.1", reason: null });
    expect(entry("daemon.allowed_origins")?.writeRoute).toBe(true);
  });

  it("withholds a list Core wouldn't use, and credential-bearing text (the environment's value, which the file can't hold)", () => {
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "https://studio.example/some/path");
    vi.stubEnv("OPENRIG_ALLOWED_HOSTS", "studio.example:8443");
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "withheld", value: null });
    expect(entry("daemon.allowed_hosts")).toMatchObject({ visibility: "withheld", value: null });
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "https://user:pw@studio.example");
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "withheld", value: null });
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "https://studio.example");
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "shown", value: "https://studio.example", source: "env" });
  });

  it("withholds an entry under any other scheme that carries a user, a path, a query or a fragment; an origin alone under it shows", () => {
    for (const v of ["custom://fixture-user:fixture-pass@studio.example", "custom://studio.example/fixture-opaque", "custom://studio.example?fixture-q=1",
      "https://studio.example, custom://studio.example#fixture-frag"]) {
      vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", v);
      const result = read();
      expect(result.entries.find((x) => x.key === "daemon.allowed_origins"), v).toMatchObject({ visibility: "withheld", value: null });
      expect(JSON.stringify(result)).not.toMatch(/fixture-(user|pass|opaque|q|frag)/);
    }
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "chrome-extension://abcdefghijklmnop, custom://studio.example:8443");
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "shown", value: "chrome-extension://abcdefghijklmnop, custom://studio.example:8443" });
  });

  it("shows an IPv6 origin Core accepts, alone or in a list, and still withholds one carrying more", () => {
    for (const v of ["http://[::1]:44989", "https://studio.example, http://[::1]:44989, ::1", "[::1], http://[fe80::1]"]) {
      vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", v);
      expect(entry("daemon.allowed_origins"), v).toMatchObject({ visibility: "shown", value: v });
    }
    // A path URL parsing would normalise away (dot segments) is still a path in the text shown: withheld too.
    for (const v of ["http://fixture-user@[::1]:44989", "http://[::1]:44989/fixture-opaque", "custom://[::1]?fixture-q=1",
      "custom://studio.example/fixture-private/..", "https://studio.example/fixture-private/../", "custom://studio.example/./"]) {
      vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", v);
      const result = read();
      expect(result.entries.find((x) => x.key === "daemon.allowed_origins"), v).toMatchObject({ visibility: "withheld", value: null });
      expect(JSON.stringify(result)).not.toMatch(/fixture-(user|opaque|q|private)/);
    }
  });
});

describe("settings a profile manages", () => {
  const managed = (body: unknown) => writeFileSync(join(home, "profile-managed.json"), typeof body === "string" ? body : JSON.stringify(body));

  it("marks each setting the profile lists with its profile and reason, and only those", () => {
    managed({ profile: "team-box", source: "/etc/team-box", keys: [
      { key: "daemon.allowed_hosts", reason: "The profile decides which addresses reach this machine." }] });
    const result = read();
    expect(result.entries.find((e) => e.key === "daemon.allowed_hosts")).toMatchObject({
      managed: { profile: "team-box", reason: "The profile decides which addresses reach this machine." } });
    expect(result.entries.filter((e) => "managed" in e).map((e) => e.key)).toEqual(["daemon.allowed_hosts"]);
    expect(result.sources.find((s) => s.id === "profile")).toMatchObject({ state: "available" });
  });

  it("marks nothing without the file, and lists no profile (no profile is the ordinary case)", () => {
    const result = read();
    expect(result.entries.some((e) => "managed" in e)).toBe(false);
    expect(result.sources.some((s) => s.id === "profile")).toBe(false);
  });

  it("marks nothing from a file it can't read as a profile, and says so", () => {
    managed("{ not json");
    let result = read();
    expect(result.entries.some((e) => "managed" in e)).toBe(false);
    expect(result.sources.find((s) => s.id === "profile")?.state).toBe("malformed");
    managed({ profile: "team-box", keys: "daemon.allowed_hosts" });
    result = read();
    expect(result.entries.some((e) => "managed" in e)).toBe(false);
    expect(result.sources.find((s) => s.id === "profile")?.state).toBe("malformed");
  });

  it("never shows an unsafe profile name or reason", () => {
    managed({ profile: "team-box", keys: [{ key: "daemon.allowed_hosts", reason: "password=fixture-private-value" }] });
    const result = read();
    expect(JSON.stringify(result)).not.toContain("fixture-private-value");
    expect(result.entries.find((e) => e.key === "daemon.allowed_hosts")).toMatchObject({ managed: { profile: "team-box", reason: null } });
  });
});

describe("who changed a setting", () => {
  function build() {
    const db = createDb(":memory:");
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    const seen: Array<Record<string, unknown>> = [];
    bus.subscribe((event) => { seen.push(event as unknown as Record<string, unknown>); });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("eventBus" as never, bus); c.set("settingsStore" as never, store); await next(); });
    app.route("/api/config", configRoutes({ home }));
    const post = (key: string, value: string, by?: string) => app.request(`/api/config/${key}`, { method: "POST",
      headers: { "Content-Type": "application/json", ...(by === undefined ? {} : { "x-openrig-by": by }) }, body: JSON.stringify({ value }) });
    const del = (key: string, by?: string) => app.request(`/api/config/${key}`, { method: "DELETE", headers: by === undefined ? {} : { "x-openrig-by": by } });
    return { post, del, changes: () => seen.filter((e) => e.type === "settings.changed"), close: () => db.close() };
  }

  it("records the person a Studio names for a set and a reset", async () => {
    const f = build();
    try {
      expect((await f.post("files.allowlist", "workspace:/tmp/ws", JSON.stringify({ person: "alex" }))).status).toBe(200);
      expect((await f.del("files.allowlist", JSON.stringify({ email: "sam@example.test" }))).status).toBe(200);
      expect(f.changes()).toMatchObject([{ key: "files.allowlist", action: "set", by: "alex" }, { key: "files.allowlist", action: "reset", by: "sam@example.test" }]);
    } finally { f.close(); }
  });

  it("names nobody without the header, or with one that isn't a person", async () => {
    const f = build();
    try {
      await f.post("files.allowlist", "workspace:/tmp/ws");
      await f.post("files.allowlist", "workspace:/tmp/ws2", JSON.stringify({ person: "alex", email: "x@example.test" }));
      await f.post("files.allowlist", "workspace:/tmp/ws3", "not json");
      expect(f.changes()).toHaveLength(3);
      for (const e of f.changes()) expect(e).not.toHaveProperty("by");
    } finally { f.close(); }
  });
});
