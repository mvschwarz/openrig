// #5208: a Codex seat's declared PreToolUse and PostToolUse hooks go into its home's config.toml beside OpenRig's activity
// hooks, never trusted or turned on by OpenRig. Real files and a fixture `codex`; no real Codex runs here.
import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import { codexToolHookRecordPath, parseCodexToolHooks } from "../src/domain/codex-tool-hooks.js";

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const guard = (command = "guard.sh", extra: Record<string, unknown> = {}) => ({ matcher: "Bash", hooks: [{ type: "command", command, timeout: 10, onFailure: "block", ...extra }] });
const audit = { hooks: [{ type: "command", command: "audit.sh" }] };
const file = (hooks: Record<string, unknown>) => JSON.stringify({ hooks });

function fixture() {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-tool-hooks-"))); roots.push(root);
  const home = path.join(root, "home"), codexHome = path.join(root, "codex-home"), bin = path.join(root, "bin"), cwd = path.join(root, "project");
  const relay = path.join(root, "daemon/assets/plugins/openrig-core/hooks/scripts/activity-relay.cjs");
  for (const dir of [home, codexHome, bin, cwd, path.dirname(relay)]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(relay, "");
  fs.writeFileSync(path.join(bin, "codex"), `#!${process.execPath}\nif(process.argv.includes('--help'))console.log('Usage: codex [OPTIONS]\\n  --no-daemon');else if(process.argv.includes('--version'))console.log('codex-cli 0.155.1');\n`, { mode: 0o700 });
  const adapter = new CodexRuntimeAdapter({
    tmux: { getPaneCommand: vi.fn(async () => "bash"), getSessionEnv: vi.fn(async () => undefined), sendShellCommand: vi.fn(async () => ({ ok: true })) } as any,
    fsOps: { homedir: home, readFile: (p) => fs.readFileSync(p, "utf8"), readBytes: (p) => fs.readFileSync(p), writeFile: (p, c) => fs.writeFileSync(p, c), exists: fs.existsSync, mkdirp: (p) => { fs.mkdirSync(p, { recursive: true }); } },
    codexHome, launchPath: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, activityRelayPath: relay,
    resolveGitAddDirs: async () => [], resolveManagedConfigSettings: async () => ({ enabled: true, codexVersion: "0.155.1" }),
  });
  vi.spyOn(adapter as any, "dismissSkippableCodexUpdatePrompt").mockResolvedValue(undefined);
  vi.spyOn(adapter as any, "captureFreshThreadId").mockResolvedValue("fresh");
  const config = path.join(codexHome, "config.toml");
  const read = () => parseToml(fs.readFileSync(config, "utf8")) as { hooks?: Record<string, any>; [key: string]: unknown };
  const binding = (seat: string) => ({ nodeId: seat, tmuxSession: `${seat}@rig`, cwd }) as any;
  vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  const start = async (seat: string, resumeToken?: string) => {
    const result = await adapter.launchHarness(binding(seat), { name: `${seat}@rig`, ...(resumeToken ? { resumeToken } : {}) }) as { ok: boolean; warnings?: string[] };
    expect(result.ok).toBe(true);
    return result.warnings ?? [];
  };
  /** Project a seat's declaration files, then launch it, as a fresh launch does. */
  const launch = async (seat: string, ...declarations: string[]) => {
    const entries = declarations.map((content, index) => {
      const absolutePath = path.join(root, `${seat}-${index}.json`);
      fs.writeFileSync(absolutePath, content);
      return { category: "runtime_resource", effectiveId: `guards-${index}`, resourceType: "codex_tool_hooks", classification: "safe_projection", absolutePath };
    });
    const other = { category: "skill", effectiveId: "other", classification: "no_op", absolutePath: path.join(root, "other") };
    const projected = await adapter.project({ entries: [other, ...entries] } as any, binding(seat));
    expect(projected.failed).toEqual([]);
    return start(seat);
  };
  /** Restore a seat's conversation as `rig up --existing` does: an empty plan, then a launch with its resume token. */
  const resume = async (seat: string) => {
    await adapter.project({ entries: [] } as any, binding(seat));
    return start(seat, "old");
  };
  const append = (text: string) => fs.appendFileSync(config, text);
  const state = (label: string, group: number, fields: string) => append(`\n[hooks.state.${JSON.stringify(`${config}:${label}:${group}:0`)}]\n${fields}\n`);
  const key = (label: string, group: number) => `${config}:${label}:${group}:0`;
  return { root, cwd, codexHome, config, adapter, read, launch, start, resume, append, state, binding, key };
}

const ACTIVITY = ["SessionStart", "UserPromptSubmit", "Stop", "PermissionRequest"];

describe("a declared Codex tool hook", () => {
  it("is written as declared, beside unchanged activity hooks, with no trust from OpenRig", async () => {
    const f = fixture(); fs.writeFileSync(f.config, '# mine\nmodel = "fixture"\n');
    const warnings = await f.launch("seat", file({ PreToolUse: [guard()], PostToolUse: [audit] }));
    const { hooks, model } = f.read();
    expect(model).toBe("fixture");
    expect(fs.readFileSync(f.config, "utf8")).toContain("# mine");
    expect(hooks!.PreToolUse).toEqual([guard()]);
    expect(hooks!.PostToolUse).toEqual([audit]);
    for (const event of ACTIVITY) expect(hooks![event]).toHaveLength(1);
    // Only OpenRig's four activity hooks hold trust.
    expect(Object.keys(hooks!.state).filter((key) => /tool_use/.test(key))).toEqual([]);
    expect(Object.keys(hooks!.state)).toHaveLength(4);
    expect(warnings.join("\n")).toMatch(/until a person trusts it/);
  });

  it("changes nothing on the next launch, on a resume, or on a restart after an unused projection", async () => {
    const f = fixture(); const declared = file({ PreToolUse: [guard()] });
    await f.launch("seat", declared);
    const before = fs.readFileSync(f.config, "utf8");
    expect(await f.launch("seat", declared)).toEqual([]);
    expect(await f.resume("seat")).toEqual([]);
    // `rig seat continue` projects without launching; the restart that follows is a resume.
    await f.adapter.project({ entries: [{ category: "skill", effectiveId: "other", classification: "no_op", absolutePath: "/x" }] } as any, f.binding("seat"));
    expect(await f.start("seat", "old")).toEqual([]);
    expect(await f.start("seat")).toEqual([]);
    expect(fs.readFileSync(f.config, "utf8")).toBe(before);
  });

  it("writes no hook and no record for a seat that declares none", async () => {
    const f = fixture();
    expect(await f.launch("seat")).toEqual([]);
    expect(f.read().hooks!.PreToolUse).toBeUndefined();
    expect(fs.existsSync(codexToolHookRecordPath(f.config))).toBe(false);
  });

  it("leaves when its seat has nothing left to project", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    await f.adapter.project({ entries: [] } as any, f.binding("seat"));
    await f.start("seat");
    expect(f.read().hooks!.PreToolUse).toBeUndefined();
  });

  it("goes after the person's own groups, whose trust and off choices stay theirs", async () => {
    const f = fixture();
    const theirs = `[[hooks.PreToolUse]]\nmatcher = "Write"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "theirs"\n\n[hooks.state.${JSON.stringify(f.key("pre_tool_use", 0))}]\ntrusted_hash = "sha256:theirs"\nenabled = false\n`;
    fs.writeFileSync(f.config, theirs);
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    expect(f.read().hooks!.PreToolUse.map((group: any) => group.hooks[0].command)).toEqual(["theirs", "guard.sh"]);
    await f.launch("seat");
    expect(f.read().hooks!.PreToolUse.map((group: any) => group.hooks[0].command)).toEqual(["theirs"]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ trusted_hash: "sha256:theirs", enabled: false });
  });

  it("moves a later group's choices with it when an earlier declared hook leaves", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    fs.appendFileSync(f.config, `\n[[hooks.PreToolUse]]\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "theirs"\n\n[hooks.state.${JSON.stringify(f.key("pre_tool_use", 0))}]\ntrusted_hash = "sha256:ours"\n\n[hooks.state.${JSON.stringify(f.key("pre_tool_use", 1))}]\ntrusted_hash = "sha256:theirs"\n`);
    await f.launch("seat");
    expect(f.read().hooks!.PreToolUse.map((group: any) => group.hooks[0].command)).toEqual(["theirs"]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ trusted_hash: "sha256:theirs" });
    expect(f.read().hooks!.state[f.key("pre_tool_use", 1)]).toBeUndefined();
  });

  it("is replaced in place when edited, keeping a person's off choice and never renewing trust", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard("one"), guard("two")] }));
    const choice = { trusted_hash: "sha256:approved", enabled: false };
    fs.appendFileSync(f.config, `\n[hooks.state.${JSON.stringify(f.key("pre_tool_use", 0))}]\ntrusted_hash = "sha256:approved"\nenabled = false\n`);
    await f.launch("seat", file({ PreToolUse: [guard("one, edited"), guard("two")] }));
    expect(f.read().hooks!.PreToolUse).toEqual([guard("one, edited"), guard("two")]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual(choice);
  });

  it("keeps an off choice on its own hook when another leaves in the same launch", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard("one"), guard("two")] }));
    f.state("pre_tool_use", 1, "enabled = false");
    await f.launch("seat", file({ PreToolUse: [guard("two", { timeout: 20 })] }));
    expect(f.read().hooks!.PreToolUse).toEqual([guard("two", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("keeps each off choice when two hooks with one command are edited in the same launch", async () => {
    const f = fixture(); const on = (matcher: string, timeout: number) => ({ ...guard("one", { timeout }), matcher });
    await f.launch("seat", file({ PreToolUse: [on("Bash", 10), on("Write", 10)] }));
    f.state("pre_tool_use", 1, "enabled = false");
    await f.launch("seat", file({ PreToolUse: [on("Bash", 20), on("Write", 20)] }));
    expect(f.read().hooks!.PreToolUse).toEqual([on("Bash", 20), on("Write", 20)]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toBeUndefined();
    expect(f.read().hooks!.state[f.key("pre_tool_use", 1)]).toEqual({ enabled: false });
    // Nothing says which of the next two the "off" one became, so neither comes back on by itself.
    await f.launch("seat", file({ PreToolUse: [on("Read", 30), on("Edit", 30)] }));
    expect(f.read().hooks!.PreToolUse).toEqual([on("Read", 30), on("Edit", 30)]);
    for (const group of [0, 1]) expect(f.read().hooks!.state[f.key("pre_tool_use", group)]).toEqual({ enabled: false });
  });

  it("starts every candidate off when it isn't clear which new hook an off one became", async () => {
    const on = (matcher: string, command: string, timeout = 10) => ({ ...guard(command, { timeout }), matcher });
    // Two edited in their commands; and two that differed only in their timeout, now one.
    for (const [before, after] of [[[on("Bash", "a"), on("Write", "b")], [on("Bash", "a2"), on("Write", "b2")]], [[on("Bash", "a", 10), on("Bash", "a", 20)], [on("Bash", "a", 30)]]]) {
      const f = fixture();
      await f.launch("seat", file({ PreToolUse: before }));
      f.state("pre_tool_use", 1, "enabled = false");
      const warnings = await f.launch("seat", file({ PreToolUse: after }));
      expect(f.read().hooks!.PreToolUse).toEqual(after);
      for (const index of after!.keys()) expect(f.read().hooks!.state[f.key("pre_tool_use", index)]).toEqual({ enabled: false });
      expect(warnings.join("\n")).toMatch(/starts turned off/);
    }
  });

  it("leaves an edit of another hook on when an off one goes away", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard("one"), guard("two")] }));
    f.state("pre_tool_use", 0, "enabled = false");
    await f.launch("seat", file({ PreToolUse: [guard("two", { timeout: 20 })] }));
    expect(f.read().hooks!.PreToolUse).toEqual([guard("two", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toBeUndefined();
  });

  it("keeps an off choice when two hooks with one command become one", async () => {
    const f = fixture(); const on = (matcher: string) => ({ ...guard("one"), matcher });
    await f.launch("seat", file({ PreToolUse: [on("Bash"), on("Write")] }));
    f.state("pre_tool_use", 1, "enabled = false");
    await f.launch("seat", file({ PreToolUse: [on("Bash|Write")] }));
    expect(f.read().hooks!.PreToolUse).toEqual([on("Bash|Write")]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("keeps an off choice when two seats in one home take up an edit one after the other", async () => {
    const f = fixture(); const before = file({ PreToolUse: [guard("one")] }), after = file({ PreToolUse: [guard("one", { timeout: 20 })] });
    await f.launch("one", before); await f.launch("two", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await f.launch("one", after);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 1)]).toEqual({ enabled: false });
    await f.launch("two", after);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("one", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("writes each handler as its own hook, so a choice about one never reaches another", async () => {
    const f = fixture(); const handler = (command: string) => ({ type: "command", command });
    await f.launch("seat", file({ PreToolUse: [{ matcher: "Bash", hooks: [handler("a"), handler("b")] }] }));
    expect(f.read().hooks!.PreToolUse).toEqual([{ matcher: "Bash", hooks: [handler("a")] }, { matcher: "Bash", hooks: [handler("b")] }]);
    f.state("pre_tool_use", 1, "enabled = false");
    await f.launch("seat", file({ PreToolUse: [{ matcher: "Bash", hooks: [handler("log"), handler("a"), handler("b")] }] }));
    expect(f.read().hooks!.PreToolUse.map((group: any) => group.hooks[0].command)).toEqual(["a", "b", "log"]);
    expect(Object.entries(f.read().hooks!.state).filter(([key]) => /pre_tool_use/.test(key))).toEqual([[f.key("pre_tool_use", 1), { enabled: false }]]);
  });

  it("takes no trust or off choice left behind by a group that is gone", async () => {
    const f = fixture(); const declared = file({ PreToolUse: [guard()] });
    await f.launch("seat", declared);
    const written = fs.readFileSync(f.config, "utf8");
    // The person deletes the group, but Codex's record of it stays.
    fs.writeFileSync(f.config, written.slice(0, written.indexOf("# OpenRig wrote this hook")));
    f.state("pre_tool_use", 0, 'trusted_hash = "sha256:left"\nenabled = false');
    await f.launch("seat", declared);
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toBeUndefined();
  });

  it("leaves the comments and markers below a removed hook's trust", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    f.state("pre_tool_use", 0, 'trusted_hash = "sha256:ours"');
    f.append('\n# my projects, keep this\n[projects."/work"]\ntrust_level = "trusted"\n');
    await f.launch("seat");
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toBeUndefined();
    expect(fs.readFileSync(f.config, "utf8")).toContain('# my projects, keep this\n[projects."/work"]');
  });

  it("stays put, with a warning, when removing it would move choices a Codex profile keeps", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard("one"), guard("two")] }));
    fs.writeFileSync(path.join(f.codexHome, "work.config.toml"), `[hooks.state.${JSON.stringify(f.key("pre_tool_use", 1))}]\nenabled = false\n`);
    const before = fs.readFileSync(f.config, "utf8");
    expect((await f.launch("seat", file({ PreToolUse: [guard("two")] }))).join("\n")).toMatch(/work\.config\.toml/);
    expect(fs.readFileSync(f.config, "utf8")).toBe(before);
  });

  it("is removed when a Codex profile's only choices are for the groups before it", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard("one"), guard("two"), guard("three")] }));
    fs.writeFileSync(path.join(f.codexHome, "work.config.toml"), `[hooks.state.${JSON.stringify(f.key("pre_tool_use", 0))}]\nenabled = false\n`);
    await f.launch("seat", file({ PreToolUse: [guard("one"), guard("three")] }));
    expect(f.read().hooks!.PreToolUse).toEqual([guard("one"), guard("three")]);
  });

  it("stays off when it comes back in another hook's place", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard("one")] }));
    f.state("pre_tool_use", 0, "enabled = false");
    await f.launch("seat");
    await f.launch("seat", file({ PreToolUse: [guard("two")] }));
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toBeUndefined();
    await f.launch("seat", file({ PreToolUse: [guard("one")] }));
    expect(f.read().hooks!.PreToolUse).toEqual([guard("one")]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("stays off when its declaration goes away and comes back, and needs trust again", async () => {
    const f = fixture(); const declared = file({ PreToolUse: [guard()] });
    await f.launch("seat", declared);
    fs.appendFileSync(f.config, `\n[hooks.state.${JSON.stringify(f.key("pre_tool_use", 0))}]\ntrusted_hash = "sha256:approved"\nenabled = false\n`);
    await f.launch("seat");
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toBeUndefined();
    await f.launch("seat", declared);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("is written once for two seats in one home, and leaves with the last of them", async () => {
    const f = fixture(); const declared = file({ PreToolUse: [guard()] });
    await f.launch("one", declared); await f.launch("two", declared);
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
    await f.launch("one");
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
    await f.launch("two");
    expect(f.read().hooks!.PreToolUse).toBeUndefined();
  });

  it("isn't written over, or removed as, an equal group the person wrote", async () => {
    const f = fixture(); const declared = file({ PostToolUse: [audit] });
    fs.writeFileSync(f.config, '[[hooks.PostToolUse]]\n[[hooks.PostToolUse.hooks]]\ntype = "command"\ncommand = "audit.sh"\n');
    await f.launch("seat", declared);
    expect(f.read().hooks!.PostToolUse).toEqual([audit]);
    await f.launch("seat");
    expect(f.read().hooks!.PostToolUse).toEqual([audit]);
  });

  it("doesn't move OpenRig's activity hooks out of an existing hooks.json", async () => {
    const f = fixture(); const json = path.join(f.codexHome, "hooks.json"); fs.writeFileSync(json, '{"hooks":{}}');
    const declared = file({ PreToolUse: [guard()] });
    await f.launch("seat", declared);
    const activity = fs.readFileSync(json, "utf8");
    expect(Object.keys(JSON.parse(activity).hooks).sort()).toEqual([...ACTIVITY].sort());
    await f.launch("seat", declared);
    expect(fs.readFileSync(json, "utf8")).toBe(activity);
    expect(f.read().hooks!.Stop).toBeUndefined();
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
  });
});

describe("a declaration that can't be written", () => {
  it("warns, launches the seat, and keeps the hooks its last good version wrote", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    const before = fs.readFileSync(f.config, "utf8");
    const warnings = await f.launch("seat", file({ PreToolUse: [guard("x", { on_failure: "block" })] }));
    expect(warnings.join("\n")).toMatch(/not written.*unknown field "on_failure"/);
    expect(fs.readFileSync(f.config, "utf8")).toBe(before);
  });

  it("leaves a PreToolUse list the person wrote inline untouched, and says so", async () => {
    const f = fixture();
    fs.writeFileSync(f.config, '[hooks]\nPreToolUse = [{ hooks = [{ type = "command", command = "theirs" }] }]\n');
    const warnings = await f.launch("seat", file({ PreToolUse: [guard()] }));
    expect(warnings.join("\n")).toMatch(/not written/);
    expect(f.read().hooks!.PreToolUse).toEqual([{ hooks: [{ type: "command", command: "theirs" }] }]);
  });

  it("changes nothing when its record would be too large to read back, so a later launch can still remove it", async () => {
    const f = fixture(), long = `guard.sh ${"x".repeat(33000)}`;
    await f.launch("seat", file({ PreToolUse: [guard(long)] }));
    const before = fs.readFileSync(f.config, "utf8");
    // While config.toml changes, the record names the old hook and the new one: together they pass the limit.
    expect((await f.launch("seat", file({ PreToolUse: [guard(long, { timeout: 20 })] }))).join("\n")).toMatch(/too large to read back; left untouched/);
    expect(fs.readFileSync(f.config, "utf8")).toBe(before);
    await f.launch("seat");
    expect(f.read().hooks!.PreToolUse).toBeUndefined();
  });

  it.each([
    ["puts the old text back", 1, /ENOSPC; its previous text was put back/],
    ["says the file may be incomplete when it can't put the old text back", 2, /ENOSPC; it may be incomplete/],
  ])("%s when the write to config.toml fails partway", async (_, failures, warning) => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    const before = fs.readFileSync(f.config, "utf8"), ops = (f.adapter as any).fs, write = ops.writeFile;
    let left = failures;
    ops.writeFile = (target: string, content: string) => {
      if (target !== f.config || left === 0) return write(target, content);
      left -= 1;
      write(target, content.slice(0, 20));
      throw new Error("ENOSPC");
    };
    expect((await f.launch("seat", file({ PreToolUse: [guard("new.sh")] }))).join("\n")).toMatch(warning);
    expect(fs.readFileSync(f.config, "utf8")).toBe(failures === 1 ? before : before.slice(0, 20));
  });

  it("puts the old text back when the write to config.toml stops inside a character", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    f.append("\n# configuração\n");
    const before = fs.readFileSync(f.config, "utf8"), ops = (f.adapter as any).fs, write = ops.writeFile;
    let failed = false;
    ops.writeFile = (target: string, content: string) => {
      if (target !== f.config || failed) return write(target, content);
      failed = true;
      const bytes = Buffer.from(content);
      fs.writeFileSync(target, bytes.subarray(0, bytes.indexOf("ç") + 1));
      throw new Error("ENOSPC");
    };
    expect((await f.launch("seat", file({ PreToolUse: [guard("new.sh")] }))).join("\n")).toMatch(/ENOSPC; its previous text was put back/);
    expect(fs.readFileSync(f.config, "utf8")).toBe(before);
  });

  it("says config.toml may be incomplete when it can't be read back after its write failed", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    const ops = (f.adapter as any).fs, write = ops.writeFile, readBytes = ops.readBytes;
    let failed = false;
    ops.writeFile = (target: string, content: string) => {
      if (target !== f.config) return write(target, content);
      failed = true;
      write(target, content.slice(0, 20));
      throw new Error("ENOSPC");
    };
    ops.readBytes = (target: string) => {
      if (target === f.config && failed) throw new Error("EIO");
      return readBytes(target);
    };
    const warnings = (await f.launch("seat", file({ PreToolUse: [guard("new.sh")] }))).join("\n");
    expect(warnings).toMatch(/config\.toml: EIO; it may be incomplete/);
    expect(warnings).not.toMatch(/left untouched/);
  });

  it("keeps what someone else wrote to config.toml while its own write failed", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    const ops = (f.adapter as any).fs, write = ops.writeFile, theirs = 'model = "theirs"\n';
    ops.writeFile = (target: string, content: string) => {
      if (target !== f.config) return write(target, content);
      write(target, theirs);
      throw new Error("ENOSPC");
    };
    expect((await f.launch("seat", file({ PreToolUse: [guard("new.sh")] }))).join("\n")).toMatch(/ENOSPC; something else changed it meanwhile/);
    expect(fs.readFileSync(f.config, "utf8")).toBe(theirs);
    expect(fs.readFileSync(codexToolHookRecordPath(f.config), "utf8")).toContain("new.sh");
  });

  it("says config.toml changed when only its record can't be updated after", async () => {
    const f = fixture(), record = codexToolHookRecordPath(f.config);
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    const ops = (f.adapter as any).fs, write = ops.writeFile;
    ops.writeFile = (target: string, content: string) => {
      write(target, content);
      if (target === f.config) { fs.rmSync(record, { recursive: true }); fs.mkdirSync(record); }
    };
    const warnings = (await f.launch("seat", file({ PreToolUse: [guard("new.sh")] }))).join("\n");
    expect(warnings).toMatch(/record of the Codex tool hooks in .* wasn't updated: /);
    expect(warnings).toMatch(/Codex tool hooks changed in /);
    expect(warnings).not.toMatch(/not written|left untouched/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("new.sh")]);
  });

  it("changes nothing when OpenRig's own record can't be read", async () => {
    const f = fixture();
    await f.launch("seat", file({ PreToolUse: [guard()] }));
    const before = fs.readFileSync(f.config, "utf8");
    fs.writeFileSync(codexToolHookRecordPath(f.config), "{}", { mode: 0o600 });
    expect((await f.launch("seat")).join("\n")).toMatch(/unsupported tool-hook record/);
    expect(fs.readFileSync(f.config, "utf8")).toBe(before);
  });
});

