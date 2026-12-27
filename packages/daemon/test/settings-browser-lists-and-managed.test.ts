// The settings view shows what a person needs to understand a machine's settings:
// - a list a host entry holds (its typing_off list of sessions) as its items, each checked like a single value,
//   never "withheld" only because it is a list;
// - which settings a profile that manages this machine sets (profile-managed.json), so a page can show them read only;
// - and the settings.changed record names the person a Studio says made the change (a claim).

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** The config route over this test's store: save one allowed_origins value, and read what the file holds. */
function route() {
  const http = new Hono();
  http.use("*", async (c, next) => { c.set("settingsStore" as never, store as never); await next(); });
  http.route("/api/config", configRoutes({ home }));
  const save = (value: string) => http.request("/api/config/daemon.allowed_origins", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ value }) });
  const fileValue = () => (JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { daemon: { allowedOrigins: string } }).daemon.allowedOrigins;
  return { save, fileValue };
}

describe("who can reach this computer", () => {
  // Studio offers Change on these two lists. Each shows as its own configured text, never withheld, so the person can see and change what
  // they set (the page escapes it). Only a secret is masked: a password in an entry's user part, and a configured credential's value.
  const set = (daemon: Record<string, string>) => writeFileSync(join(home, "config.json"), JSON.stringify({ daemon }));
  const entry = (key: string) => read().entries.find((x) => x.key === key);

  it("shows each list as its own text, whatever its entries, with Change", () => {
    for (const v of ["https://studio.example, http://127.0.0.1:44989", "https://bücher.example", "http://[::1]:44989, [::1], http://[fe80::1]",
      "custom://studio.example/path/..", "chrome-extension://abcdefghijklmnop, custom://studio.example:8443"]) {
      set({ allowedOrigins: v });
      expect(entry("daemon.allowed_origins"), v).toMatchObject({ visibility: "shown", value: v, reason: null, writeRoute: true, source: "file" });
    }
    set({ allowedHosts: "studio.example,127.0.0.1" });
    expect(entry("daemon.allowed_hosts")).toMatchObject({ visibility: "shown", value: "studio.example,127.0.0.1", reason: null, writeRoute: true });
  });

  it("masks only a secret in the text: a password in an entry's user part; the rest shows", () => {
    set({ allowedOrigins: "https://studio.example, custom://fixture-user:fixture-pass@studio.example" });
    const e = entry("daemon.allowed_origins");
    expect(e).toMatchObject({ visibility: "shown", value: "https://studio.example, custom://fixture-user:•••@studio.example" });
    expect(JSON.stringify(read())).not.toContain("fixture-pass");
    // A password holding an "@": the user part ends at the authority's last "@", so all of it is masked.
    set({ allowedOrigins: "custom://fixture-user:prefix@fixture-pass@studio.example" });
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "shown", value: "custom://fixture-user:•••@studio.example" });
    expect(JSON.stringify(read())).not.toMatch(/fixture-pass|prefix@/);
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "https://studio.example");
    expect(entry("daemon.allowed_origins")).toMatchObject({ visibility: "shown", value: "https://studio.example", source: "env" });
  });

  // The mask is for display only: a change saved through the config route with a masked part unchanged keeps the stored password there
  // (the same scheme, user and host); one the person typed replaces it; a new entry is written as given.
  it("a save that leaves a masked password as shown keeps the stored one", async () => {
    const stored = "https://studio.example, custom://fixture-user:pre@fixture-pass@studio.example";
    set({ allowedOrigins: stored });
    const { save, fileValue } = route();
    const shown = entry("daemon.allowed_origins")!.value as string;
    expect((await save(shown)).status).toBe(200);
    expect(fileValue(), "saved unchanged").toBe(stored);
    expect((await save(`${shown}, https://other.example`)).status).toBe(200);
    expect(fileValue(), "another entry added").toBe(`${stored}, https://other.example`);
    expect((await save(shown.replace("https://studio.example", "https://changed.example"))).status).toBe(200);
    expect(fileValue(), "a different entry edited").toBe(stored.replace("https://studio.example", "https://changed.example"));
    expect((await save("custom://fixture-user:typed-new@studio.example")).status).toBe(200);
    expect(fileValue(), "a password the person typed").toBe("custom://fixture-user:typed-new@studio.example");
    expect((await save("custom://someone:•••@elsewhere.example")).status).toBe(200);
    expect(fileValue(), "no stored entry to restore from: written as given").toBe("custom://someone:•••@elsewhere.example");
  });

  // A password comes back only to an entry whose whole text is exactly what the view showed for one stored entry: two entries with the same
  // scheme, user and host each keep their own; identical ones are matched in order; anything else is saved as written.
  it("entries with the same scheme, user and host each keep their own password", async () => {
    const stored = "custom://fixture-user:first-pass@studio.example/one, custom://fixture-user:second-pass@studio.example/two";
    set({ allowedOrigins: stored });
    const { save, fileValue } = route();
    const shown = entry("daemon.allowed_origins")!.value as string;
    expect(shown).toBe("custom://fixture-user:•••@studio.example/one, custom://fixture-user:•••@studio.example/two");
    expect((await save(shown)).status).toBe(200);
    expect(fileValue(), "each its own").toBe(stored);
    expect((await save("custom://fixture-user:•••@studio.example/two, custom://fixture-user:•••@studio.example/one")).status).toBe(200);
    expect(fileValue(), "reordered: each still its own").toBe("custom://fixture-user:second-pass@studio.example/two, custom://fixture-user:first-pass@studio.example/one");
    const twins = "custom://fixture-user:a-pass@studio.example, custom://fixture-user:b-pass@studio.example";
    set({ allowedOrigins: twins });
    expect((await save(entry("daemon.allowed_origins")!.value as string)).status).toBe(200);
    expect(fileValue(), "identical displays: matched in order").toBe(twins);
    expect((await save("custom://fixture-user:•••@studio.example/three")).status).toBe(200);
    expect(fileValue(), "changed text: no exact match, saved as written").toBe("custom://fixture-user:•••@studio.example/three");
  });

  // The restore keys use the view's own transformation (a configured credential redacted, then the password masked): an entry left as shown
  // gets its stored text back even when another credential is redacted inside it.
  it("an entry shown with a configured credential redacted inside it keeps its stored text when saved as shown", async () => {
    vi.stubEnv("SLACK_BOT_TOKEN", "fixture-config-token");
    const stored = "custom://fixture-user:fixture-pass@studio.example/fixture-config-token, https://studio.example";
    set({ allowedOrigins: stored });
    const { save, fileValue } = route();
    const shown = entry("daemon.allowed_origins")!.value as string;
    expect(shown).toBe("custom://fixture-user:•••@studio.example/[redacted], https://studio.example");
    expect((await save(shown)).status).toBe(200);
    expect(fileValue(), "unchanged save: the stored entry, never the mask or the redaction").toBe(stored);
    expect((await save(`${shown}, https://other.example`)).status).toBe(200);
    expect(fileValue(), "another entry added beside it").toBe(`${stored}, https://other.example`);
    // A rejected save quotes the entry as the view shows it: the credential redacted too.
    const r = await save("custom://fixture-user:fixture-pass@studio.example/fixture-config-token bad");
    expect(r.status).toBe(400);
    const body = await r.text();
    expect(body).not.toMatch(/fixture-config-token|fixture-pass/);
    expect(body).toContain("custom://fixture-user:•••@studio.example/[redacted] bad");
  });

  // A save Core rejects says why, quoting the entry as the person sees it: never a stored password put back into it.
  it("a rejected save's error carries no stored password, and the stored value is unchanged", async () => {
    const stored = "custom://fixture-user:fixture-pass@studio.example";
    set({ allowedOrigins: stored });
    const { save, fileValue } = route();
    const r = await save("custom://fixture-user:•••@studio.example/bad path");
    expect(r.status).toBe(400);
    const body = await r.text();
    expect(body).not.toContain("fixture-pass");
    expect(body).toContain("custom://fixture-user:•••@studio.example/bad path");
    expect(body).toMatch(/has a space or a control character/);
    expect(fileValue()).toBe(stored);
    // A stored password the person's text repeats is masked in the error too.
    const again = await save("custom://fixture-user:fixture-pass@studio.example/bad path");
    expect(again.status).toBe(400);
    expect(await again.text()).not.toContain("fixture-pass");
  });
});

