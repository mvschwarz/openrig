// Plugin trust P1 (Root, PLUGIN-TRUST-P1-SELECTION-20261203): a person who turns off one of OpenRig's Codex activity hooks
// also has the equivalent openrig-core plugin relay (the same activity relay on the same event) kept off. OpenRig mirrors
// the choice onto only that relay, trusted and disabled, so Codex neither runs it nor asks for a review of it. The other
// relays and both refocus hooks are unchanged. OpenRig records only the mirrors it wrote, undoes only those when the
// activity hook is turned back on, and keeps any plugin choice the person made themselves.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "smol-toml";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import { codexPluginContentHash } from "../src/domain/codex-owned-plugin-trust.js";
import * as ownedTrust from "../src/domain/codex-owned-plugin-trust.js";

const shipped = path.resolve(import.meta.dirname, "../assets/plugins/openrig-core");
const RELAY = path.join(shipped, "hooks/scripts/activity-relay.cjs");
const PLUGIN = "openrig-core@openrig:hooks/codex.json";
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"] as const;
const LABEL = { SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", Stop: "stop", PermissionRequest: "permission_request" } as const;
/** openrig-core's own hooks and main's declaration hashes (codex-owned-hook-trust.test.ts). */
const HASH: Record<string, string> = {
  [`${PLUGIN}:session_start:0:0`]: "sha256:a746b5abb568d50725b08bf39660bbf08d15fa3d3a5961208862e7beaadba43d",
  [`${PLUGIN}:user_prompt_submit:0:0`]: "sha256:f56dfb2a70982d6a7ae4a6c4ace58b943e16dcb08fe3bc87d3c8803477f4a5c1",
  [`${PLUGIN}:user_prompt_submit:1:0`]: "sha256:c648714b3a02675ba4ea029b8e62dbcd77569afc317ad4f1bc3e8cbfbe7b34ee",
  [`${PLUGIN}:stop:0:0`]: "sha256:bb444b151db38aff570d0ceadc2cc84b21afb021f00b15b326aef55a27d87d40",
  [`${PLUGIN}:post_compact:0:0`]: "sha256:f4dd49518599c67ac23c80daef3537bb03b02e23a1e8c1da1210534766afefae",
  [`${PLUGIN}:permission_request:0:0`]: "sha256:c58a83340fe099c7159420ebea495a89867c1fa844f5c3142a9ca425a394bd49",
};
const relayKey = (event: (typeof EVENTS)[number]) => `${PLUGIN}:${LABEL[event]}:0:0`;
const REFOCUS = [`${PLUGIN}:user_prompt_submit:1:0`, `${PLUGIN}:post_compact:0:0`];

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugin-activity-mirror-")); roots.push(root);
  const plugin = path.join(root, "plugins/openrig-core"), home = path.join(root, "codex");
  fs.cpSync(shipped, plugin, { recursive: true }); fs.mkdirSync(home);
  const file = path.join(home, "config.toml"); fs.writeFileSync(file, "");
  const version = JSON.parse(fs.readFileSync(path.join(plugin, ".codex-plugin/plugin.json"), "utf8")).version;
  const cache = path.join(home, "plugins/cache/openrig/openrig-core", version);
  const adapter = () => new CodexRuntimeAdapter({ tmux: {} as TmuxAdapter, codexHome: home, activityRelayPath: RELAY,
    fsOps: { readFile: (p) => fs.readFileSync(p, "utf8"), writeFile: (p, c) => fs.writeFileSync(p, c), exists: fs.existsSync, mkdirp: (p) => fs.mkdirSync(p, { recursive: true }) },
    resolveCorePluginDir: () => plugin, codexSystemConfigDir: path.join(root, "etc"),
    runCodexCli: async (args) => {
      if (args[1] === "add") {
        fs.cpSync(plugin, cache, { recursive: true });
        if (!(parse(fs.readFileSync(file, "utf8")) as any).plugins?.["openrig-core@openrig"]) fs.appendFileSync(file, '\n[plugins."openrig-core@openrig"]\nenabled = true\n');
      }
      if (args[1] === "marketplace") fs.appendFileSync(file, `\n[marketplaces.openrig]\nsource = ${JSON.stringify(path.dirname(plugin))}\n`);
      return { status: 0, stdout: "", stderr: "" };
    },
  });
  const states = () => ((parse(fs.readFileSync(file, "utf8")) as any).hooks?.state ?? {}) as Record<string, Record<string, unknown>>;
  const owned = () => { try { return JSON.parse(fs.readFileSync(path.join(home, ".openrig-core-hook-trust.json"), "utf8")); } catch { return undefined; } };
  /** The keys of OpenRig's own activity hook for this event, in every spelling written. */
  const activityKeys = (event: (typeof EVENTS)[number]) =>
    Object.keys(states()).filter((key) => !key.startsWith(`${PLUGIN}:`) && new RegExp(`:${LABEL[event]}:\\d+:0$`).test(key));
  /** Set one field in a `[hooks.state."<key>"]` table as a person editing config.toml would, or remove it (value undefined). */
  const setField = (key: string, field: string, value: boolean | string | undefined) => {
    const lines = fs.readFileSync(file, "utf8").split("\n");
    const header = `[hooks.state.${JSON.stringify(key)}]`;
    let at = lines.indexOf(header);
    if (at < 0) { lines.push("", header); at = lines.length - 1; }
    let end = at + 1;
    while (end < lines.length && !lines[end]!.startsWith("[")) end++;
    const kept = lines.slice(at + 1, end).filter((line) => !line.startsWith(`${field} =`));
    if (value !== undefined) kept.unshift(field + " = " + (typeof value === "string" ? JSON.stringify(value) : value));
    lines.splice(at + 1, end - at - 1, ...kept);
    fs.writeFileSync(file, lines.join("\n"));
  };
  const turnActivity = (event: (typeof EVENTS)[number], on: boolean) => {
    const keys = activityKeys(event);
    expect(keys.length).toBeGreaterThan(0);
    for (const key of keys) setField(key, "enabled", on ? undefined : false);
  };
  return { adapter, states, owned, setField, turnActivity, file, home, cache };
}

