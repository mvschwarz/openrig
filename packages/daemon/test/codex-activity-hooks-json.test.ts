// A Codex home that keeps its hooks in hooks.json gets OpenRig's activity hooks there too, so Codex never sees both formats in
// one layer. The user's hooks stay where they are; only OpenRig's own groups are written, moved or removed.
import { afterEach, describe, it, expect, vi } from "vitest";
import nodeFs from "node:fs";
import * as ownedRecords from "../src/domain/codex-owned-plugin-trust.js";
afterEach(() => vi.restoreAllMocks());
import { parse as parseToml } from "smol-toml";
import path from "node:path";
import { CodexRuntimeAdapter, computeCodexHookTrust, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

const RELAY = "/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
const HOME = "/home/test/.codex";
const CONFIG = path.join(HOME, "config.toml");
const HOOKS = path.join(HOME, "hooks.json");
const DISABLES = `${HOME}/.openrig-activity-hook-disables.json`;
const EVENTS = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"] as const;
const LABEL = { SessionStart: "session_start", UserPromptSubmit: "user_prompt_submit", Stop: "stop", PermissionRequest: "permission_request" };
const USER_GROUP = { matcher: "startup", hooks: [{ type: "command", command: "echo hello", timeout: 10 }] };

function mockCodexFs(files?: Record<string, string>) {
  const canonical = (file: string) => file.replaceAll("\\", "/");
  const store = new Proxy<Record<string, string>>({}, {
    get: (target, key) => target[canonical(String(key))],
    set: (target, key, value) => { target[canonical(String(key))] = value; return true; },
    has: (target, key) => canonical(String(key)) in target,
  });
  Object.assign(store, files);
  const writes: string[] = [];
  vi.spyOn(ownedRecords, "readOwnedCodexRecord").mockImplementation(file => store[file]);
  vi.spyOn(ownedRecords, "writeOwnedCodexRecord").mockImplementation((file, content) => {
    if (store[file] === content) return;
    writes.push(file);
    if (content === undefined) delete store[file];
    else store[file] = content;
  });
  const fs = {
    readFile: (p: string) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p: string, c: string) => { writes.push(p); store[p] = c; },
    exists: (p: string) => p in store,
    mkdirp: () => {},
    homedir: "/home/test",
  } as CodexAdapterFsOps;
  return { fs, store, writes };
}

const adapter = (fs: CodexAdapterFsOps, relay = RELAY) =>
  new CodexRuntimeAdapter({ tmux: { sendText: vi.fn() } as unknown as TmuxAdapter, fsOps: fs, activityRelayPath: relay });

const ours = (relay = RELAY) => ({ hooks: [{ type: "command", command: `node "${relay}"`, timeout: 5, statusMessage: "OpenRig activity" }] });
const trustOf = (event: (typeof EVENTS)[number], groupIndex: number, relay = RELAY) =>
  computeCodexHookTrust(event, { keySource: HOOKS, command: `node "${relay}"`, timeoutSec: 5, groupIndex, statusMessage: "OpenRig activity" });

const state = (config: string) => (parseToml(config) as { hooks?: { state?: Record<string, Record<string, unknown>> } }).hooks?.state ?? {};

describe("Codex activity hooks with an existing hooks.json", () => {
  it("adds OpenRig's groups after the user's, trusts exactly them, and writes no inline block", () => {
    const user = { hooks: { SessionStart: [USER_GROUP] } };
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify(user), [CONFIG]: 'model = "gpt"\n' });
    adapter(m.fs).ensureCodexActivityHooks();

    const hooks = JSON.parse(m.store[HOOKS]!).hooks;
    expect(hooks.SessionStart).toEqual([USER_GROUP, ours()]);
    for (const event of ["UserPromptSubmit", "Stop", "PermissionRequest"] as const) expect(hooks[event]).toEqual([ours()]);
    const config = m.store[CONFIG]!;
    expect(config).not.toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
    expect(config).not.toContain("[[hooks.");
    expect(config).toContain('model = "gpt"');
    expect(config).toMatch(/\[features\]\nhooks = true/);
    for (const event of EVENTS) {
      const { key, hash } = trustOf(event, event === "SessionStart" ? 1 : 0);
      expect(key).toBe(`${HOOKS}:${LABEL[event]}:${event === "SessionStart" ? 1 : 0}:0`);
      expect(config).toContain(`[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}`);
    }
    // The user's own group is never trusted on their behalf.
    expect(config).not.toContain(`${HOOKS}:session_start:0:0`);
  });

  it("moves OpenRig's inline block from an earlier launch out of config.toml, so the layer keeps one format", () => {
    const first = mockCodexFs({ [RELAY]: "// relay" });
    adapter(first.fs).ensureCodexActivityHooks();
    expect(first.store[CONFIG]).toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");

    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: first.store[CONFIG]!, [HOOKS]: JSON.stringify({ hooks: {} }) });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[CONFIG]).not.toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
    expect(m.store[CONFIG]).not.toContain("[[hooks.");
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([ours()]);
  });

  it("leaves a user's own inline hooks in config.toml", () => {
    const userInline = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo bye"\n';
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: userInline, [HOOKS]: JSON.stringify({ hooks: {} }) });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[CONFIG]).toContain(userInline.trimEnd());
  });

  it("is idempotent, and a new relay path replaces OpenRig's group where it is", () => {
    const user = { hooks: { Stop: [USER_GROUP] } };
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify(user) });
    adapter(m.fs).ensureCodexActivityHooks();
    const writes = m.writes.length;
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.writes.length).toBe(writes);

    const moved = "/new/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
    m.store[moved] = "// relay";
    // A user group added after OpenRig's stays after it.
    const later = JSON.parse(m.store[HOOKS]!);
    later.hooks.Stop.push({ hooks: [{ type: "command", command: "echo later" }] });
    m.store[HOOKS] = JSON.stringify(later);
    adapter(m.fs, moved).ensureCodexActivityHooks();
    const stop = JSON.parse(m.store[HOOKS]!).hooks.Stop;
    expect(stop).toEqual([USER_GROUP, ours(moved), { hooks: [{ type: "command", command: "echo later" }] }]);
    const { key, hash } = trustOf("Stop", 1, moved);
    expect(m.store[CONFIG]).toContain(`[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}`);
  });

  it("leaves a hooks.json it can't read as hooks untouched, and writes no inline block beside it", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: '{"hooks": {"Stop": "not a list"}}', [CONFIG]: 'model = "gpt"\n' });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[HOOKS]).toBe('{"hooks": {"Stop": "not a list"}}');
    expect(m.store[CONFIG]).toBe('model = "gpt"\n');
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("left untouched"));
    spy.mockRestore();
  });

  it("removes only OpenRig's groups when hooks are turned off", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP] } }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    a.removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks).toEqual({ Stop: [USER_GROUP] });
  });

  it("uses the hooks.json in a seat's own CODEX_HOME", () => {
    const seat = "/homes/seat-codex";
    const m = mockCodexFs({ [RELAY]: "// relay", [`${seat}/hooks.json`]: "{}" });
    adapter(m.fs).ensureCodexActivityHooks(seat);
    expect(JSON.parse(m.store[`${seat}/hooks.json`]!).hooks.SessionStart).toEqual([ours()]);
    expect(m.store[`${seat}/config.toml`]).not.toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
    expect(m.store[CONFIG]).toBeUndefined();
  });
});