describe("the launch after a write that stopped between OpenRig's record and config.toml", () => {
  const before = file({ PreToolUse: [guard()] }), edited = file({ PreToolUse: [guard("guard.sh", { timeout: 20 })] });
  type Fixture = ReturnType<typeof fixture>;
  /** Launches a seat, then leaves OpenRig's record as it was while config.toml was being written, as a process that stopped
   *  just before that write, or just after it, does. */
  const stopped = async (f: Fixture, when: "before" | "after", seat: string, declaration: string) => {
    const record = codexToolHookRecordPath(f.config), ops = (f.adapter as any).fs, write = ops.writeFile;
    let during: string | undefined;
    ops.writeFile = (target: string, content: string) => {
      if (target !== f.config) return write(target, content);
      during = fs.readFileSync(record, "utf8");
      if (when === "before") throw new Error("stopped");
      write(target, content);
    };
    await f.launch(seat, declaration);
    ops.writeFile = write;
    expect(during).toBeDefined();
    fs.writeFileSync(record, during!, { mode: 0o600 });
  };

  it("keeps an edited hook off, and says so, when it stopped before config.toml changed", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    const text = fs.readFileSync(f.config, "utf8");
    await stopped(f, "before", "seat", edited);
    expect(fs.readFileSync(f.config, "utf8")).toBe(text);
    expect((await f.launch("seat", edited)).join("\n")).toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("keeps an edited hook off, and says so, when the write failed while someone else changed config.toml", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    const text = fs.readFileSync(f.config, "utf8"), ops = (f.adapter as any).fs, write = ops.writeFile;
    ops.writeFile = (target: string, content: string) => {
      if (target !== f.config) return write(target, content);
      write(target, `${text}\n# theirs\n`);
      throw new Error("ENOSPC");
    };
    expect((await f.launch("seat", edited)).join("\n")).toMatch(/something else changed it meanwhile/);
    ops.writeFile = write;
    expect((await f.launch("seat", edited)).join("\n")).toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("keeps an edited hook off beside the old one another seat still declares", async () => {
    const f = fixture();
    await f.launch("one", before); await f.launch("two", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await stopped(f, "before", "one", edited);
    await f.launch("one", edited);
    expect(f.read().hooks!.PreToolUse).toEqual([guard(), guard("guard.sh", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 1)]).toEqual({ enabled: false });
  });

  it("keeps a hook off that was turned off before its declaration went away and came back", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await f.launch("seat");
    await stopped(f, "before", "seat", before);
    await f.launch("seat", before);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("follows a person who turned the hook on after it stopped with config.toml already written", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await stopped(f, "after", "seat", edited);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
    fs.writeFileSync(f.config, fs.readFileSync(f.config, "utf8").replace("enabled = false", "enabled = true"));
    const later = file({ PreToolUse: [guard("guard.sh", { timeout: 30 })] });
    expect((await f.launch("seat", later)).join("\n")).not.toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 30 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: true });
  });

  it("follows a person who turned the old hook on after it stopped before config.toml changed", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await stopped(f, "before", "seat", edited);
    fs.writeFileSync(f.config, fs.readFileSync(f.config, "utf8").replace("enabled = false", "enabled = true"));
    expect((await f.launch("seat", edited)).join("\n")).not.toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: true });
  });

  it("follows a person who turned a hook on after it came back and stopped with config.toml already written", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await f.launch("seat");
    await stopped(f, "after", "seat", before);
    fs.writeFileSync(f.config, fs.readFileSync(f.config, "utf8").replace("enabled = false", "enabled = true"));
    expect((await f.launch("seat", edited)).join("\n")).not.toMatch(/starts turned off/);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: true });
  });

  it("keeps a replaced hook off when it comes back after a person restored a config.toml with neither", async () => {
    const f = fixture();
    await f.launch("seat");
    const backup = fs.readFileSync(f.config, "utf8");
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await stopped(f, "after", "seat", file({ PreToolUse: [guard("other.sh")] }));
    fs.writeFileSync(f.config, backup);
    expect((await f.launch("seat", before)).join("\n")).toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("remembers nothing of an edit that never reached config.toml and was taken back", async () => {
    const f = fixture();
    await f.launch("seat", before);
    f.state("pre_tool_use", 0, "enabled = false");
    const saved = fs.readFileSync(codexToolHookRecordPath(f.config), "utf8");
    await stopped(f, "before", "seat", edited);
    await f.launch("seat", before);
    expect(fs.readFileSync(codexToolHookRecordPath(f.config), "utf8")).toBe(saved);
  });

  it("keeps an edited hook off when another seat's launch comes first", async () => {
    const f = fixture();
    await f.launch("one", before); await f.launch("two", before);
    f.state("pre_tool_use", 0, "enabled = false");
    await stopped(f, "before", "one", edited);
    await f.launch("two", file({ PreToolUse: [guard("guard.sh", { timeout: 30 })] }));
    await f.launch("one", edited);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 20 }), guard("guard.sh", { timeout: 30 })]);
    for (const index of [0, 1]) expect(f.read().hooks!.state[f.key("pre_tool_use", index)]).toEqual({ enabled: false });
  });

  it.each(["before", "after"] as const)("keeps a shared hook's edit off when it stopped just %s writing another hook again", async (when) => {
    const f = fixture(), other = guard("other.sh");
    await f.launch("two", before); await f.launch("one", file({ PreToolUse: [guard()], PostToolUse: [other] }));
    // The person deletes OpenRig's PostToolUse hook by hand, and turns the shared one off.
    const text = fs.readFileSync(f.config, "utf8"); fs.writeFileSync(f.config, text.slice(0, text.lastIndexOf("[[hooks.PostToolUse]]")));
    f.state("pre_tool_use", 0, "enabled = false");
    expect(f.read().hooks!.PostToolUse).toBeUndefined();
    await stopped(f, when, "one", file({ PostToolUse: [other] }));
    if (when === "after") await f.launch("one", file({ PreToolUse: [guard()], PostToolUse: [other] }));
    expect((await f.launch("one", file({ PreToolUse: [guard("guard.sh", { timeout: 20 })], PostToolUse: [other] }))).join("\n")).toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard(), guard("guard.sh", { timeout: 20 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 1)]).toEqual({ enabled: false });
  });

  it("keeps an edited hook off when the OpenRig that stopped didn't yet record what the change does", async () => {
    const f = fixture(), record = codexToolHookRecordPath(f.config);
    await f.launch("seat", file({ PreToolUse: [guard(), guard("guard.sh", { timeout: 20 })] }));
    f.state("pre_tool_use", 1, "enabled = false");
    const text = fs.readFileSync(f.config, "utf8"), old = JSON.parse(fs.readFileSync(record, "utf8")), later = file({ PreToolUse: [guard("guard.sh", { timeout: 30 })] });
    await f.launch("seat", later);
    // That version kept the new record with the old hooks after it, and then stopped before config.toml changed.
    const next = JSON.parse(fs.readFileSync(record, "utf8"));
    fs.writeFileSync(record, JSON.stringify({ ...next, hooks: [...next.hooks, ...old.hooks] }), { mode: 0o600 });
    fs.writeFileSync(f.config, text);
    expect((await f.launch("seat", later)).join("\n")).toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 30 })]);
    expect(f.read().hooks!.state[f.key("pre_tool_use", 0)]).toEqual({ enabled: false });
  });

  it("takes the old hook out, and counts the new one as OpenRig's, when the person had added it by hand after it stopped", async () => {
    const f = fixture();
    await f.launch("seat", before);
    await stopped(f, "before", "seat", edited);
    f.append('\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "guard.sh"\ntimeout = 20\nonFailure = "block"\n');
    await f.launch("seat", edited);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 20 })]);
    await f.launch("seat");
    expect(f.read().hooks!.PreToolUse ?? []).toEqual([]);
  });

  it("counts a seat that joined a shared hook in a launch whose write failed", async () => {
    const f = fixture();
    await f.launch("one", before);
    await stopped(f, "before", "two", file({ PreToolUse: [guard(), guard("other.sh")] }));
    await f.launch("one");
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
  });

  describe.each(["before", "after"] as const)("just %s config.toml changed, with the new hook missing from it when another seat writes that hook", (when) => {
    const stoppedThenDeleted = async (f: Fixture, seat: string) => {
      await stopped(f, when, seat, before);
      const text = fs.readFileSync(f.config, "utf8"), at = text.indexOf("[[hooks.PreToolUse]]");
      if (when === "after") fs.writeFileSync(f.config, text.slice(0, at));
      expect(f.read().hooks!.PreToolUse).toBeUndefined();
    };
    /** The first seat's launch stopped, in a home another seat already uses. */
    const interrupted = async () => { const f = fixture(); await f.launch("two"); await stoppedThenDeleted(f, "one"); return f; };

    it.each<[string, (f: Fixture) => Promise<unknown>]>([
      ["", async () => {}],
      [", after a launch of a seat that doesn't declare it", (f) => f.launch("three")],
      [", after another seat's launch stopped too", (f) => stopped(f, when, "three", file({ PostToolUse: [audit] }))],
      [", after the first seat's next launch stopped too", (f) => stopped(f, "before", "one", edited)],
      [", after a launch that couldn't read the first seat's declaration", (f) => f.launch("one", "{")],
    ])("keeps the first seat's edit off when the person turns that hook off%s", async (_, between) => {
      const f = await interrupted();
      await between(f);
      await f.launch("two", before);
      f.state("pre_tool_use", 0, "enabled = false");
      expect((await f.launch("one", edited)).join("\n")).toMatch(/starts turned off/);
      expect(f.read().hooks!.PreToolUse).toEqual([guard(), guard("guard.sh", { timeout: 20 })]);
      for (const index of [0, 1]) expect(f.read().hooks!.state[f.key("pre_tool_use", index)]).toEqual({ enabled: false });
    });

    it("keeps the first seat's edit off when the other seat's write stopped too", async () => {
      const f = await interrupted();
      await stoppedThenDeleted(f, "two");
      await f.launch("two", before);
      f.state("pre_tool_use", 0, "enabled = false");
      expect((await f.launch("one", edited)).join("\n")).toMatch(/starts turned off/);
    });

    it("leaves the edit on when the person left that hook on", async () => {
      const f = await interrupted();
      await f.launch("two", before);
      expect((await f.launch("one", edited)).join("\n")).not.toMatch(/starts turned off/);
      expect(f.read().hooks!.state?.[f.key("pre_tool_use", 1)]).toBeUndefined();
    });

    it("takes that hook out once neither seat declares it", async () => {
      const f = await interrupted();
      await f.launch("two", before);
      await f.launch("two");
      expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
      await f.launch("one");
      expect(f.read().hooks!.PreToolUse ?? []).toEqual([]);
    });

    it("counts that hook as OpenRig's when the person writes it by hand after another seat's launch", async () => {
      const f = await interrupted();
      await f.launch("three");
      f.append('\n[[hooks.PreToolUse]]\nmatcher = "Bash"\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "guard.sh"\ntimeout = 10\nonFailure = "block"\n');
      await f.launch("one");
      expect(f.read().hooks!.PreToolUse ?? []).toEqual([]);
    });

    it("forgets the first seat's declaration once that seat launches without it", async () => {
      const f = await interrupted();
      await f.launch("one");
      await f.launch("two", before);
      await f.launch("two");
      expect(f.read().hooks!.PreToolUse ?? []).toEqual([]);
    });
  });

  it("keeps a shared hook for the other seat after it stopped just before writing that hook again", async () => {
    const f = fixture();
    await f.launch("one", before); await f.launch("two", before);
    const text = fs.readFileSync(f.config, "utf8"), record = fs.readFileSync(codexToolHookRecordPath(f.config), "utf8");
    for (const interrupted of [false, true]) {
      fs.writeFileSync(f.config, text.slice(0, text.indexOf("[[hooks.PreToolUse]]"))); // the person deletes it by hand
      if (interrupted) await stopped(f, "before", "one", before);
      await f.launch("one", before);
      expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
      expect(fs.readFileSync(codexToolHookRecordPath(f.config), "utf8")).toBe(record);
    }
    await f.launch("one");
    expect(f.read().hooks!.PreToolUse).toEqual([guard()]);
  });

  it.each(["before", "after"] as const)("leaves a hook on that nobody turned off, when it stopped just %s config.toml changed", async (when) => {
    const f = fixture();
    await f.launch("seat", before);
    await stopped(f, when, "seat", edited);
    expect((await f.launch("seat", edited)).join("\n")).not.toMatch(/starts turned off/);
    expect(f.read().hooks!.PreToolUse).toEqual([guard("guard.sh", { timeout: 20 })]);
    expect(f.read().hooks!.state?.[f.key("pre_tool_use", 0)]).toBeUndefined();
  });
});

it.each([
  ["another event", { Stop: [audit] }, /unknown field "Stop"/],
  ["a trust record", { PreToolUse: [guard()], state: { x: { trusted_hash: "sha256:x" } } }, /unknown field "state"/],
  ["a misspelt field", { PreToolUse: [guard("x", { on_failure: "block" })] }, /unknown field "on_failure"/],
  ["another handler type", { PreToolUse: [{ hooks: [{ type: "prompt", command: "x" }] }] }, /must be "command"/],
  ["a timeout that isn't whole seconds", { PreToolUse: [guard("x", { timeout: "10" })] }, /timeout/],
  ["an unknown failure policy", { PreToolUse: [guard("x", { onFailure: "deny" })] }, /onFailure/],
  ["a group without handlers", { PreToolUse: [{ matcher: "Bash", hooks: [] }] }, /non-empty list/],
])("refuses a declaration with %s", (_, hooks, message) => {
  expect(() => parseCodexToolHooks(file(hooks))).toThrow(message);
});