/** OpenRig's activity hooks in place, then the plugin installed or reconciled. */
async function withActivityHooks(f: ReturnType<typeof fixture>) { f.adapter().ensureCodexActivityHooks(); }

describe("P1: the plugin relay mirrors the person's activity-hook choice", () => {
  it("a fresh install where the person turned Stop's activity hook off: only the Stop relay is mirrored, trusted and off", async () => {
    const f = fixture();
    await withActivityHooks(f);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();

    const s = f.states();
    expect(s[relayKey("Stop")]).toMatchObject({ trusted_hash: HASH[relayKey("Stop")], enabled: false });
    for (const key of Object.keys(HASH).filter((k) => k !== relayKey("Stop"))) {
      expect(s[key]).toMatchObject({ trusted_hash: HASH[key], trusted_content_hash: codexPluginContentHash(shipped) });
      expect(s[key]).not.toHaveProperty("enabled");
    }
    expect(f.owned()?.mirrors).toEqual({ [relayKey("Stop")]: "Stop" });
  });

  it("an existing grant: turning Stop's activity hook off later mirrors it on the next pass; turning it back on undoes only that", async () => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");

    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).toMatchObject({ trusted_hash: HASH[relayKey("Stop")], enabled: false });
    expect(f.owned()?.mirrors).toEqual({ [relayKey("Stop")]: "Stop" });

    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).toMatchObject({ trusted_hash: HASH[relayKey("Stop")] });
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");
    expect(f.owned()?.mirrors ?? {}).toEqual({});
  });

  it("a restore (upgradeOnly, no upgrade waiting) still applies the person's choice to the relay", async () => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true });
    expect(f.states()[relayKey("Stop")]).toMatchObject({ enabled: false });
  });

  it("#5255: a restore with an old cache and the plugin entry removed still mirrors the activity-hook choice", async () => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    fs.renameSync(f.cache, path.join(path.dirname(f.cache), "0.0.1"));
    fs.writeFileSync(f.file, fs.readFileSync(f.file, "utf8").replace('[plugins."openrig-core@openrig"]\nenabled = true\n', ""));
    f.turnActivity("Stop", false);

    expect(await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true })).toEqual({
      outcome: "skipped", reason: "no openrig-core upgrade waits in this Codex home",
    });
    expect(fs.readdirSync(path.dirname(f.cache))).toEqual(["0.0.1"]);
    expect(parse(fs.readFileSync(f.file, "utf8"))).not.toHaveProperty("plugins");
    expect(f.states()[relayKey("Stop")]).toMatchObject({ trusted_hash: HASH[relayKey("Stop")], enabled: false });
    expect(f.owned()?.mirrors).toEqual({ [relayKey("Stop")]: "Stop" });
  });

  it("a relay disable the person wrote before any grant is theirs: never recorded as a mirror, never turned on", async () => {
    const f = fixture();
    await withActivityHooks(f);
    f.setField(relayKey("Stop"), "enabled", false);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).toMatchObject({ enabled: false });
    expect(f.owned()?.mirrors ?? {}).toEqual({});

    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).toMatchObject({ enabled: false });
  });

  it("a later edit the person made to a mirrored relay is kept, not overwritten from the record", async () => {
    const f = fixture();
    await withActivityHooks(f);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    f.setField(relayKey("Stop"), "enabled", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).toMatchObject({ enabled: true });
  });

  it.each(["normal", "restore"] as const)("#4355 a person's changed mirror content approval stays as edited (%s)", async (mode) => {
    const f = fixture();
    await withActivityHooks(f);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    const key = relayKey("Stop");
    f.setField(key, "trusted_content_hash", "sha256:" + "1".repeat(64));
    const edited = f.states()[key];
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: mode === "restore" });
    expect(f.states()[key]).toEqual(edited);
    expect(f.owned()?.mirrors?.[key]).toBeUndefined();
  });


  it.each(["normal", "restore"] as const)("an enabled relay with a person's changed content approval is not mirrored (%s)", async (mode) => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    f.setField(relayKey("Stop"), "trusted_content_hash", "sha256:" + "3".repeat(64));
    const choice = { ...f.states()[relayKey("Stop")] };
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: mode === "restore" });
    expect(f.states()[relayKey("Stop")]).toEqual(choice);
    expect(f.owned()?.mirrors ?? {}).not.toHaveProperty(relayKey("Stop"));
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: mode === "restore" });
    expect(f.states()[relayKey("Stop")]).toEqual(choice);
  });

  it.each(["matching", "absent"] as const)("an owned grant with a %s content approval still mirrors and is restored", async (approval) => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    if (approval === "absent") f.setField(relayKey("Stop"), "trusted_content_hash", undefined);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
    expect(f.owned()?.mirrors).toHaveProperty(relayKey("Stop"), "Stop");
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");
    expect(f.owned()?.mirrors ?? {}).not.toHaveProperty(relayKey("Stop"));
  });

  it.each(["unchanged", "concurrent edit"] as const)("content renewal uses the mirror-write rollback when ownership persistence fails (%s)", async (change) => {
    const f = fixture();
    await withActivityHooks(f);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    const previous = "sha256:" + "2".repeat(64);
    for (const key of Object.keys(HASH)) f.setField(key, "trusted_content_hash", previous);
    const recordPath = path.join(f.home, ".openrig-core-hook-trust.json");
    fs.writeFileSync(recordPath, JSON.stringify({ ...f.owned(), contentHash: previous }));
    const before = fs.readFileSync(f.file, "utf8");
    const ownedBefore = fs.readFileSync(recordPath, "utf8");
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === recordPath) {
        if (change === "concurrent edit") fs.appendFileSync(f.file, "\n# later native choice\n");
        throw Object.assign(new Error("injected renewal record failure"), { code: "EACCES" });
      }
      return rename(from, to);
    });
    await expect(f.adapter().ensureCodexCorePlugin()).rejects.toThrow("injected renewal record failure");
    expect(fs.readFileSync(recordPath, "utf8")).toBe(ownedBefore);
    if (change === "concurrent edit") {
      expect(fs.readFileSync(f.file, "utf8")).toContain("# later native choice");
      return;
    }
    expect(fs.readFileSync(f.file, "utf8")).toBe(before);
    vi.restoreAllMocks();
    await f.adapter().ensureCodexCorePlugin();
    expect(f.owned()).toMatchObject({ contentHash: codexPluginContentHash(shipped), mirrors: { [relayKey("Stop")]: "Stop" } });
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");
    expect(f.owned()?.mirrors ?? {}).not.toHaveProperty(relayKey("Stop"));
  });

  it("#4355 OpenRig's content renewal updates the mirror record before it is undone", async () => {
    const f = fixture();
    await withActivityHooks(f);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    // An owned earlier approval with the current bundle already installed: the interrupted-upgrade renewal path.
    const previous = "sha256:" + "2".repeat(64);
    for (const key of Object.keys(HASH)) f.setField(key, "trusted_content_hash", previous);
    fs.writeFileSync(path.join(f.home, ".openrig-core-hook-trust.json"), JSON.stringify({ ...f.owned(), contentHash: previous }));
    await f.adapter().ensureCodexCorePlugin();
    const current = codexPluginContentHash(shipped);
    expect(f.states()[relayKey("Stop")]).toMatchObject({ enabled: false, trusted_content_hash: current });
    expect(f.owned()).toMatchObject({ contentHash: current, mirrors: { [relayKey("Stop")]: "Stop" } });
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");
    expect(f.states()[relayKey("Stop")]?.trusted_content_hash).toBe(current);
    expect(f.owned()?.mirrors ?? {}).toEqual({});
  });

  it("a disable held only in the parked-disables record (#4269) is recognized", async () => {
    const f = fixture();
    fs.writeFileSync(path.join(f.home, ".openrig-activity-hook-disables.json"), `${JSON.stringify({ schema: 1, disabledEvents: ["Stop"] }, null, 2)}\n`, { mode: 0o600 });
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).toMatchObject({ trusted_hash: HASH[relayKey("Stop")], enabled: false });
  });

  it.each(EVENTS)("turning %s's activity hook off mirrors only that event's relay; refocus is never mirrored", async (event) => {
    const f = fixture();
    await withActivityHooks(f);
    f.turnActivity(event, false);
    await f.adapter().ensureCodexCorePlugin();
    const s = f.states();
    for (const other of EVENTS) {
      if (other === event) expect(s[relayKey(other)]).toMatchObject({ enabled: false });
      else expect(s[relayKey(other)]).not.toHaveProperty("enabled");
    }
    for (const key of REFOCUS) expect(s[key]).not.toHaveProperty("enabled");
  });

  it("a home with no activity choice keeps ordinary setup: six trusted, none disabled, no mirrors", async () => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    const s = f.states();
    for (const key of Object.keys(HASH)) { expect(s[key]).toMatchObject({ trusted_hash: HASH[key] }); expect(s[key]).not.toHaveProperty("enabled"); }
    expect(f.owned()?.mirrors ?? {}).toEqual({});
  });
  it.each(["wrong declaration keys", "non-hash declaration", "mismatched mirror event"] as const)(
    "an invalid owned record cannot enable a person's disabled relay (%s)", async (kind) => {
      const f = fixture();
      await withActivityHooks(f);
      await f.adapter().ensureCodexCorePlugin();
      const key = relayKey("Stop");
      f.setField(key, "enabled", false);
      const record = f.owned()!;
      record.mirrors = { [key]: "Stop" };
      if (kind === "wrong declaration keys") {
        record.declarations = Object.fromEntries(Object.entries(record.declarations).map(([_, hash], i) => ["unknown-" + i, hash]));
        f.setField(key, "trusted_hash", undefined);
      } else if (kind === "non-hash declaration") {
        record.declarations[key] = "not-an-approval";
        f.setField(key, "trusted_hash", "not-an-approval");
      } else {
        record.mirrors[key] = "not-an-activity-event";
      }
      fs.writeFileSync(path.join(f.home, ".openrig-core-hook-trust.json"), JSON.stringify(record));
      const before = fs.readFileSync(f.file, "utf8");
      await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true });
      expect(f.states()[key]?.enabled).toBe(false);
      expect(fs.readFileSync(f.file, "utf8")).toBe(before);
    });

  it.each(["existing", "fresh"] as const)("a failed ownership write leaves no unowned disabled relay (%s grant)", async (phase) => {
    const f = fixture();
    await withActivityHooks(f);
    if (phase === "existing") await f.adapter().ensureCodexCorePlugin();
    f.turnActivity("Stop", false);
    const recordPath = path.join(f.home, ".openrig-core-hook-trust.json");
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === recordPath) throw Object.assign(new Error("injected ownership write failure"), { code: "EACCES" });
      return rename(from, to);
    });
    await expect(f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: phase === "existing" })).rejects.toThrow("injected ownership write failure");
    expect(f.states()[relayKey("Stop")]?.enabled).not.toBe(false);
    vi.restoreAllMocks();
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]?.enabled).not.toBe(false);
  });

  it("a fresh grant beside a person's different relay disable still owns and later undoes its own Stop mirror", async () => {
    const f = fixture();
    await withActivityHooks(f);
    f.setField(relayKey("UserPromptSubmit"), "enabled", false);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
    expect(f.states()[relayKey("UserPromptSubmit")]?.enabled).toBe(false);
    f.turnActivity("Stop", true);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");
    expect(f.states()[relayKey("UserPromptSubmit")]?.enabled).toBe(false);
    expect(f.owned()?.declarations ?? {}).not.toHaveProperty(relayKey("UserPromptSubmit"));
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
    expect(f.states()[relayKey("UserPromptSubmit")]?.enabled).toBe(false);
  });

  it("a concurrent config edit is preserved when ownership persistence fails", async () => {
    const f = fixture();
    await withActivityHooks(f);
    await f.adapter().ensureCodexCorePlugin();
    f.turnActivity("Stop", false);
    const recordPath = path.join(f.home, ".openrig-core-hook-trust.json");
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === recordPath) {
        fs.appendFileSync(f.file, "\n# later native choice\n");
        throw new Error("injected concurrent ownership failure");
      }
      return rename(from, to);
    });
    await expect(f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true })).rejects.toThrow("injected concurrent ownership failure");
    expect(fs.readFileSync(f.file, "utf8")).toContain("# later native choice");
  });

  it.each(["parked record", "hooks JSON"] as const)("an unreadable activity-choice carrier does not re-enable its existing mirror (%s)", async (carrier) => {
    const f = fixture();
    const parked = path.join(f.home, ".openrig-activity-hook-disables.json");
    const choice = carrier === "parked record" ? parked : path.join(f.home, "hooks.json");
    if (carrier === "parked record") {
      fs.writeFileSync(parked, JSON.stringify({ schema: 1, disabledEvents: ["Stop"] }), { mode: 0o600 });
    } else {
      fs.writeFileSync(choice, JSON.stringify({ hooks: {} }));
      await withActivityHooks(f);
      f.turnActivity("Stop", false);
    }
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
    const healthy = fs.readFileSync(choice, "utf8");
    fs.writeFileSync(choice, "{");
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true });
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
    if (carrier === "parked record") fs.writeFileSync(parked, JSON.stringify({ schema: 1, disabledEvents: [] }));
    else {
      fs.writeFileSync(choice, healthy);
      f.turnActivity("Stop", true);
    }
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true });
    expect(f.states()[relayKey("Stop")]).not.toHaveProperty("enabled");
  });

  it("a mirror OpenRig can't check or write is reported with the pass's outcome, and nothing stops", async () => {
    const f = fixture();
    const hooksJson = path.join(f.home, "hooks.json");
    fs.writeFileSync(hooksJson, JSON.stringify({ hooks: {} }));
    await withActivityHooks(f);
    f.turnActivity("Stop", false);
    await f.adapter().ensureCodexCorePlugin();
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
    fs.writeFileSync(hooksJson, "{");
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const opts of [{}, { upgradeOnly: true }]) {
      const result = await f.adapter().ensureCodexCorePlugin(undefined, opts);
      expect(result.reason).toContain("the activity-hook relay mirrors were left as they are: the activity-hook choice couldn't be read");
    }
    expect(errors.mock.calls.some(([line]) => String(line).includes("codex core plugin") && String(line).includes("relay mirrors were left as they are"))).toBe(true);
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
  });

  it("an activity choice changed during reconciliation wins before a mirror is undone", async () => {
    const f = fixture();
    const parked = path.join(f.home, ".openrig-activity-hook-disables.json");
    const stopOff = JSON.stringify({ schema: 1, disabledEvents: ["Stop"] });
    fs.writeFileSync(parked, stopOff, { mode: 0o600 });
    await f.adapter().ensureCodexCorePlugin();
    fs.writeFileSync(parked, JSON.stringify({ schema: 1, disabledEvents: [] }));
    const read = ownedTrust.readOwnedCodexRecord;
    let changed = false;
    vi.spyOn(ownedTrust, "readOwnedCodexRecord").mockImplementation((file) => {
      const content = read(file);
      if (file === parked && !changed) { changed = true; fs.writeFileSync(parked, stopOff); }
      return content;
    });
    await f.adapter().ensureCodexCorePlugin(undefined, { upgradeOnly: true });
    expect(changed).toBe(true);
    expect(f.states()[relayKey("Stop")]?.enabled).toBe(false);
  });

});