describe("Codex activity hooks without a hooks.json", () => {
  it("keep today's inline block and never create a hooks.json", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[CONFIG]).toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
    expect(m.store[HOOKS]).toBeUndefined();
  });
});

describe("Codex activity hooks with a hooks.json keep the person's own state (#1957 round 1)", () => {
  const inlineThenJson = (disableStop: boolean) => {
    const first = mockCodexFs({ [RELAY]: "// relay" });
    adapter(first.fs).ensureCodexActivityHooks();
    let config = first.store[CONFIG]!;
    // The person turns OpenRig's inline Stop hook off in Codex (its group is first among the inline Stop groups).
    if (disableStop) config = config.replace(`[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]\n`, `[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]\nenabled = false\n`);
    expect(state(config)[`${CONFIG}:stop:0:0`]?.enabled).toBe(disableStop ? false : undefined);
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP] } }) });
    adapter(m.fs).ensureCodexActivityHooks();
    return m;
  };

  it("a disable of OpenRig's inline hook moves with it to hooks.json (F1)", () => {
    const m = inlineThenJson(true);
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, ours()]);
    const moved = state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]!;
    expect(moved.enabled).toBe(false);
    expect(moved.trusted_hash).toBe(trustOf("Stop", 1).hash);
    // The other events weren't disabled, so they're only trusted.
    expect(state(m.store[CONFIG]!)[`${HOOKS}:session_start:0:0`]).toEqual({ trusted_hash: trustOf("SessionStart", 0).hash });
  });

  it("an enabled inline hook moves as trusted only (F1 control)", () => {
    const m = inlineThenJson(false);
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]).toEqual({ trusted_hash: trustOf("Stop", 1).hash });
  });

  it("does not replace an explicit JSON enable with an old inline disable", () => {
    const first = mockCodexFs({ [RELAY]: "// relay" });
    adapter(first.fs).ensureCodexActivityHooks();
    const config = first.store[CONFIG]!
      + `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = true\n`;
    const disabled = config.replace(`[hooks.state."${CONFIG}:stop:0:0"]\n`,
      `[hooks.state."${CONFIG}:stop:0:0"]\nenabled = false\n`);
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: disabled, [HOOKS]: JSON.stringify({ hooks: {} }) });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]?.enabled).toBe(true);
  });

  it("does not re-disable a JSON hook after the person re-enables it", () => {
    const m = inlineThenJson(true);
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:1:0"]\nenabled = false\n`,
      `[hooks.state."${HOOKS}:stop:1:0"]\nenabled = true\n`);
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]?.enabled).toBe(true);
    adapter(m.fs).ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]?.enabled).toBe(true);
  });

  const linkedSources = (run: (sources: string[]) => void) => {
    const sources = [HOOKS, "/resolved/home/hooks.json", "/storage/hooks-source.json"];
    const realpath = vi.spyOn(nodeFs.realpathSync, "native").mockImplementation(path => {
      if (path === HOME) return "/resolved/home";
      if (path === HOOKS) return "/storage/hooks-source.json";
      throw new Error("fixture path not linked");
    });
    try { run(sources); } finally { realpath.mockRestore(); }
  };

  it("copies a disable only to aliases with no choice and keeps conflicting explicit choices", () => linkedSources(sources => {
    const config = sources.slice(0, 2).map((source, index) =>
      `[hooks.state."${source}:stop:0:0"]\nenabled = ${index === 0 ? "true" : "false"}\n`).join("\n");
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: JSON.stringify({ hooks: {} }) });
    adapter(m.fs).ensureCodexActivityHooks();
    const after = state(m.store[CONFIG]!);
    expect(sources.map(source => after[`${source}:stop:0:0`]?.enabled)).toEqual([true, false, false]);
    for (const source of sources) {
      const expected = computeCodexHookTrust("Stop", { keySource: source, command: `node "${RELAY}"`, timeoutSec: 5,
        groupIndex: 0, statusMessage: "OpenRig activity" });
      expect(after[expected.key]?.trusted_hash).toBe(expected.hash);
      expect(after[`${source}:session_start:0:0`]?.enabled).toBeUndefined();
    }
  }));

  it("moves every alias of a later person's state when OpenRig's JSON group is removed", () => linkedSources(sources => {
    const later = { hooks: [{ type: "command", command: "echo later", timeout: 7 }] };
    const config = sources.map((source, index) =>
      `[hooks.state."${source}:stop:1:0"]\ntrusted_hash = "ours"\n\n`
      + `[hooks.state."${source}:stop:2:0"]\ntrusted_hash = "person-${index}"\nenabled = ${index === 0 ? "true" : "false"}\n`).join("\n");
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP, ours(), later] } }) });
    adapter(m.fs).removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, later]);
    const after = state(m.store[CONFIG]!);
    sources.forEach((source, index) => {
      expect(after[`${source}:stop:1:0`]).toEqual({ trusted_hash: `person-${index}`, enabled: index === 0 });
      expect(after[`${source}:stop:2:0`]).toBeUndefined();
    });
  }));

  it("keeps a disable recorded under another spelling of hooks.json across hooks off and on", () => linkedSources(sources => {
    const later = { hooks: [{ type: "command", command: "echo later", timeout: 7 }] };
    const config = `[hooks.state."${sources[2]}:stop:1:0"]\ntrusted_hash = "ours"\nenabled = false\n`;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP, ours(), later] } }) });
    const a = adapter(m.fs);
    a.removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, later]);
    const off = state(m.store[CONFIG]!);
    expect(sources.map(source => off[`${source}:stop:2:0`])).toEqual([undefined, undefined, undefined]);
    expect(JSON.parse(m.store[DISABLES]!)).toEqual({ schema: 1, disabledEvents: ["Stop"] });
    a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, later, ours()]);
    const on = state(m.store[CONFIG]!);
    expect(sources.map(source => on[`${source}:stop:2:0`]?.enabled)).toEqual([false, false, false]);
  }));

  it("removing OpenRig's group keeps a later user hook's trust and disable with it (F2)", () => {
    const later = { hooks: [{ type: "command", command: "echo later", timeout: 7 }] };
    const config = `model = "gpt"\n\n[hooks.state.${JSON.stringify(`${HOOKS}:stop:1:0`)}]\ntrusted_hash = "openrig-old"\n\n`
      + `[hooks.state.${JSON.stringify(`${HOOKS}:stop:2:0`)}]\ntrusted_hash = "person-hash"\nenabled = false\n`;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP, ours(), later] } }) });
    adapter(m.fs).removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, later]);
    const after = state(m.store[CONFIG]!);
    expect(after[`${HOOKS}:stop:1:0`]).toEqual({ trusted_hash: "person-hash", enabled: false });
    expect(after[`${HOOKS}:stop:2:0`]).toBeUndefined();
    expect(m.store[CONFIG]).toContain('model = "gpt"');
  });

  it("keeps a disabled OpenRig hook with OpenRig when a user group is appended while hooks are off", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    const document = JSON.parse(m.store[HOOKS]!);
    document.hooks.Stop = [USER_GROUP];
    m.store[HOOKS] = JSON.stringify(document);
    a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, ours()]);
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]).toBeUndefined();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]?.enabled).toBe(false);
  });

  it.each([false, true])("an inline removed disable returns only to OpenRig (next source JSON: %s)", json => {
    const m = mockCodexFs({ [RELAY]: "// relay" });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:0:0"]\n`,
      `[hooks.state."${CONFIG}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]).toBeUndefined();
    expect(JSON.parse(m.store[DISABLES]!)).toEqual({ schema: 1, disabledEvents: ["Stop"] });
    const source = json ? HOOKS : CONFIG;
    if (json) m.store[HOOKS] = JSON.stringify({ hooks: { Stop: [USER_GROUP] } });
    else m.store[CONFIG] += '\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo user"\n';
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${source}:stop:0:0`]).toBeUndefined();
    expect(state(m.store[CONFIG]!)[`${source}:stop:1:0`]?.enabled).toBe(false);
    expect(m.store[DISABLES]).toBeUndefined();
  });

  it("a JSON removed disable survives selecting inline hooks and never overwrites the user's state", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    delete m.store[HOOKS];
    m.store[CONFIG] += '\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo user"\n';
    m.store[CONFIG] += `\n[hooks.state."${CONFIG}:stop:0:0"]\ntrusted_hash = "person"\nenabled = true\n`;
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]).toEqual({ trusted_hash: "person", enabled: true });
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(false);
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]).toBeUndefined();
  });

  it("consumes a parked disable so a later native re-enable stays enabled", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    a.ensureCodexActivityHooks();
    expect(m.store[DISABLES]).toBeUndefined();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = true\n`);
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]?.enabled).toBe(true);
    a.removeCodexActivityHooks();
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]?.enabled).not.toBe(false);
  });

  it("keeps parked choices within their Codex home and retains them through an unreadable hooks source", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    const parked = m.store[DISABLES];
    a.ensureCodexActivityHooks("/other/codex");
    expect(state(m.store["/other/codex/config.toml"]!)["/other/codex/config.toml:stop:0:0"]?.enabled).toBeUndefined();
    expect(m.store[DISABLES]).toBe(parked);
    m.store[HOOKS] = "not JSON";
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try { a.ensureCodexActivityHooks(); } finally { warn.mockRestore(); }
    expect(m.store[DISABLES]).toBe(parked);
  });

  it("keeps the parked disable until the native config write succeeds", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    const parked = m.store[DISABLES];
    const write = m.fs.writeFile;
    const failure = vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
      if (file === CONFIG) throw new Error("injected config write failure");
      write(file, content);
    });
    try { expect(() => a.ensureCodexActivityHooks()).toThrow("injected config write failure"); }
    finally { failure.mockRestore(); }
    expect(m.store[DISABLES]).toBe(parked);
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]?.enabled).toBe(false);
    expect(m.store[DISABLES]).toBeUndefined();
  });

  it("leaves a foreign parked-choice file alone and continues native provisioning", () => {
    const foreign = '{"schema":9,"anotherApplication":true}';
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }), [DISABLES]: foreign });
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try { adapter(m.fs).ensureCodexActivityHooks(); } finally { warn.mockRestore(); }
    expect(m.store[DISABLES]).toBe(foreign);
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([ours()]);
  });

  it("unions captured events across repeated removal passes", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`,
      `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    const document = JSON.parse(m.store[HOOKS]!);
    document.hooks.PermissionRequest = [ours()];
    m.store[HOOKS] = JSON.stringify(document);
    m.store[CONFIG] += `\n[hooks.state."${HOOKS}:permission_request:0:0"]\nenabled = false\n`;
    a.removeCodexActivityHooks();
    expect(JSON.parse(m.store[DISABLES]!)).toEqual({ schema: 1, disabledEvents: ["PermissionRequest", "Stop"] });
    a.ensureCodexActivityHooks();
    for (const event of ["stop", "permission_request"]) expect(state(m.store[CONFIG]!)[`${HOOKS}:${event}:0:0`]?.enabled).toBe(false);
    expect(m.store[DISABLES]).toBeUndefined();
  });

  it("moves a later inline user's trust and disable with its group while OpenRig is off", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:0:0"]\n`,
      `[hooks.state."${CONFIG}:stop:0:0"]\nenabled = false\n`);
    m.store[CONFIG] += '\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo later"\n';
    m.store[CONFIG] += `\n[hooks.state."${CONFIG}:stop:1:0"]\ntrusted_hash = "person"\nenabled = false\n`;
    a.removeCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]).toEqual({ trusted_hash: "person", enabled: false });
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]).toBeUndefined();
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]).toEqual({ trusted_hash: "person", enabled: false });
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(false);
  });

  it("applies a parked disable when completing a partial markerless inline set", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:0:0"]\n`,
      `[hooks.state."${CONFIG}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();
    const parked = m.store[DISABLES];
    m.store[CONFIG] = `[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(`node "${RELAY}"`)}\ntimeout = 5\n`;
    a.ensureCodexActivityHooks();
    expect(parked).toBeDefined();
    expect(m.store[DISABLES]).toBeUndefined();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]?.enabled).toBe(false);
    a.removeCodexActivityHooks();
    m.store[CONFIG] = "";
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]?.enabled).toBe(false);
    expect(m.store[DISABLES]).toBeUndefined();
  });

  // A person's disable of OpenRig's hook is their choice for OpenRig's activity, not for a position: turning hooks off and
  // on again (runtime.codex.hooks_enabled) must not silently re-enable it, even when a later group of theirs moves up.
  it("keeps a disable of OpenRig's group across hooks off and on, with a later user group", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: {} }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`, `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    const later = { hooks: [{ type: "command", command: "echo later" }] };
    const document = JSON.parse(m.store[HOOKS]!);
    document.hooks.Stop.push(later);
    m.store[HOOKS] = JSON.stringify(document);
    m.store[CONFIG] += `\n[hooks.state."${HOOKS}:stop:1:0"]\nenabled = false\ntrusted_hash = "sha256:person"\n`;

    a.removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([later]);
    const off = state(m.store[CONFIG]!);
    expect(off[`${HOOKS}:stop:0:0`]).toEqual({ enabled: false, trusted_hash: "sha256:person" });
    // No native position is reserved; only the event's choice waits in OpenRig's record.
    expect(off[`${HOOKS}:stop:1:0`]).toBeUndefined();
    expect(JSON.parse(m.store[DISABLES]!)).toEqual({ schema: 1, disabledEvents: ["Stop"] });
    expect(off[`${HOOKS}:session_start:0:0`]).toBeUndefined();
    const removedOnce = m.store[CONFIG];
    a.removeCodexActivityHooks();
    expect(m.store[CONFIG]).toBe(removedOnce);

    a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([later, ours()]);
    const on = state(m.store[CONFIG]!);
    expect(on[`${HOOKS}:stop:0:0`]).toEqual({ enabled: false, trusted_hash: "sha256:person" });
    expect(on[`${HOOKS}:stop:1:0`]).toEqual({ enabled: false, trusted_hash: trustOf("Stop", 1).hash });
    expect(on[`${HOOKS}:session_start:0:0`]).toEqual({ trusted_hash: trustOf("SessionStart", 0).hash });
  });

  it.each(["8", "08"])("keeps stale state index %s under resolved source spellings when removing a known JSON group", index => linkedSources(sources => {
    const config = sources.map(source =>
      `[hooks.state.'${source}:stop:${index}:0']\ntrusted_hash = "stale-person"\nenabled = false\n`).join("\n");
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP, ours()] } }) });
    const a = adapter(m.fs);
    a.removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP]);
    for (const source of sources) {
      expect(state(m.store[CONFIG]!)[`${source}:stop:${index}:0`]).toEqual({ trusted_hash: "stale-person", enabled: false });
    }
    expect(m.store[CONFIG]).toBe(config);
    const after = m.store[CONFIG];
    a.removeCodexActivityHooks();
    expect(m.store[CONFIG]).toBe(after);
  }));

  it.each([false, true].flatMap(json => ['"""', "'''"].map(quote => ({ json, quote }))))(
    "carries a disable to source aliases without changing a $quote note (JSON: $json)", ({ json, quote }) => {
      const file = json ? HOOKS : CONFIG;
      const basename = json ? "hooks.json" : "config.toml";
      const resolved = `/storage/${basename}`;
      const sources = [file, `/resolved/home/${basename}`, resolved];
      const note = `note = ${quote}\nenabled = true\n[example_only]\nenabled = false\n${quote}\n`;
      const config = `[hooks.state."${file}:stop:0:0"]\nenabled = false\n\n`
        + sources.slice(1).map(source => `[hooks.state."${source}:stop:0:0"]\n${note}`).join("\n");
      const realpath = vi.spyOn(nodeFs.realpathSync, "native").mockImplementation(path => {
        if (path === HOME) return "/resolved/home";
        if (path === file) return resolved;
        throw new Error("fixture path not linked");
      });
      try {
        const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config,
          ...(json ? { [HOOKS]: JSON.stringify({ hooks: {} }) } : {}) });
        const a = adapter(m.fs);
        a.ensureCodexActivityHooks();
        const written = m.store[CONFIG]!;
        for (const source of sources) {
          expect(state(written)[`${source}:stop:0:0`]).toMatchObject({ enabled: false });
        }
        for (const source of sources.slice(1)) {
          expect(state(written)[`${source}:stop:0:0`]?.note).toBe("enabled = true\n[example_only]\nenabled = false\n");
        }
        expect(written.split(note)).toHaveLength(3);
        if (json) expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([ours()]);
        a.ensureCodexActivityHooks();
        expect(m.store[CONFIG]).toBe(written);
      } finally { realpath.mockRestore(); }
    });

  it("the same move finds trust tables Codex saved with literal-quoted keys (#2029)", () => {
    const later = { hooks: [{ type: "command", command: "echo later", timeout: 7 }] };
    const config = `model = "gpt"\n\n[hooks.state.'${HOOKS}:stop:1:0']\ntrusted_hash = 'openrig-old'\n\n`
      + `[hooks.state.'${HOOKS}:stop:2:0']\ntrusted_hash = 'person-hash'\nenabled = false\n`;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP, ours(), later] } }) });
    adapter(m.fs).removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, later]);
    const after = state(m.store[CONFIG]!);
    expect(after[`${HOOKS}:stop:1:0`]).toEqual({ trusted_hash: "person-hash", enabled: false });
    expect(after[`${HOOKS}:stop:2:0`]).toBeUndefined();
  });

  it("a config the trust write would make invalid leaves both files untouched (F3)", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Valid TOML: an inline state table the line writer doesn't extend, on the key OpenRig would write.
    const config = `model = "gpt"\n\n[hooks.state]\n"${HOOKS}:stop:0:0" = { trusted_hash = "person-choice" }\n`;
    expect(() => parseToml(config)).not.toThrow();
    const json = JSON.stringify({ hooks: {} });
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: json });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[CONFIG]).toBe(config);
    expect(m.store[HOOKS]).toBe(json);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("left untouched"));
    spy.mockRestore();
  });

  it.each(['"trusted_hash"', "'trusted_hash'"])("updates a quoted JSON hook trust field %s and keeps the person's choice", (field) => {
    const key = `${HOOKS}:stop:1:0`;
    const config = `model = "gpt"\n\n[hooks.state."${key}"]\n${field} = "old"\nenabled = true\n`;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP] } }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, ours()]);
    expect(state(m.store[CONFIG]!)[key]).toEqual({ trusted_hash: trustOf("Stop", 1).hash, enabled: true });
    expect(parseToml(m.store[CONFIG]!).model).toBe("gpt");
    const after = m.store[CONFIG];
    a.ensureCodexActivityHooks();
    expect(m.store[CONFIG]).toBe(after);
  });

  it.each(['"""', "'''"])("provisions JSON hooks without rewriting quoted examples in a %s note", (quote) => {
    const key = `${HOOKS}:stop:1:0`;
    const note = `note = ${quote}\n"trusted_hash" = "double example"\n 'trusted_hash' = "literal example"\n${quote}\n`;
    const config = `model = "gpt"\n\n[hooks.state."${key}"]\n${note}trusted_hash = "old"\nenabled = true\n`;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP] } }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, ours()]);
    expect(m.store[CONFIG]).toContain(note);
    expect(state(m.store[CONFIG]!)[key]).toEqual({ trusted_hash: trustOf("Stop", 1).hash, enabled: true,
      note: '"trusted_hash" = "double example"\n \'trusted_hash\' = "literal example"\n' });
    const after = m.store[CONFIG];
    a.ensureCodexActivityHooks();
    expect(m.store[CONFIG]).toBe(after);
  });

  it("a person's own relay with the same file name and label is theirs: kept, and OpenRig's is added (F4)", () => {
    const theirs = { hooks: [{ type: "command", command: 'node "/home/test/tools/activity-relay.cjs"', timeout: 19, statusMessage: "OpenRig activity" }] };
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: JSON.stringify({ hooks: { Stop: [theirs] } }) });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([theirs, ours()]);
    a.removeCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([theirs]);
  });
});

// #4269: a captured disable survives storage failures and TOML the line writer cannot extend.
describe("captured disable write failures", () => {
  it.each([false, true].flatMap(json => ["write failure", "foreign record"].map(failure => ({ json, failure }))))(
    "keeps native groups and state when parking fails ($json, $failure)", ({ json, failure }) => {
      const m = mockCodexFs({ [RELAY]: "// relay", ...(json ? { [HOOKS]: JSON.stringify({ hooks: {} }) } : {}) });
      const a = adapter(m.fs);
      a.ensureCodexActivityHooks();
      const source = json ? HOOKS : CONFIG;
      m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${source}:stop:0:0"]\n`,
        `[hooks.state."${source}:stop:0:0"]\nenabled = false\n`);
      const config = m.store[CONFIG], hooks = m.store[HOOKS];
      if (failure === "foreign record") m.store[DISABLES] = '{"schema":9,"anotherApplication":true}';
      else vi.mocked(ownedRecords.writeOwnedCodexRecord).mockImplementation(() => { throw new Error("injected park write failure"); });
      const saved = m.store[DISABLES];
      const warning = vi.spyOn(console, "error").mockImplementation(() => {});
      expect(() => a.removeCodexActivityHooks()).not.toThrow();
      expect(m.store[CONFIG]).toBe(config);
      expect(m.store[HOOKS]).toBe(hooks);
      expect(m.store[DISABLES]).toBe(saved);
      expect(state(m.store[CONFIG]!)[`${source}:stop:0:0`]?.enabled).toBe(false);
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("choice write warning"));
    });

  it.each(["inline", "dotted"])("keeps an unapplied parked disable in %s native state", form => {
    const m = mockCodexFs({ [RELAY]: "// relay" });
    const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    const original = m.store[CONFIG]!;
    const key = `${CONFIG}:stop:0:0`;
    const hash = state(original)[key]!.trusted_hash;
    const table = `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}`;
    const entry = form === "inline"
      ? `${JSON.stringify(key)} = { trusted_hash = ${JSON.stringify(hash)} }`
      : `${JSON.stringify(key)}.trusted_hash = ${JSON.stringify(hash)}`;
    expect(original).toContain(table);
    m.store[CONFIG] = original.replace(table, `[hooks.state]\n${entry}`);
    const parked = `${JSON.stringify({ schema: 1, disabledEvents: ["Stop"] }, null, 2)}\n`;
    m.store[DISABLES] = parked;
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[key]?.enabled).toBeUndefined();
    expect(m.store[DISABLES]).toBe(parked);
    // Once the same entry is writable, the pending choice is applied and consumed.
    m.store[CONFIG] = original;
    a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[key]?.enabled).toBe(false);
    expect(m.store[DISABLES]).toBeUndefined();
  });
});

