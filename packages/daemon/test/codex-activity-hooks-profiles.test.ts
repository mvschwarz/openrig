import { afterEach, describe, it, expect, vi } from "vitest";
import nodeFs from "node:fs";
import os from "node:os";
import nodePath from "node:path";
import { parse as parseToml } from "smol-toml";
import * as ownedRecords from "../src/domain/codex-owned-plugin-trust.js";
import { CodexRuntimeAdapter, type CodexAdapterFsOps } from "../src/adapters/codex-runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

afterEach(() => vi.restoreAllMocks());

const RELAY = "/daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs";
const HOME = "/home/test/.codex";
const CONFIG = `${HOME}/config.toml`;
const HOOKS = `${HOME}/hooks.json`;
const DISABLES = `${HOME}/.openrig-activity-hook-disables.json`;
const BEGIN = "# BEGIN OPENRIG MANAGED ACTIVITY HOOKS";
const END = "# END OPENRIG MANAGED ACTIVITY HOOKS";

const USER_GROUP = { matcher: "startup", hooks: [{ type: "command", command: "echo hello", timeout: 10 }] };
const OURS_JSON = { hooks: [{ type: "command", command: `node "${RELAY}"`, timeout: 5, statusMessage: "OpenRig activity" }] };

function mockCodexFs(files?: Record<string, string>, options?: { omitListFiles?: boolean }) {
  const store: Record<string, string> = { ...files };
  const writes: string[] = [];
  vi.spyOn(ownedRecords, "readOwnedCodexRecord").mockImplementation((file) => store[file]);
  vi.spyOn(ownedRecords, "writeOwnedCodexRecord").mockImplementation((file, content) => {
    if (store[file] === content) return;
    writes.push(file);
    if (content === undefined) delete store[file];
    else store[file] = content;
  });
  const fs: CodexAdapterFsOps = {
    readFile: (p) => { if (p in store) return store[p]!; throw new Error(`Not found: ${p}`); },
    writeFile: (p, c) => { writes.push(p); store[p] = c; },
    exists: (p) => p in store,
    mkdirp: () => {},
    homedir: "/home/test",
    ...(options?.omitListFiles ? {} : {
      listFiles: (dir) => {
        const prefix = `${dir.replace(/\/+$/, "")}/`;
        return Object.keys(store)
          .filter((p) => p.startsWith(prefix))
          .map((p) => p.slice(prefix.length))
          .sort();
      },
    }),
  };
  return { fs, store, writes };
}

const adapter = (fs: CodexAdapterFsOps, relay = RELAY) =>
  new CodexRuntimeAdapter({ tmux: { sendText: vi.fn() } as unknown as TmuxAdapter, fsOps: fs, activityRelayPath: relay });

const state = (tomlText: string) =>
  (parseToml(tomlText) as { hooks?: { state?: Record<string, Record<string, unknown>> } }).hooks?.state ?? {};

function inlineOpenRigBlock(events: string[]): string {
  const stanzas = events
    .map((ev) => `[[hooks.${ev}]]\n[[hooks.${ev}.hooks]]\ntype = "command"\ncommand = "node \\"${RELAY}\\""\ntimeout = 5`)
    .join("\n\n");
  return `${BEGIN}\n${stanzas}\n${END}\n`;
}

function userInlineStop(cmd: string): string {
  return `[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = ${JSON.stringify(cmd)}\n`;
}