// CodeRabbit on #5651 (0d3885d50): a password in a malformed user part is masked whole (a space, "/", "?" or "#" before its "@" once ended
// the authority early and left it shown), and a masked entry is restored only from the file, never from an environment value.
describe("allowlist secrets in malformed entries and environment values", () => {
  const entry = (key: string) => read().entries.find((x) => x.key === key);
  it("masks the whole password when the user part holds a space, /, ? or #", async () => {
    for (const pass of ["fixture pass", "fixture/pass", "fixture?pass", "fixture#pass"]) {
      vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", `custom://fixture-user:${pass}@studio.example`);
      const e = entry("daemon.allowed_origins");
      expect(e?.value, pass).toBe("custom://fixture-user:•••@studio.example");
      expect(JSON.stringify(read()), pass).not.toContain(pass);
    }
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "");
    const { save } = route();
    const r = await save("custom://fixture-user:fixture pass@studio.example");
    expect(r.status).toBe(400);
    expect(await r.text()).not.toContain("fixture pass");
  });
  it("restores a masked entry only from the file, never copying an environment value into it", async () => {
    vi.stubEnv("OPENRIG_ALLOWED_ORIGINS", "custom://fixture-user:env-secret@studio.example");
    expect(entry("daemon.allowed_origins")).toMatchObject({ source: "env", value: "custom://fixture-user:•••@studio.example" });
    const { save, fileValue } = route();
    expect((await save("custom://fixture-user:•••@studio.example")).status).toBe(200);
    expect(fileValue()).not.toContain("env-secret");
    expect(fileValue()).toBe("custom://fixture-user:•••@studio.example");
  });
});