// Continue the handler-based source selection from cmgramse's #3878, with removal/state composition from #4269.
describe("Codex activity source selection carries OpenRig's choices", () => {
  const userInline = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo inline person"\n';
  it.each(['{}', JSON.stringify({ hooks: { SessionStart: [{ hooks: [] }] } })])(
    "keeps the person's inline source beside empty JSON %s", json => {
      const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: userInline, [HOOKS]: json });
      const a = adapter(m.fs); a.ensureCodexActivityHooks();
      expect(m.store[HOOKS]).toBe(json);
      expect(m.store[CONFIG]).toContain(userInline.trimEnd());
      expect(m.store[CONFIG]).toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
      expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.trusted_hash).toBeTypeOf("string");
      const writes = m.writes.length; a.ensureCodexActivityHooks(); expect(m.writes.length).toBe(writes);
    });
  it("moves a previously provisioned JSON group to the person's inline source, carrying its disable", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: userInline + `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [ours()] } }) });
    const a = adapter(m.fs); a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toBeUndefined();
    expect((parseToml(m.store[CONFIG]!).hooks as { Stop: unknown[] }).Stop).toHaveLength(2);
    expect(m.store[CONFIG]).toContain(userInline.trimEnd());
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(false);
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:0:0`]).toBeUndefined();
    expect(m.store[DISABLES]).toBeUndefined();
    const writes = m.writes.length; a.ensureCodexActivityHooks(); expect(m.writes.length).toBe(writes);
  });
  it("keeps both sets of the person's hooks and still refreshes OpenRig in JSON", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: userInline,
      [HOOKS]: JSON.stringify({ hooks: { Stop: [USER_GROUP] } }) });
    const a = adapter(m.fs); a.ensureCodexActivityHooks();
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, ours()]);
    expect(m.store[CONFIG]).toContain(userInline.trimEnd());
    expect(m.store[CONFIG]).not.toContain("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS");
  });
  it("moves the later inline person's trust and choice when OpenRig moves to JSON", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" }); const a = adapter(m.fs); a.ensureCodexActivityHooks();
    m.store[CONFIG] += userInline + `\n[hooks.state."${CONFIG}:stop:1:0"]\ntrusted_hash = "person"\nenabled = true\n`;
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:0:0"]\n`, `[hooks.state."${CONFIG}:stop:0:0"]\nenabled = false\n`);
    m.store[HOOKS] = JSON.stringify({ hooks: { Stop: [USER_GROUP] } }); a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]).toEqual({ trusted_hash: "person", enabled: true });
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]).toBeUndefined();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]?.enabled).toBe(false);
    expect((parseToml(m.store[CONFIG]!).hooks as { Stop: unknown[] }).Stop).toHaveLength(1);
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP, ours()]);
  });
  it("keeps the destination inline enable over an old JSON disable", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: userInline });const a = adapter(m.fs);a.ensureCodexActivityHooks();
    m.store[CONFIG] += `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`;
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:1:0"]\n`, `[hooks.state."${CONFIG}:stop:1:0"]\nenabled = true\n`);
    m.store[HOOKS] = JSON.stringify({ hooks: { Stop: [ours()] } });a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(true);
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toBeUndefined();expect(m.store[DISABLES]).toBeUndefined();
  });
  it("keeps a disable through removal, source change and a later native re-enable", () => {
    const m = mockCodexFs({ [RELAY]: "// relay", [HOOKS]: '{}' });const a = adapter(m.fs);a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${HOOKS}:stop:0:0"]\n`, `[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`);
    a.removeCodexActivityHooks();m.store[CONFIG] += userInline;a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(false);
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:1:0"]\nenabled = false\n`, `[hooks.state."${CONFIG}:stop:1:0"]\nenabled = true\n`);
    a.removeCodexActivityHooks();m.store[HOOKS] = JSON.stringify({ hooks: { Stop: [USER_GROUP] } });a.ensureCodexActivityHooks();
    expect(state(m.store[CONFIG]!)[`${HOOKS}:stop:1:0`]?.enabled).not.toBe(false);expect(m.store[DISABLES]).toBeUndefined();
    expect((parseToml(m.store[CONFIG]!).hooks as { Stop: unknown[] }).Stop).toHaveLength(1);
  });
  it("keeps the only disabled copy when parking its choice fails during a source move", () => {
    const config = userInline + `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`;
    const json = JSON.stringify({ hooks: { Stop: [ours()] } });const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: json });
    vi.mocked(ownedRecords.writeOwnedCodexRecord).mockImplementationOnce(() => { throw new Error("fixture parking failure"); });
    const warning = vi.spyOn(console,"error").mockImplementation(() => {});adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[CONFIG]).toBe(config);expect(m.store[HOOKS]).toBe(json);expect(warning).toHaveBeenCalled();
  });
});