describe("Codex activity hooks profile [hooks.state] rekeying", () => {
  it("moves [hooks.state] choices in a profile <name>.config.toml on inline removal and does not park profile disables", () => {
    const resolvedConfig = "/real/home/test/.codex/target.config.toml";
    vi.spyOn(nodeFs.realpathSync, "native").mockImplementation((p) => {
      if (String(p) === CONFIG) return resolvedConfig;
      if (String(p) === HOME) return "/real/home/test/.codex";
      return String(p);
    });

    const config = [
      userInlineStop("echo first"),
      inlineOpenRigBlock(["Stop"]),
      userInlineStop("echo later"),
    ].join("\n");

    const workProfile = `${HOME}/work.config.toml`;
    const workContent = [
      'model = "gpt-5"\n',
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]`,
      'trusted_hash = "abc123"\n',
      `[hooks.state.'${resolvedConfig}:stop:2:0']`,
      "enabled = false",
      'trusted_hash = "def456"\n',
    ].join("\n");

    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [workProfile]: workContent });
    adapter(m.fs).removeCodexActivityHooks();

    // OpenRig's inline block is removed from config.toml.
    expect(m.store[CONFIG]).not.toContain(BEGIN);
    // Profile state: index 0 (before) stays 0; index 1 (OpenRig) is dropped; index 2 (later) moves to 1.
    const workState = state(m.store[workProfile]!);
    expect(workState[`${CONFIG}:stop:0:0`]).toEqual({ enabled: false });
    expect(workState[`${CONFIG}:stop:1:0`]).toEqual({ trusted_hash: "abc123" });
    expect(workState[`${CONFIG}:stop:2:0`]).toBeUndefined();
    expect(workState[`${resolvedConfig}:stop:1:0`]).toEqual({ enabled: false, trusted_hash: "def456" });
    expect(workState[`${resolvedConfig}:stop:2:0`]).toBeUndefined();
    // Profile's enabled = false on OpenRig's hook is NOT parked into .openrig-activity-hook-disables.json.
    expect(m.store[DISABLES]).toBeUndefined();
  });

  it("updates multiple profiles together and leaves unrelated files, subdirectories, and before-only profiles untouched", () => {
    const config = [
      userInlineStop("echo before"),
      inlineOpenRigBlock(["Stop"]),
      userInlineStop("echo after"),
    ].join("\n");

    const workProfile = `${HOME}/work.config.toml`;
    const reviewProfile = `${HOME}/review.config.toml`;
    const beforeOnlyProfile = `${HOME}/before-only.config.toml`;
    const dotConfig = `${HOME}/.config.toml`;
    const subProfile = `${HOME}/sub/nested.config.toml`;
    const unrelated = `${HOME}/notes.toml`;

    const beforeOnlyContent = `[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]\nenabled = false\n`;
    const dotConfigContent = `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]\nenabled = false\n`;
    const subContent = `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]\nenabled = false\n`;
    const unrelatedContent = `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]\nenabled = false\n`;

    const m = mockCodexFs({
      [RELAY]: "// relay",
      [CONFIG]: config,
      [workProfile]: `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]\nenabled = false\n`,
      [reviewProfile]: `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]\ntrusted_hash = "rev1"\n`,
      [beforeOnlyProfile]: beforeOnlyContent,
      [dotConfig]: dotConfigContent,
      [subProfile]: subContent,
      [unrelated]: unrelatedContent,
    });

    adapter(m.fs).removeCodexActivityHooks();

    expect(state(m.store[workProfile]!)[`${CONFIG}:stop:1:0`]).toEqual({ enabled: false });
    expect(state(m.store[reviewProfile]!)[`${CONFIG}:stop:1:0`]).toEqual({ trusted_hash: "rev1" });
    expect(m.store[beforeOnlyProfile]).toBe(beforeOnlyContent);
    expect(m.store[dotConfig]).toBe(dotConfigContent);
    expect(m.store[subProfile]).toBe(subContent);
    expect(m.store[unrelated]).toBe(unrelatedContent);
    expect(m.writes).not.toContain(beforeOnlyProfile);
    expect(m.writes).not.toContain(dotConfig);
    expect(m.writes).not.toContain(subProfile);
    expect(m.writes).not.toContain(unrelated);
  });

  it("works cleanly with no profile files or omitted listFiles, and is idempotent", () => {
    const config = [inlineOpenRigBlock(["Stop"]), userInlineStop("echo after")].join("\n");
    const m1 = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config }, { omitListFiles: true });
    adapter(m1.fs).removeCodexActivityHooks();
    expect(m1.store[CONFIG]).not.toContain(BEGIN);
    const writesAfterFirst = m1.writes.length;
    adapter(m1.fs).removeCodexActivityHooks();
    expect(m1.writes.length).toBe(writesAfterFirst);

    const m2 = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config });
    adapter(m2.fs).removeCodexActivityHooks();
    expect(m2.store[CONFIG]).not.toContain(BEGIN);
    const writes2 = m2.writes.length;
    adapter(m2.fs).removeCodexActivityHooks();
    expect(m2.writes.length).toBe(writes2);
  });

  it("fails closed when a profile has malformed TOML or an inline/dotted [hooks.state] table on a moved key", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = [inlineOpenRigBlock(["Stop"]), userInlineStop("echo after")].join("\n");
    const workProfile = `${HOME}/work.config.toml`;
    const otherProfile = `${HOME}/other.config.toml`;
    const otherContent = `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]\nenabled = false\n`;

    // Malformed TOML in work.config.toml
    const malformed = "not = [valid toml\n";
    const m1 = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [workProfile]: malformed, [otherProfile]: otherContent });
    adapter(m1.fs).removeCodexActivityHooks();
    expect(m1.store[CONFIG]).toBe(config);
    expect(m1.store[workProfile]).toBe(malformed);
    expect(m1.store[otherProfile]).toBe(otherContent);
    expect(m1.writes).toEqual([]);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("left untouched"));

    spy.mockClear();

    // Inline/dotted [hooks.state] table on a moved key in work.config.toml
    const dotted = `[hooks]\nstate.${JSON.stringify(`${CONFIG}:stop:1:0`)}.enabled = false\n`;
    const m2 = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [workProfile]: dotted, [otherProfile]: otherContent });
    adapter(m2.fs).removeCodexActivityHooks();
    expect(m2.store[CONFIG]).toBe(config);
    expect(m2.store[workProfile]).toBe(dotted);
    expect(m2.store[otherProfile]).toBe(otherContent);
    expect(m2.writes).toEqual([]);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("left untouched"));
  });

  it("moves profile [hooks.state] on hooks.json removal and rolls back on write failure", () => {
    const hooksJson = JSON.stringify({ hooks: { Stop: [OURS_JSON, USER_GROUP] } }, null, 2) + "\n";
    const workProfile = `${HOME}/work.config.toml`;
    const reviewProfile = `${HOME}/review.config.toml`;
    const workContent = [
      `[hooks.state.${JSON.stringify(`${HOOKS}:stop:0:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${HOOKS}:stop:1:0`)}]`,
      'trusted_hash = "u1"\n',
    ].join("\n");
    const reviewContent = `[hooks.state.${JSON.stringify(`${HOOKS}:stop:1:0`)}]\nenabled = false\n`;

    const m = mockCodexFs({
      [RELAY]: "// relay",
      [CONFIG]: 'model = "gpt"\n',
      [HOOKS]: hooksJson,
      [workProfile]: workContent,
      [reviewProfile]: reviewContent,
    });
    adapter(m.fs).removeCodexActivityHooks();

    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP]);
    expect(state(m.store[workProfile]!)[`${HOOKS}:stop:0:0`]).toEqual({ trusted_hash: "u1" });
    expect(state(m.store[workProfile]!)[`${HOOKS}:stop:1:0`]).toBeUndefined();
    expect(state(m.store[reviewProfile]!)[`${HOOKS}:stop:0:0`]).toEqual({ enabled: false });
    expect(m.store[DISABLES]).toBeUndefined();

    // Write failure on review.config.toml rolls back work.config.toml, hooks.json, and parked disables.
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const configWithDisable = `[hooks.state.${JSON.stringify(`${HOOKS}:stop:0:0`)}]\nenabled = false\n`;
    const mFail = mockCodexFs({
      [RELAY]: "// relay",
      [CONFIG]: configWithDisable,
      [HOOKS]: hooksJson,
      [workProfile]: workContent,
      [reviewProfile]: reviewContent,
    });
    vi.spyOn(mFail.fs, "writeFile").mockImplementation((file, content) => {
      if (file === reviewProfile) throw new Error("disk full");
      mFail.writes.push(file);
      mFail.store[file] = content;
    });

    adapter(mFail.fs).removeCodexActivityHooks();
    expect(mFail.store[HOOKS]).toBe(hooksJson);
    expect(mFail.store[workProfile]).toBe(workContent);
    expect(mFail.store[reviewProfile]).toBe(reviewContent);
    expect(mFail.store[DISABLES]).toBeUndefined();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("left untouched"));
  });

  it("moves profile [hooks.state] during ensureCodexActivityHooks source move and rolls back profiles on failure", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Moving from inline config.toml to hooks.json: OpenRig is at index 0, user hook at index 1.
    // hooks.json already has a user hook so ensureCodexActivityHooks prefers JSON (useJson = true).
    const config = [inlineOpenRigBlock(["Stop"]), userInlineStop("echo user")].join("\n");
    const workProfile = `${HOME}/work.config.toml`;
    const workContent = `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]\ntrusted_hash = "keep"\n`;
    const hooksJson = JSON.stringify({ hooks: { Stop: [USER_GROUP] } }, null, 2) + "\n";

    // Happy path: source move updates work.config.toml too.
    const mOk = mockCodexFs({
      [RELAY]: "// relay",
      [CONFIG]: config,
      [HOOKS]: hooksJson,
      [workProfile]: workContent,
    });
    adapter(mOk.fs).ensureCodexActivityHooks();
    expect(mOk.store[CONFIG]).not.toContain(BEGIN);
    expect(state(mOk.store[workProfile]!)[`${CONFIG}:stop:0:0`]).toEqual({ trusted_hash: "keep" });
    expect(state(mOk.store[workProfile]!)[`${CONFIG}:stop:1:0`]).toBeUndefined();

    // Failure path: if writing work.config.toml fails after config.toml and hooks.json were written, all three roll back.
    const mFail = mockCodexFs({
      [RELAY]: "// relay",
      [CONFIG]: config,
      [HOOKS]: hooksJson,
      [workProfile]: workContent,
    });
    const origWrite = mFail.fs.writeFile;
    vi.spyOn(mFail.fs, "writeFile").mockImplementation((file, content) => {
      if (file === workProfile) throw new Error("profile write error");
      origWrite(file, content);
    });
    adapter(mFail.fs).ensureCodexActivityHooks();
    expect(mFail.store[CONFIG]).toBe(config);
    expect(mFail.store[HOOKS]).toBe(hooksJson);
    expect(mFail.store[workProfile]).toBe(workContent);
    spy.mockRestore();
  });

  it("handles in-order block with an OpenRig copy outside it (before and after) plus a later user hook", () => {
    const outsideCopy = userInlineStop(`node "${RELAY}"`).replace('command =', 'timeout = 5\ncommand =');
    // Test both: outside copy BEFORE the block (index 0), block (index 1), outside copy AFTER the block (index 2), user hook (index 3)
    const config = [
      outsideCopy,
      inlineOpenRigBlock(["Stop"]),
      outsideCopy,
      userInlineStop("echo user"),
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]`,
      'trusted_hash = "after-copy"\n',
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:3:0`)}]`,
      'trusted_hash = "user-hook"\n',
    ].join("\n");

    const workProfile = `${HOME}/work.config.toml`;
    const workContent = [
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]`,
      'trusted_hash = "prof-before"\n',
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]`,
      'trusted_hash = "prof-after"\n',
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:3:0`)}]`,
      "enabled = false\n",
    ].join("\n");

    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config, [workProfile]: workContent });
    adapter(m.fs).removeCodexActivityHooks();

    // Only the in-block hook (index 1) was removed.
    // Index 0 (outside before) stays 0; index 2 (outside after) moves to 1; index 3 (user) moves to 2.
    expect(m.store[CONFIG]).not.toContain(BEGIN);
    const cfgState = state(m.store[CONFIG]!);
    expect(cfgState[`${CONFIG}:stop:0:0`]).toEqual({ enabled: false });
    expect(cfgState[`${CONFIG}:stop:1:0`]).toEqual({ trusted_hash: "after-copy" });
    expect(cfgState[`${CONFIG}:stop:2:0`]).toEqual({ trusted_hash: "user-hook" });
    expect(cfgState[`${CONFIG}:stop:3:0`]).toBeUndefined();

    const profState = state(m.store[workProfile]!);
    expect(profState[`${CONFIG}:stop:0:0`]).toEqual({ trusted_hash: "prof-before" });
    expect(profState[`${CONFIG}:stop:1:0`]).toEqual({ trusted_hash: "prof-after" });
    expect(profState[`${CONFIG}:stop:2:0`]).toEqual({ enabled: false });
    expect(profState[`${CONFIG}:stop:3:0`]).toBeUndefined();

    // Only the removed in-block hook's enabled = false was parked in DISABLES (index 1).
    expect(JSON.parse(m.store[DISABLES]!).disabledEvents).toEqual(["Stop"]);
  });

  it("does not park enabled = false when only an outside copy has enabled = false and the in-block hook does not", () => {
    const outsideCopy = [
      "[[hooks.Stop]]",
      "[[hooks.Stop.hooks]]",
      'type = "command"',
      `command = "node \\"${RELAY}\\""`,
      "timeout = 5\n",
    ].join("\n");
    const config = [
      inlineOpenRigBlock(["Stop"]),
      outsideCopy,
      userInlineStop("echo user"),
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:0:0`)}]`,
      'trusted_hash = "in-block"\n',
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]`,
      "enabled = false\n",
      `[hooks.state.${JSON.stringify(`${CONFIG}:stop:2:0`)}]`,
      'trusted_hash = "user"\n',
    ].join("\n");

    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: config });
    adapter(m.fs).removeCodexActivityHooks();

    // In-block (0) removed, outside copy (1) -> 0, user (2) -> 1.
    const cfgState = state(m.store[CONFIG]!);
    expect(cfgState[`${CONFIG}:stop:0:0`]).toEqual({ enabled: false });
    expect(cfgState[`${CONFIG}:stop:1:0`]).toEqual({ trusted_hash: "user" });
    expect(cfgState[`${CONFIG}:stop:2:0`]).toBeUndefined();
    // Outside copy was NOT removed, so its enabled = false must NOT be parked.
    expect(m.store[DISABLES]).toBeUndefined();
  });

  it("excludes config.toml symlink target from profile list using real filesystem symlinks", () => {
    const tmp = nodeFs.mkdtempSync(nodePath.join(os.tmpdir(), "openrig-6045-"));
    try {
      const target = nodePath.join(tmp, "target.config.toml");
      const link = nodePath.join(tmp, "config.toml");
      const other = nodePath.join(tmp, "work.config.toml");
      const relay = nodePath.join(tmp, "activity-relay.cjs");
      nodeFs.writeFileSync(relay, "// relay");
      const rawCfg = [
        inlineOpenRigBlock(["Stop"]).replaceAll(RELAY, relay),
        userInlineStop("echo user"),
        `[hooks.state.${JSON.stringify(`${link}:stop:1:0`)}]`,
        'trusted_hash = "keep"\n',
      ].join("\n");
      nodeFs.writeFileSync(target, rawCfg);
      nodeFs.symlinkSync(target, link);
      nodeFs.writeFileSync(other, `[hooks.state.${JSON.stringify(`${link}:stop:1:0`)}]\nenabled = false\n`);
      const realFs: CodexAdapterFsOps = {
        readFile: (p) => nodeFs.readFileSync(p, "utf-8"),
        writeFile: (p, c) => nodeFs.writeFileSync(p, c, "utf-8"),
        exists: (p) => nodeFs.existsSync(p),
        mkdirp: (p) => nodeFs.mkdirSync(p, { recursive: true }),
        readdir: (d) => nodeFs.readdirSync(d),
        homedir: tmp,
      };
      const a = new CodexRuntimeAdapter({ tmux: { sendText: vi.fn() } as unknown as TmuxAdapter, fsOps: realFs, activityRelayPath: relay });
      a.removeCodexActivityHooks(tmp);
      const afterCfg = nodeFs.readFileSync(link, "utf-8");
      expect(afterCfg).not.toContain(BEGIN);
      expect(state(afterCfg)[`${link}:stop:0:0`]).toEqual({ trusted_hash: "keep" });
      expect(state(nodeFs.readFileSync(other, "utf-8"))[`${link}:stop:0:0`]).toEqual({ enabled: false });
    } finally {
      nodeFs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps hooks.json and profile rekeying consistent with existing contract when config.toml write fails after JSON removal", () => {
    const hooksJson = JSON.stringify({ hooks: { Stop: [OURS_JSON, USER_GROUP] } }, null, 2) + "\n";
    const workProfile = `${HOME}/work.config.toml`;
    const cfgContent = `[hooks.state.${JSON.stringify(`${HOOKS}:stop:0:0`)}]\nenabled = false\n[hooks.state.${JSON.stringify(`${HOOKS}:stop:1:0`)}]\ntrusted_hash = "c1"\n`;
    const profContent = `[hooks.state.${JSON.stringify(`${HOOKS}:stop:1:0`)}]\nenabled = false\n`;
    const m = mockCodexFs({ [RELAY]: "// relay", [CONFIG]: cfgContent, [HOOKS]: hooksJson, [workProfile]: profContent });
    const origWrite = m.fs.writeFile;
    vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
      if (file === CONFIG) throw new Error("config disk full");
      origWrite(file, content);
    });
    expect(() => adapter(m.fs).removeCodexActivityHooks()).toThrow("config disk full");
    expect(JSON.parse(m.store[HOOKS]!).hooks.Stop).toEqual([USER_GROUP]);
    expect(state(m.store[workProfile]!)[`${HOOKS}:stop:0:0`]).toEqual({ enabled: false });
    expect(m.store[CONFIG]).toBe(cfgContent);
    expect(JSON.parse(m.store[DISABLES]!).disabledEvents).toEqual(["Stop"]);
  });

  it("logs incomplete rollback instead of claiming left untouched when restore fails", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    const config = [inlineOpenRigBlock(["Stop"]), userInlineStop("echo after")].join("\n");
    const workProfile = `${HOME}/work.config.toml`;
    const m = mockCodexFs({
      [RELAY]: "// relay",
      [CONFIG]: config,
      [workProfile]: `[hooks.state.${JSON.stringify(`${CONFIG}:stop:1:0`)}]\nenabled = false\n`,
    });
    let cfgWrites = 0;
    const origWrite = m.fs.writeFile;
    vi.spyOn(m.fs, "writeFile").mockImplementation((file, content) => {
      if (file === workProfile) throw new Error("work disk full");
      if (file === CONFIG && ++cfgWrites === 2) throw new Error("rollback EIO");
      origWrite(file, content);
    });
    adapter(m.fs).removeCodexActivityHooks();
    expect(spy).toHaveBeenCalledWith(expect.stringContaining("rollback incomplete"));
    expect(spy).not.toHaveBeenCalledWith(expect.stringContaining("left untouched"));
  });
});