// CodeRabbit on #5651 (449481ba4d): the mask's scan is linear in the text's length (an unanchored scheme pattern retried at every letter of
// a long value with no "://", and a rejected save runs it on the caller's whole value), and a C1 control character shows as a space.
describe("allowlist display: linear scan, and C1 control characters", () => {
  it("masks a long value with no scheme in linear time, and still masks a password after it", async () => {
    const { maskAllowlist } = await import("../src/domain/user-settings/settings-browser.js");
    const long = "a".repeat(50_000);
    const t0 = performance.now();
    expect(maskAllowlist(long)).toBe(long);
    expect(performance.now() - t0, "no quadratic retry").toBeLessThan(500);
    expect(maskAllowlist(`${"a".repeat(10_000)}, 9custom://fixture-user:p w/d@studio.example`)).toBe(`${"a".repeat(10_000)}, 9custom://fixture-user:•••@studio.example`);
    // Any "://" masks its user part, whatever stands before it: Core's origin check accepts an entry by its "://", so a scheme that doesn't
    // start with a letter (or none at all) still hides its password (CodeRabbit on #5651, 61eb0fd617).
    expect(maskAllowlist("x-1://u:p@h, ://u:p@h, +://u:p@h, 1a://u:p@h")).toBe("x-1://u:•••@h, ://u:•••@h, +://u:•••@h, 1a://u:•••@h");
  });
  it("a long rejected value answers quickly through the route", async () => {
    const { save } = route();
    const t0 = performance.now();
    const r = await save("a".repeat(50_000) + " b");
    expect(r.status).toBe(400);
    expect(performance.now() - t0).toBeLessThan(1000);
  });
  it("shows a C1 control character as a space, on the page and in a rejection", async () => {
    const entry = (key: string) => read().entries.find((x) => x.key === key);
    vi.stubEnv("OPENRIG_ALLOWED_HOSTS", "studio.example\u0085tail,other\u009b.example");
    expect(entry("daemon.allowed_hosts")?.value).toBe("studio.example tail,other .example");
    vi.stubEnv("OPENRIG_ALLOWED_HOSTS", "");
    const { allowlistShown } = await import("../src/domain/user-settings/settings-browser.js");
    expect(allowlistShown("a\u0080b\u009fc", () => null)).toBe("a b c");
    // Through the route: a rejected save quotes the entry with the C1 character as a space.
    const { save } = route();
    const r = await save("custom://studio.example/bad path\u0085x");   // refused for its space; the C1 character rides in the quote
    expect(r.status).toBe(400);
    const error = (await r.json() as { error: string }).error;
    expect(error).toContain("custom://studio.example/bad path x"); expect(error).not.toMatch(/[\u0080-\u009f]/);
  });
  it("an entry ending in a C1 character keeps its stored password when saved as shown", async () => {
    // The display turns the C1 character into a space at the entry's end; the saved entries are trimmed, so the restore key is too.
    const stored = "https://studio.example, custom://fixture-user:fixture-pass@studio.example\u0085";
    writeFileSync(join(home, "config.json"), JSON.stringify({ daemon: { allowedOrigins: stored } }));
    const shown = read().entries.find((x) => x.key === "daemon.allowed_origins")!.value as string;
    expect(shown).toBe("https://studio.example, custom://fixture-user:•••@studio.example ");
    const { save, fileValue } = route();
    expect((await save(`${shown.trim()}, https://other.example`)).status).toBe(200);
    expect(fileValue()).toBe(`${stored}, https://other.example`);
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

// CodeRabbit on #5651: an entry left as shown gets its stored text back literally, even when that text holds `$` replacement patterns.
describe("restoreMaskedAllowlist keeps a stored entry's text literally", () => {
  it("a stored password with $ and $& comes back unchanged", async () => {
    const { restoreMaskedAllowlist, allowlistShown } = await import("../src/domain/user-settings/settings-browser.js");
    for (const stored of ["custom://user:pa$$@studio.example", "custom://user:a$&b@studio.example", "custom://user:x$'y$`z@studio.example"]) {
      const shown = allowlistShown(stored, () => null);
      expect(shown).not.toBe(stored);
      expect(restoreMaskedAllowlist(` ${shown}`, stored)).toBe(` ${stored}`);
    }
  });
});