describe("activity source migration failures", () => {
  it.each([false, true])("provisions static TOML arrays (moving JSON: %s)", moving => {
    const person = '[hooks]\nStop = [\n  { hooks = [{ type = "command", command = "echo static person", timeout = 10 }] },\n]\n';
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: person,
      ...(moving ? { [HOOKS]: JSON.stringify({ hooks: { Stop: [ours()] } }) } : {}) });
    const a = adapter(m.fs); a.ensureCodexActivityHooks();
    const doc = parseToml(m.store[CONFIG]!);
    expect((doc.hooks as { Stop: unknown[] }).Stop).toEqual([
      { hooks: [{ type: "command", command: "echo static person", timeout: 10 }] },
      { hooks: [{ type: "command", command: `node "${RELAY}"`, timeout: 5 }] },
    ]);
    if (moving) expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toBeUndefined();
    const written = m.writes.length; a.ensureCodexActivityHooks(); expect(m.writes).toHaveLength(written);
    a.removeCodexActivityHooks();
    expect((parseToml(m.store[CONFIG]!).hooks as { Stop: unknown[] }).Stop).toEqual([
      { hooks: [{ type: "command", command: "echo static person", timeout: 10 }] },
    ]);
  });

  it("keeps the source when a complete destination cannot be validated", () => {
    const config = 'features = true\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo person"\n';
    const json = JSON.stringify({ hooks: { Stop: [ours()] } });
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: json });
    adapter(m.fs).ensureCodexActivityHooks();
    expect(m.store[HOOKS]).toBe(json);
    expect(m.store[CONFIG]).toBe(config);
  });

  it("restores the prior parked record if inline removal cannot be written", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" }); const a = adapter(m.fs); a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:stop:0:0"]\n`, `[hooks.state."${CONFIG}:stop:0:0"]\nenabled = false\n`);
    const original = m.store[CONFIG];
    const saved = '{"schema":1,"disabledEvents":["PermissionRequest"]}\n'; m.store[DISABLES] = saved;
    vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
      if (file === CONFIG) throw new Error("fixture config write failure");
      m.store[file] = content;
    });
    try { a.removeCodexActivityHooks(); } catch { /* Config failure may be reported to the caller. */ }
    expect(m.store[CONFIG]).toBe(original);
    expect(m.store[DISABLES]).toBe(saved);
  });

  it("keeps only choices whose JSON groups were removed when the config write fails", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" }); const a = adapter(m.fs); a.ensureCodexActivityHooks();
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${CONFIG}:session_start:0:0"]\n`, `[hooks.state."${CONFIG}:session_start:0:0"]\nenabled = false\n`)
      + `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`;
    m.store[HOOKS] = JSON.stringify({ hooks: { Stop: [ours()] } });
    vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
      if (file === CONFIG) throw new Error("fixture config write failure");
      m.store[file] = content;
    });
    try { a.removeCodexActivityHooks(); } catch { /* JSON was removed, config was not. */ }
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toBeUndefined();
    expect(JSON.parse(m.store[DISABLES]!).disabledEvents).toEqual(["Stop"]);
  });
});


