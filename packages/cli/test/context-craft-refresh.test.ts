import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contextCommand } from "../src/commands/context.js";
import { addCraftRefreshCommand, previewCraft, replaceCraft } from "../src/commands/context-craft-refresh.js";
import { ConfigStore } from "../src/config-store.js";
import { DaemonClient } from "../src/client.js";
import * as atomic from "../src/atomic-text-write.js";

const homes: string[] = [];
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllEnvs();
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});
function put(file: string, content: string | Buffer) { fs.mkdirSync(dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
function fixture() {
  const home = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "craft-refresh-"))); homes.push(home);
  const spec = join(home, "builtin"), root = join(home, "topology"), target = join(root, "CRAFT.md");
  const source = join(spec, "topology/instance/CRAFT.md");
  put(source, "Chosen default\r\nSecond line\r\n"); put(target, "Earned local text\r\n");
  return { home, spec, root, target, source };
}
function selected(f: ReturnType<typeof fixture>) {
  const preview = previewCraft(f.spec, f.root, "example");
  const item = preview.files.find(file => file.path === f.target)!;
  return { preview, current: item.current!.sha256, chosen: item.chosen.sha256 };
}
function tree(root: string): Record<string, string> {
  return Object.fromEntries(fs.readdirSync(root, { recursive: true }).map(String).map(file => {
    const stat = fs.lstatSync(join(root, file));
    return [file, stat.isDirectory() ? "directory" : `${stat.mode & 0o777}:${fs.readFileSync(join(root, file)).toString("base64")}`];
  }));
}

async function cli(f: ReturnType<typeof fixture>, args: string[] = [], type = "builtin", url = "http://127.0.0.1:9", local = true) {
  vi.stubEnv("OPENRIG_HOME", f.home);
  vi.spyOn(ConfigStore.prototype, "resolveWithSource").mockReturnValue({ value: f.root, source: "file", defaultValue: f.root });
  const client = new DaemonClient(url);
  vi.spyOn(client, "isLocalInstance").mockResolvedValue(local);
  vi.spyOn(client, "get").mockResolvedValue({ status: 200, data: [{ id: "factory", name: "factory", kind: "rig", version: "fixture-1", sourceType: type, sourcePath: join(f.spec, "rig.yaml") }] });
  const out = vi.spyOn(console, "log").mockImplementation(() => {});
  out.mockClear();
  const parent = new Command("context").exitOverride();
  addCraftRefreshCommand(parent, async () => client);
  await parent.parseAsync(["craft-refresh", "--rig", "example", "--spec", "factory", ...args], { from: "user" });
  return out.mock.calls.map(call => call.join(" ")).join("\n");
}