describe("static hook key spellings", () => {
  it.each([
    '[hooks]\n"Stop" = [{ hooks = [{ type = "command", command = "echo static" }] }]\n',
    'hooks.Stop = [{ hooks = [{ type = "command", command = "echo static" }] }]\n',
    "[hooks]\n'Stop' = [\n# person's array comment\n{ hooks = [{ type = 'command', command = 'echo static' }] }\n]\n",
    '[hooks]\nStop = []\n',
  ])("keeps static event values while adding its own hooks: %s", config => {
    const before = (parseToml(config).hooks as { Stop: unknown[] }).Stop;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, ...(before.length ? { [HOOKS]: '{"hooks":{}}' } : {}) });
    const a = adapter(m.fs); a.ensureCodexActivityHooks();
    expect((parseToml(m.store[CONFIG]!).hooks as { Stop: unknown[] }).Stop).toEqual([
      ...before, { hooks: [{ type: "command", command: `node "${RELAY}"`, timeout: 5 }] },
    ]);
    const saved = m.store[CONFIG]; a.ensureCodexActivityHooks(); expect(m.store[CONFIG]).toBe(saved);
    a.removeCodexActivityHooks();
    expect((parseToml(m.store[CONFIG]!).hooks as { Stop?: unknown[] } | undefined)?.Stop ?? []).toEqual(before);
  });
});


describe("partial unmarked inline activity hooks", () => {
  it.each([false, true])("fills all four events before moving JSON (disabled Stop: %s)", disabled => {
    const person = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo person"\ntimeout = 10\n';
    const partial = `\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = 'node "${RELAY}"'\ntimeout = 5\n`;
    const choice = disabled ? `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n` : "";
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: person + partial + choice,
      [HOOKS]: JSON.stringify({ hooks: Object.fromEntries(EVENTS.map(event => [event, [ours()]])) }) });
    const a = adapter(m.fs); a.ensureCodexActivityHooks();
    const hooks = parseToml(m.store[CONFIG]!).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
    for (const event of EVENTS) {
      expect(hooks[event]?.filter(group => group.hooks[0]?.command === `node "${RELAY}"`)).toHaveLength(1);
      expect(JSON.parse(m.store[HOOKS]!).hooks[event]).toBeUndefined();
    }
    expect(hooks.Stop![0]!.hooks[0]!.command).toBe("echo person");
    expect(hooks.SessionStart).toHaveLength(1);
    if (disabled) expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(false);
    const saved = m.store[CONFIG]; a.ensureCodexActivityHooks(); expect(m.store[CONFIG]).toBe(saved);
  });
});


describe("a JSON preference cannot strand unmarked inline hooks", () => {
  it.each(["empty", "person", "person-and-openrig"].flatMap(json => [false, true].map(disabled => ({ json, disabled }))))(
    "completes retained inline events ($json, disabled: $disabled)", ({ json, disabled }) => {
      const partial = `[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = 'node "${RELAY}"'\ntimeout = 5\n`;
      const nativeChoice = disabled ? `\n[hooks.state."${CONFIG}:session_start:0:0"]\nenabled = false\n` : "";
      const document = json === "empty" ? {} : { hooks: { SessionStart: [USER_GROUP],
        ...(json === "person-and-openrig" ? Object.fromEntries(EVENTS.map(event => [event, event === "SessionStart" ? [USER_GROUP, ours()] : [ours()]])) : {}) } };
      const original = JSON.stringify(document);
      const jsonChoice = disabled && json === "person-and-openrig" ? `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n` : "";
      const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: partial + nativeChoice + jsonChoice, [HOOKS]: original });
      const a = adapter(m.fs); a.ensureCodexActivityHooks();
      const inline = parseToml(m.store[CONFIG]!).hooks as Record<string, Array<{ hooks: Array<{ command: string }> }>>;
      const savedJson = JSON.parse(m.store[HOOKS]!).hooks ?? {};
      for (const event of EVENTS) {
        expect(inline[event]?.filter(group => group.hooks[0]?.command === `node "${RELAY}"`)).toHaveLength(1);
        expect(savedJson[event]?.filter((group: unknown) => JSON.stringify(group) === JSON.stringify(ours())) ?? []).toHaveLength(0);
      }
      if (json !== "empty") expect(savedJson.SessionStart).toEqual([USER_GROUP]);
      else expect(m.store[HOOKS]).toBe(original);
      if (disabled) expect(state(m.store[CONFIG]!)[`${CONFIG}:session_start:0:0`]?.enabled).toBe(false);
      if (jsonChoice) expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:0:0`]?.enabled).toBe(false);
      expect(m.store[CONFIG]).toContain(partial.trimEnd());
      const saved = m.store[CONFIG]; const written = m.writes.length;
      a.ensureCodexActivityHooks(); expect(m.store[CONFIG]).toBe(saved); expect(m.writes).toHaveLength(written);
    });
});


describe("source migration keeps the working hooks across a failed destination write", () => {
  it.each(["json-unwritable", "json-wrote-then-threw", "json-trust-write-fails", "inline-write-fails"])(
    "restores source and choices: %s", failure => {
      const m = mockCodexFs({ [RELAY]: "// relay", ...(failure === "inline-write-fails" ? { [HOOKS]: '{"hooks":{}}' } : {}) });
      const a = adapter(m.fs); a.ensureCodexActivityHooks();
      const source = failure === "inline-write-fails" ? HOOKS : CONFIG;
      m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${source}:stop:0:0"]\n`, `[hooks.state."${source}:stop:0:0"]\nenabled = false\n`);
      if (failure === "inline-write-fails") m.store[CONFIG] += '\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo person"\n';
      else m.store[HOOKS] = JSON.stringify({ hooks: { SessionStart: [USER_GROUP] } });
      m.store[DISABLES] = '{"schema":1,"disabledEvents":["PermissionRequest"]}\n';
      const before = Object.fromEntries([CONFIG, HOOKS, DISABLES].map(file => [file, m.store[file]]));
      vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
        if (file === HOOKS && failure === "json-unwritable") throw new Error("fixture hooks.json is unwritable");
        if (file === HOOKS && failure === "json-wrote-then-threw" && content !== before[HOOKS]) {
          m.store[file] = content; throw new Error("fixture write committed before its error");
        }
        if (file === CONFIG && failure === "json-trust-write-fails" && content.includes(`${HOOKS}:session_start:`)) throw new Error("fixture JSON trust write fails");
        if (file === CONFIG && failure === "inline-write-fails" && content.includes("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS")) throw new Error("fixture inline write fails");
        m.store[file] = content;
      });
      try { a.ensureCodexActivityHooks(); } catch { /* The failed write may be reported to the caller. */ }
      for (const file of [CONFIG, HOOKS, DISABLES]) expect(m.store[file], file).toBe(before[file]);
    });
});