describe("craft refresh", () => {
  it("offers the scoped preview command under context", () => {
    expect(contextCommand().commands.find(command => command.name() === "craft-refresh")).toBeDefined();
  });

  it("previews only shipped craft bytes and creates or changes no files", () => {
    const f = fixture();
    put(join(f.spec, "topology/rig/CRAFT.md"), "Same\n"); put(join(f.root, "rigs/example/CRAFT.md"), "Same\n");
    put(join(f.spec, "topology/rig/ORCHESTRATION-CRAFT.md"), "Missing target\n");
    put(join(f.spec, "topology/seats/dev-maker/CRAFT.md"), "Seat default\n");
    put(join(f.spec, "topology/rig/LEARNED.md"), "Never selected\n");
    put(join(f.root, "rigs/example/LEARNED.md"), "Keep earned knowledge\n");
    const before = tree(f.home), preview = previewCraft(f.spec, f.root, "example");
    expect(preview.files.map(file => file.state)).toEqual(["different", "same", "missing", "missing"]);
    expect(preview.files[0]?.chosen.text).toBe("Chosen default\r\nSecond line\r\n");
    expect(Buffer.from(preview.files[0]!.current!.base64, "base64")).toEqual(fs.readFileSync(f.target));
    expect(preview.files.every(file => !file.path.endsWith("LEARNED.md"))).toBe(true);
    expect(tree(f.home)).toEqual(before);
  });

  it.each(["same", "different", "missing"])("the plain preview explains %s before the hashes", async state => {
    const f = fixture();
    if (state === "same") fs.copyFileSync(f.source, f.target);
    if (state === "missing") fs.unlinkSync(f.target);
    const before = tree(f.home), output = await cli(f);
    expect(output.split("\n")[0]).toMatch(new RegExp(`^${state}`, "i"));
    if (state === "different") expect(output.split("\n")[0]).toContain("may be older or edited; OpenRig cannot tell");
    expect(output).toContain("SHA-256"); expect(tree(f.home)).toEqual(before);
  });

  it("the real command resolves the built-in and replaces one explicitly selected file", async () => {
    const f = fixture(), prior = fs.readFileSync(f.target), s = selected(f);
    put(join(f.root, "LEARNED.md"), "Unrelated earned work\n");
    const result = JSON.parse(await cli(f, ["--json", "--replace", f.target, "--expect-current", s.current, "--expect-default", s.chosen]));
    expect(result.spec).toMatchObject({ id: "factory", version: "fixture-1" });
    expect(fs.readFileSync(f.target)).toEqual(fs.readFileSync(f.source));
    expect(fs.readFileSync(result.replacement.backup)).toEqual(prior);
    expect(fs.readFileSync(join(f.root, "LEARNED.md"), "utf8")).toBe("Unrelated earned work\n");
  });

  it("retains the original file mode and makes a verified byte-for-byte backup", () => {
    const f = fixture(), prior = fs.readFileSync(f.target), s = selected(f);
    fs.chmodSync(f.target, 0o640);
    const receipt = replaceCraft(s.preview, f.target, s.current, s.chosen);
    expect(receipt.backup).toBeTruthy(); expect(fs.readFileSync(receipt.backup!)).toEqual(prior);
    expect(fs.readFileSync(f.target)).toEqual(fs.readFileSync(f.source));
    if (process.platform !== "win32") expect(fs.statSync(f.target).mode & 0o777).toBe(0o640);
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/changed/);
    expect(fs.readdirSync(f.root).filter(name => name.includes("backup"))).toHaveLength(1);
  });

  it("previews and replaces from a hard-linked shipped source without changing its other link", () => {
    const f = fixture(), alias = join(f.home, "store-copy.md"), sourceBytes = fs.readFileSync(f.source);
    fs.linkSync(f.source, alias);
    const before = tree(f.home), s = selected(f);
    expect(tree(f.home)).toEqual(before);
    replaceCraft(s.preview, f.target, s.current, s.chosen);
    expect(fs.readFileSync(f.target)).toEqual(sourceBytes);
    expect(fs.readFileSync(alias)).toEqual(sourceBytes);
    expect(fs.readFileSync(f.source)).toEqual(sourceBytes);
  });

  it("skips a plain stray seat file but refuses a symlink with the same name", () => {
    const f = fixture(), stray = join(f.spec, "topology/seats/.DS_Store");
    put(stray, "Finder metadata");
    const before = tree(f.home);
    expect(previewCraft(f.spec, f.root, "example").files).toHaveLength(1);
    expect(tree(f.home)).toEqual(before);
    fs.unlinkSync(stray); fs.symlinkSync(f.source, stray);
    expect(() => previewCraft(f.spec, f.root, "example")).toThrow(/symlinks/);
  });

  it("refuses a loopback daemon that is not this home's instance before reading its spec catalog", async () => {
    const client = new DaemonClient("http://127.0.0.1:9");
    const identity = vi.spyOn(client, "isLocalInstance").mockResolvedValue(false);
    const catalog = vi.spyOn(client, "get"), out = vi.spyOn(console, "log").mockImplementation(() => {});
    const parent = new Command("context").exitOverride(); addCraftRefreshCommand(parent, async () => client);
    await expect(parent.parseAsync(["craft-refresh", "--rig", "example", "--spec", "factory"], { from: "user" })).rejects.toThrow(/this home's own daemon/);
    expect(identity).toHaveBeenCalledOnce(); expect(catalog).not.toHaveBeenCalled(); expect(out).not.toHaveBeenCalled();
  });

  it.each([
    ["--replace", ""], ["--replace", "CRAFT.md"], ["--expect-current", "hash"], ["--expect-default", "hash"],
    ["--replace", "", "--expect-current", "hash", "--expect-default", "hash"],
    ["--replace", "CRAFT.md", "--expect-current", "", "--expect-default", "hash"],
    ["--replace", "CRAFT.md", "--expect-current", "hash", "--expect-default", ""],
  ])("rejects incomplete or empty replacement options before requesting a daemon: %j", async (...args) => {
    const getClient = vi.fn(async (): Promise<DaemonClient> => { throw new Error("Daemon must not be requested"); });
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const parent = new Command("context").exitOverride(); addCraftRefreshCommand(parent, getClient);
    await expect(parent.parseAsync(["craft-refresh", "--rig", "example", "--spec", "factory", ...args], { from: "user" })).rejects.toThrow(/Replacement requires.*together/);
    expect(getClient).not.toHaveBeenCalled(); expect(out).not.toHaveBeenCalled();
  });

  it.each(["current", "default", "missing current", "missing default"])("refuses %s drift since preview before backup", what => {
    const f = fixture(), s = selected(f), file = what.includes("default") ? f.source : f.target;
    if (what.startsWith("missing")) fs.unlinkSync(file); else fs.writeFileSync(file, "Changed after preview\n");
    const before = tree(f.home);
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/changed or disappeared/);
    expect(tree(f.home)).toEqual(before);
  });

  it("rechecks after backup and preserves a newly edited target", () => {
    const f = fixture(), s = selected(f), copy = fs.copyFileSync;
    vi.spyOn(fs, "copyFileSync").mockImplementationOnce((from, to, flags) => {
      copy(from, to, flags); fs.writeFileSync(f.target, "Edit made during backup\n");
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Verified backup/);
    expect(fs.readFileSync(f.target, "utf8")).toBe("Edit made during backup\n");
  });

  it("a failed write names the verified backup, possible target change and recovery", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target);
    vi.spyOn(atomic, "writeTextAtomically").mockImplementationOnce(file => {
      fs.writeFileSync(file, "Partial replacement"); throw new Error("no space left");
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/target may have changed.*Verified backup:.*To restore,.*copy this backup over/s);
    const backup = fs.readdirSync(f.root).find(name => name.includes(".backup-"))!;
    expect(fs.readFileSync(join(f.root, backup))).toEqual(prior);
    expect(fs.readFileSync(f.target, "utf8")).toBe("Partial replacement");
  });

  it("a failed or corrupt backup prevents publication", () => {
    const f = fixture(), s = selected(f), before = fs.readFileSync(f.target);
    vi.spyOn(fs, "copyFileSync").mockImplementationOnce(() => { throw new Error("backup denied"); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/backup denied/);
    expect(fs.readFileSync(f.target)).toEqual(before);
    vi.mocked(fs.copyFileSync).mockImplementationOnce((_from, to) => { fs.writeFileSync(to, "wrong bytes"); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Backup verification failed/);
    expect(fs.readFileSync(f.target)).toEqual(before);
  });

  it.each(["../CRAFT.md", "LEARNED.md", "rigs/example", "CRAFT.md/../LEARNED.md", "folder/../CRAFT.md"])("refuses an unlisted replace selection %s", name => {
    const f = fixture(), s = selected(f), before = tree(f.home);
    expect(() => replaceCraft(s.preview, `${f.root}/${name}`, s.current, s.chosen)).toThrow(/Select one exact/);
    expect(tree(f.home)).toEqual(before);
  });

  it.each(["parent", "root"])("previews and replaces through a linked %s using the displayed canonical destination", async kind => {
    const f = fixture(), prior = fs.readFileSync(f.target), original = { ...f };
    const outside = join(f.home, "outside.md"); put(outside, "Keep outside unchanged\n");
    const outsideBytes = fs.readFileSync(outside), sourceBytes = fs.readFileSync(f.source);
    if (kind === "parent") {
      const link = join(f.home, "linked"); fs.symlinkSync(f.home, link, "dir");
      f.root = join(link, "topology"); f.spec = join(link, "builtin");
    } else {
      f.root = join(f.home, "linked-topology"); f.spec = join(f.home, "linked-spec");
      fs.symlinkSync(original.root, f.root, "dir"); fs.symlinkSync(original.spec, f.spec, "dir");
    }
    const preview = JSON.parse(await cli(f, ["--json"])), item = preview.files[0];
    expect(preview.topologyRoot).toBe(original.root); expect(item.path).toBe(original.target);
    expect(item.source).toBe(original.source); expect(fs.readFileSync(original.target)).toEqual(prior);
    const result = JSON.parse(await cli(f, ["--json", "--replace", item.path, "--expect-current", item.current.sha256, "--expect-default", item.chosen.sha256]));
    expect(fs.readFileSync(original.target)).toEqual(sourceBytes);
    expect(fs.readFileSync(result.replacement.backup)).toEqual(prior);
    expect(fs.readFileSync(original.source)).toEqual(sourceBytes);
    expect(fs.readFileSync(outside)).toEqual(outsideBytes);
  });

  it("explains a missing topology root without creating it", () => {
    const f = fixture(), missing = join(f.home, "not-created");
    expect(() => previewCraft(f.spec, missing, "example")).toThrow(/Topology root does not exist/);
    expect(fs.existsSync(missing)).toBe(false);
  });

  it.each(["rigs", "rigs/example", "rigs/example/seats", "rigs/example/seats/dev-maker",
    "source:topology", "source:topology/instance", "source:topology/rig", "source:topology/seats", "source:topology/seats/dev-maker"])("refuses a linked folder below the starting root: %s", level => {
    const f = fixture();
    put(join(f.spec, "topology/rig/CRAFT.md"), "Rig default\n");
    put(join(f.spec, "topology/seats/dev-maker/CRAFT.md"), "Seat default\n");
    put(join(f.root, "rigs/example/seats/dev-maker/CRAFT.md"), "Seat edits\n");
    const folder = level.startsWith("source:") ? join(f.spec, level.slice(7)) : join(f.root, level);
    const moved = join(f.home, "outside-folder"); fs.renameSync(folder, moved); fs.symlinkSync(moved, folder, "dir");
    const before = tree(moved);
    expect(() => previewCraft(f.spec, f.root, "example")).toThrow(/symlinks/);
    expect(tree(moved)).toEqual(before);
  });

  it.each(["source", "target", "hardlink"])("refuses a %s link", kind => {
    const f = fixture(), extra = join(f.home, "other.md"); put(extra, "Must remain intact\n");
    const target = kind === "source" ? f.source : f.target;
    fs.unlinkSync(target);
    if (kind === "hardlink") fs.linkSync(extra, target); else fs.symlinkSync(extra, target);
    expect(() => previewCraft(f.spec, f.root, "example")).toThrow(/symlinks|single-link/);
    expect(fs.readFileSync(extra, "utf8")).toBe("Must remain intact\n");
  });

  it("refuses unsafe rig names and unsupported spec or remote sources", async () => {
    const f = fixture();
    expect(() => previewCraft(f.spec, f.root, "../escape")).toThrow(/folder name/);
    await expect(cli(f, [], "user_file")).rejects.toThrow(/built-in/);
    await expect(cli(f, [], "builtin", "http://remote.example:9", false)).rejects.toThrow(/daemon host/);
    await expect(cli(f, ["--replace", f.target])).rejects.toThrow(/together/);
    await expect(cli(f, ["--expect-current", "0".repeat(64)])).rejects.toThrow(/together/);
  });

  it("does nothing when selected current bytes already match, and rejects malformed hashes", () => {
    const f = fixture(); fs.copyFileSync(f.source, f.target);
    const s = selected(f), before = tree(f.home);
    expect(replaceCraft(s.preview, f.target, s.current, s.chosen)).toMatchObject({ state: "same", backup: null });
    expect(() => replaceCraft(s.preview, f.target, "", s.chosen)).toThrow(/Both SHA-256/);
    expect(tree(f.home)).toEqual(before);
  });

  it("JSON preview preserves non-UTF8 current bytes without writing or calling them stale", async () => {
    const f = fixture(), bytes = Buffer.from([255, 0, 13, 10]); fs.writeFileSync(f.target, bytes);
    const before = tree(f.home), output = JSON.parse(await cli(f, ["--json"]));
    expect(output.files[0]).toMatchObject({ state: "different", current: { text: null, bytes: 4 } });
    expect(Buffer.from(output.files[0].current.base64, "base64")).toEqual(bytes);
    expect(tree(f.home)).toEqual(before);
  });

  it("a changed shipped source during backup prevents replacement", () => {
    const f = fixture(), s = selected(f), copy = fs.copyFileSync, prior = fs.readFileSync(f.target);
    vi.spyOn(fs, "copyFileSync").mockImplementationOnce((from, to, flags) => { copy(from, to, flags); fs.writeFileSync(f.source, "New package\n"); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Verified backup/);
    expect(fs.readFileSync(f.target)).toEqual(prior);
  });
});