describe("a moved inline hook must already have its expected trust hash", () => {
  it.each([false, true].flatMap(enabled => [false, true].map(trusted => ({ enabled, trusted }))))(
    "keeps a native enabled choice (enabled: $enabled, trusted: $trusted)", ({ enabled, trusted }) => {
      const command = `node "${RELAY}"`;
      const destination = computeCodexHookTrust("Stop", { keySource: CONFIG, command, timeoutSec: 5, groupIndex: 1 });
      const personal = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo person"\n';
      const native = `[hooks.state]\n${JSON.stringify(destination.key)} = { enabled = ${enabled}${trusted ? `, trusted_hash = ${JSON.stringify(destination.hash)}` : ""} }\n`;
      const sourceTrust = EVENTS.map(event => { const { key, hash } = trustOf(event, 0); return `[hooks.state.${JSON.stringify(key)}]\ntrusted_hash = ${JSON.stringify(hash)}\n`; }).join("\n");
      const json = JSON.stringify({ hooks: Object.fromEntries(EVENTS.map(event => [event, [ours()]])) });
      const config = personal + native + sourceTrust;
      const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: json });
      adapter(m.fs).ensureCodexActivityHooks();
      expect(state(m.store[CONFIG]!)[destination.key]?.enabled).toBe(enabled);
      if (trusted) {
        expect(state(m.store[CONFIG]!)[destination.key]?.trusted_hash).toBe(destination.hash);
        expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toBeUndefined();
        expect((parseToml(m.store[CONFIG]!).hooks as { Stop: unknown[] }).Stop).toHaveLength(2);
      } else {
        expect(m.store[HOOKS]).toBe(json);
        expect(m.store[CONFIG]).toBe(config);
      }
    });
});

function duplicateStop(m: ReturnType<typeof mockCodexFs>, inside: boolean) {
  const extra = `\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = 'node "${RELAY}"'\ntimeout = 5\n\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo person"\ntimeout = 10\n`;
  if (inside) m.store[CONFIG] = m.store[CONFIG]!.replace("# END OPENRIG MANAGED ACTIVITY HOOKS", extra + "# END OPENRIG MANAGED ACTIVITY HOOKS");
  else m.store[CONFIG] += extra;
  m.store[CONFIG] += `\n[hooks.state."${CONFIG}:stop:1:0"]\nenabled = false\ntrusted_hash = "relay-one"\n\n[hooks.state."${CONFIG}:stop:2:0"]\nenabled = true\ntrusted_hash = "person-two"\n`;
}

describe("CR4 source-move guarantees", () => {
  it("keeps a managed relay's native position beside an existing unmarked copy", () => {
    const m = mockCodexFs({ [RELAY]: "// relay" }); const a = adapter(m.fs); a.ensureCodexActivityHooks();
    duplicateStop(m, false); a.ensureCodexActivityHooks();
    const groups = (parseToml(m.store[CONFIG]!).hooks as { Stop: Array<{ hooks: Array<{ command: string }> }> }).Stop;
    expect(groups.map(group => group.hooks[0]?.command)).toEqual([`node "${RELAY}"`, `node "${RELAY}"`, "echo person"]);
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:1:0`]?.enabled).toBe(false);
    expect(state(m.store[CONFIG]!)[`${CONFIG}:stop:2:0`]).toEqual({ enabled: true, trusted_hash: "person-two" });
  });

  it.each([undefined, false, true])("requires a carried disable unless the destination has an explicit choice (%s)", enabled => {
    const command = `node "${RELAY}"`;
    const dest = computeCodexHookTrust("Stop", { keySource: CONFIG, command, timeoutSec: 5, groupIndex: 1 });
    const personal = '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "echo person"\n';
    const native = `[hooks.state]\n${JSON.stringify(dest.key)} = { trusted_hash = ${JSON.stringify(dest.hash)}${enabled === undefined ? "" : `, enabled = ${enabled}`} }\n`;
    const config = personal + native + `\n[hooks.state."${HOOKS}:stop:0:0"]\nenabled = false\n`;
    const json = JSON.stringify({ hooks: Object.fromEntries(EVENTS.map(event => [event, [ours()]])) });
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [HOOKS]: json }); const a = adapter(m.fs);
    a.ensureCodexActivityHooks();
    if (enabled === undefined) {
      expect(m.store[CONFIG]).toBe(config); expect(m.store[HOOKS]).toBe(json);
    } else {
      expect(state(m.store[CONFIG]!)[dest.key]?.enabled).toBe(enabled);
      expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toBeUndefined();
    }
  });

  it.each(["inline", "json"] as const)("rolls back a %s source removal that commits before reporting failure", source => {
    const m = mockCodexFs({ [RELAY]: "// relay", ...(source === "json" ? { [HOOKS]: '{"hooks":{}}' } : {}) });
    const a = adapter(m.fs); a.ensureCodexActivityHooks();
    const nativeSource = source === "inline" ? CONFIG : HOOKS;
    m.store[CONFIG] = m.store[CONFIG]!.replace(`[hooks.state."${nativeSource}:stop:0:0"]\n`, `[hooks.state."${nativeSource}:stop:0:0"]\nenabled = false\n`);
    if (source === "inline") m.store[HOOKS] = JSON.stringify({ hooks: { SessionStart: [USER_GROUP] } });
    else {
      const doc = JSON.parse(m.store[HOOKS]!); doc.hooks.Stop.push(USER_GROUP); m.store[HOOKS] = JSON.stringify(doc);
      m.store[CONFIG] += `\n[[hooks.SessionStart]]\n[[hooks.SessionStart.hooks]]\ntype = "command"\ncommand = 'node "${RELAY}"'\ntimeout = 5\n\n[hooks.state."${HOOKS}:stop:1:0"]\nenabled = true\ntrusted_hash = "personal-one"\n`;
    }
    const before = Object.fromEntries([CONFIG, HOOKS, DISABLES].map(file => [file, m.store[file]])); let injected = false;
    vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
      m.store[file] = content;
      const removing = source === "inline" ? file === CONFIG && !content.includes("# BEGIN OPENRIG MANAGED ACTIVITY HOOKS") : file === HOOKS && !Object.values(JSON.parse(content).hooks).some((groups: unknown) => JSON.stringify(groups).includes("OpenRig activity"));
      if (!injected && removing) { injected = true; throw new Error("fixture source removal committed before error"); }
    });
    try { a.ensureCodexActivityHooks(); } catch { /* Migration may report the failed source write. */ }
    expect(injected).toBe(true);
    for (const file of [CONFIG, HOOKS, DISABLES]) expect(m.store[file], file).toBe(before[file]);
  });
});
