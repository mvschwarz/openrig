import { afterEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { contextCommand } from "../src/commands/context.js";
import { addCraftRefreshCommand, previewCraft, replaceCraft } from "../src/commands/context-craft-refresh.js";
import { ConfigStore } from "../src/config-store.js";
import { DaemonClient } from "../src/client.js";
import { installTopologyDefaults } from "../../daemon/src/domain/topology-defaults-installer.js";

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
  it("keeps the live name absent when both replacement and restoration staging run out of space", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      write(args[0], "Partial text"); throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/both paths need inspection.*Original retained at.*no space left/);
    expect(fs.existsSync(f.target)).toBe(false);
    const remaining = fs.readdirSync(f.root);
    expect(remaining).toHaveLength(1);
    expect(fs.readFileSync(join(f.root, remaining[0]!))).toEqual(prior);
  });

  it("links the complete restoration copy into place and retains a separate original inode", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), link = fs.linkSync;
    fs.chmodSync(f.target, 0o640);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("replacement staging failed"); });
    const observations: Array<{ from: string; absent: boolean; bytes: Buffer }> = [];
    vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      observations.push({ from: String(from), absent: !fs.existsSync(to), bytes: fs.readFileSync(from) });
      link(from, to);
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Original restored.*replacement staging failed/);
    expect(observations).toEqual([{ from: expect.stringMatching(/\.restore\.tmp$/), absent: true, bytes: prior }]);
    expect(fs.existsSync(observations[0]!.from)).toBe(false);
    const backup = join(f.root, fs.readdirSync(f.root).find(name => name !== "CRAFT.md")!);
    expect(fs.readFileSync(f.target)).toEqual(prior); expect(fs.readFileSync(backup)).toEqual(prior);
    expect(fs.statSync(f.target).ino).not.toBe(fs.statSync(backup).ino);
    expect(fs.statSync(f.target).nlink).toBe(1); expect(fs.statSync(backup).nlink).toBe(1);
    if (process.platform !== "win32") expect(fs.statSync(f.target).mode & 0o777).toBe(0o640);
  });

  it("preserves a newer live name taken just before restoration publication", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), link = fs.linkSync;
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("replacement staging failed"); });
    vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      write(to, "Newer editor save\n"); link(from, to);
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/both paths need inspection.*Original retained at/);
    expect(fs.readFileSync(f.target, "utf8")).toBe("Newer editor save\n");
    const backup = join(f.root, fs.readdirSync(f.root).find(name => name !== "CRAFT.md")!);
    expect(fs.readFileSync(backup)).toEqual(prior);
  });

  it("does not copy to the live name after a restoration link fails with EIO", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target);
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("replacement staging failed"); });
    vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("link I/O failure"), { code: "EIO" }); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/both paths need inspection.*Original retained at/);
    expect(fs.existsSync(f.target)).toBe(false);
    const remaining = fs.readdirSync(f.root);
    expect(remaining).toHaveLength(1); expect(fs.readFileSync(join(f.root, remaining[0]!))).toEqual(prior);
  });

  it("names a retained restoration temporary and its cleanup restores a usable preview", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), unlink = fs.unlinkSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("replacement staging failed"); });
    let retained = "";
    vi.spyOn(fs, "unlinkSync").mockImplementation(path => {
      if (String(path).endsWith(".restore.tmp")) { retained = String(path); throw new Error("cleanup denied"); }
      unlink(path);
    });
    let failure: unknown;
    try { replaceCraft(s.preview, f.target, s.current, s.chosen); } catch (error) { failure = error; }
    expect(retained).not.toBe("");
    expect(String(failure)).toContain(`Staged craft text remains at ${retained}: cleanup denied`);
    expect(String(failure)).toMatch(/Original restored.*Remove it before the next preview/);
    expect(fs.readFileSync(f.target)).toEqual(prior); expect(fs.readFileSync(retained)).toEqual(prior);
    expect(fs.statSync(f.target).nlink).toBe(2);
    expect(() => previewCraft(f.spec, f.root, "example")).toThrow(/single-link/);
    unlink(retained);
    expect(previewCraft(f.spec, f.root, "example").files[0]?.current?.sha256).toBe(s.current);
  });

  it("leaves an unowned restoration temporary alone when exclusive creation refuses it", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), open = fs.openSync, write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("replacement staging failed"); });
    let occupied = "";
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (!occupied && String(args[0]).endsWith(".restore.tmp")) { occupied = String(args[0]); write(occupied, "Other writer\n"); }
      return open(...args);
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/both paths need inspection.*Original retained at/);
    expect(occupied).not.toBe(""); expect(fs.readFileSync(occupied, "utf8")).toBe("Other writer\n");
    expect(fs.existsSync(f.target)).toBe(false);
    const backup = fs.readdirSync(f.root).find(name => !name.endsWith(".tmp"))!;
    expect(fs.readFileSync(join(f.root, backup))).toEqual(prior);
  });

  it.skipIf(process.platform !== "linux")("refuses a named pipe during restoration without reading it or overwriting files", () => {
    const f = fixture(), prior = fs.readFileSync(f.target), source = fs.readFileSync(f.source);
    const preserved = join(f.home, "preserved-original.md"), neighbour = join(f.root, "LEARNED.md");
    put(neighbour, "Unselected text\n");
    const script = `
      import fs from "node:fs";
      import { execFileSync } from "node:child_process";
      const { previewCraft, replaceCraft } = await import(${JSON.stringify(new URL("../src/commands/context-craft-refresh.ts", import.meta.url).href)});
      const f = ${JSON.stringify(f)}, preserved = ${JSON.stringify(preserved)};
      const preview = previewCraft(f.spec, f.root, "example"), item = preview.files[0];
      const rename = fs.renameSync; let backup;
      fs.renameSync = (from, to) => {
        rename(from, to); backup = to; rename(to, preserved); execFileSync("mkfifo", [to]);
      };
      try { replaceCraft(preview, f.target, item.current.sha256, item.chosen.sha256); process.exitCode = 1; }
      catch (error) { console.log(JSON.stringify({ message: error.message, backup })); }
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script],
      { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" });
    expect(child.error, child.stderr).toBeUndefined(); expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(child.stdout);
    expect(result.message).toMatch(/both paths need inspection.*Original retained at.*regular/);
    expect(fs.lstatSync(result.backup).isFIFO()).toBe(true);
    expect(fs.existsSync(f.target)).toBe(false);
    expect(fs.readFileSync(preserved)).toEqual(prior); expect(fs.readFileSync(f.source)).toEqual(source);
    expect(fs.readFileSync(neighbour, "utf8")).toBe("Unselected text\n");
  });

  it("retains the real original for an open editor after copy restoration", () => {
    const f = fixture(), s = selected(f), rename = fs.renameSync;
    const editor = fs.openSync(f.target, "r+");
    vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); });
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to); fs.writeFileSync(f.source, "Changed package\n");
    });
    try {
      let failure: unknown;
      try { replaceCraft(s.preview, f.target, s.current, s.chosen); } catch (error) { failure = error; }
      fs.writeSync(editor, "Late editor save\n", 0, "utf8");
      const backups = fs.readdirSync(f.root).filter(name => name !== "CRAFT.md");
      expect(backups).toHaveLength(1);
      expect(fs.readFileSync(join(f.root, backups[0]!), "utf8")).toContain("Late editor save\n");
      expect(fs.readFileSync(f.target, "utf8")).toBe("Earned local text\r\n");
      expect(String(failure)).toMatch(/Original restored.*Original retained at/);
    } finally { fs.closeSync(editor); }
  });

  it.skipIf(process.platform === "win32").each(["stage", "copy"])("keeps metadata on the opened file when the %s name is swapped", kind => {
    const f = fixture(), s = selected(f), neighbour = join(f.home, "neighbour.md");
    put(neighbour, "Unselected text\n"); fs.chmodSync(neighbour, 0o600); fs.chmodSync(f.target, 0o640);
    const open = fs.openSync, write = fs.writeFileSync, copy = fs.copyFileSync;
    const opened = new Map<number, string>(); let swapped = false;
    const swap = (file: unknown) => {
      const name = typeof file === "number" ? opened.get(file) : file;
      if (!swapped && typeof name === "string" && (kind === "copy" ? name === f.target : name.endsWith(".tmp"))) {
        swapped = true; fs.renameSync(name, join(f.home, "displaced.md")); fs.symlinkSync(neighbour, name);
      }
    };
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args); opened.set(fd, String(args[0])); return fd;
    });
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => { write(...args); swap(args[0]); });
    vi.spyOn(fs, "copyFileSync").mockImplementation((...args: Parameters<typeof fs.copyFileSync>) => { copy(...args); swap(args[1]); });
    if (kind === "copy") vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow();
    expect(swapped).toBe(true);
    expect(fs.statSync(neighbour).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(neighbour, "utf8")).toBe("Unselected text\n");
  });

  it.each(["replaced", "restored"])("reports temporary cleanup failure after %s without masking the outcome", outcome => {
    const f = fixture(), s = selected(f), unlink = fs.unlinkSync;
    vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
      if (String(file).endsWith(".tmp")) throw new Error("cleanup denied");
      unlink(file);
    });
    if (outcome === "restored") vi.spyOn(fs, "writeFileSync").mockImplementationOnce(() => { throw new Error("staging failed"); });
    let message: string;
    if (outcome === "replaced") {
      const result = replaceCraft(s.preview, f.target, s.current, s.chosen);
      message = result.recovery!;
      expect(result.state).toBe("replaced"); expect(fs.existsSync(result.backup!)).toBe(true);
    } else {
      let failure: unknown;
      try { replaceCraft(s.preview, f.target, s.current, s.chosen); } catch (error) { failure = error; }
      expect(failure).toBeInstanceOf(Error); message = String(failure);
      expect(message).toMatch(/Original restored.*staging failed/);
      expect(message).toContain("Original retained at");
    }
    expect(message).toMatch(/Staged craft text remains at .*\.tmp.*cleanup denied/);
    expect(message).toContain("Remove it before the next preview.");
    expect(fs.readFileSync(f.target, "utf8")).toBe(outcome === "replaced" ? fs.readFileSync(f.source, "utf8") : "Earned local text\r\n");
  });

  it("retains both versions when an editor saves during restoration", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target);
    const rename = fs.renameSync, link = fs.linkSync, open = fs.openSync, write = fs.writeFileSync;
    const opened = new Map<number, string>(); let backup = "", saved = false;
    const save = () => {
      saved = true; const edit = join(f.home, "editor.tmp");
      put(edit, "Another editor save\n"); rename(edit, f.target);
    };
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to); backup = String(to); fs.writeFileSync(f.source, "Changed package\n");
    });
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const fd = open(...args); opened.set(fd, String(args[0])); return fd;
    });
    vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      link(from, to); if (to === f.target) save();
    });
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      write(...args); if (typeof args[0] === "number" && opened.get(args[0]) === f.target) save();
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Original restored.*Chosen craft bytes changed/);
    expect(saved).toBe(true);
    expect(fs.readFileSync(f.target, "utf8")).toBe("Another editor save\n");
    expect(fs.readFileSync(backup)).toEqual(prior);
  });

  it("leaves an unowned temporary name alone when exclusive creation refuses it", () => {
    const f = fixture(), s = selected(f), open = fs.openSync;
    let occupied = "";
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      if (!occupied && String(args[0]).endsWith(".tmp")) {
        occupied = String(args[0]); fs.writeFileSync(occupied, "Other writer\n");
      }
      return open(...args);
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Original restored.*EEXIST/);
    expect(fs.readFileSync(occupied, "utf8")).toBe("Other writer\n");
    expect(fs.readFileSync(f.target, "utf8")).toBe("Earned local text\r\n");
    expect(fs.readdirSync(f.root)).toHaveLength(3);
  });

  it("retains the original and a partial exclusive copy for inspection after a failed publication", () => {
    const f = fixture(), s = selected(f), write = fs.writeFileSync;
    vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); });
    let writes = 0;
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      if (++writes === 2) { write(args[0], "Partial copy"); throw new Error("copy write failed"); }
      write(...args);
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/both paths need inspection.*Original retained at.*copy write failed/);
    expect(fs.readFileSync(f.target, "utf8")).toBe("Partial copy");
    const backups = fs.readdirSync(f.root).filter(name => name !== "CRAFT.md");
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(join(f.root, backups[0]!), "utf8")).toBe("Earned local text\r\n");
  });

  it.each(["overwrite", "rename", "link"])("preserves a %s save at the last source read without touching neighbouring text", kind => {
    const f = fixture(), s = selected(f), read = fs.readFileSync;
    const neighbour = join(f.root, "LEARNED.md"), late = "Late editor save\n";
    put(neighbour, "Earned knowledge\n");
    let reads = 0;
    vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      const bytes = read(...args);
      if (args[0] === f.source && ++reads === 2) {
        if (kind === "overwrite") fs.writeFileSync(f.target, late);
        else if (kind === "rename") { put(join(f.home, "save.tmp"), late); fs.renameSync(join(f.home, "save.tmp"), f.target); }
        else { if (fs.existsSync(f.target)) fs.unlinkSync(f.target); fs.symlinkSync(neighbour, f.target); }
      }
      return bytes;
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow();
    expect(fs.readFileSync(neighbour, "utf8")).toBe("Earned knowledge\n");
    if (kind !== "link") expect(fs.readFileSync(f.target, "utf8")).toBe(late);
  });

  it("never publishes partial staged text when its write fails", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(file => {
      write(file, "Partial text"); throw new Error("staging write failed");
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/staging write failed/);
    expect(fs.readFileSync(f.target)).toEqual(prior);
  });

  it("uses an exclusive copy when the drive cannot publish hard links", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target);
    const link = vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("no hard links"), { code: "ENOTSUP" }); });
    const result = replaceCraft(s.preview, f.target, s.current, s.chosen);
    expect(link).toHaveBeenCalled(); expect(fs.readFileSync(f.target)).toEqual(fs.readFileSync(f.source));
    expect(fs.readFileSync(result.backup!)).toEqual(prior);
  });

  it("a refused rename leaves the original and its name unchanged", () => {
    const f = fixture(), s = selected(f), before = tree(f.home);
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw Object.assign(new Error("file is open"), { code: "EBUSY" }); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Cannot move.*nothing changed.*file is open/);
    expect(tree(f.home)).toEqual(before);
  });

  it.skipIf(!process.getuid)("refuses a differently owned target before moving it", () => {
    const f = fixture(), s = selected(f), uid = fs.lstatSync(f.target).uid, before = tree(f.home);
    vi.spyOn(process, "getuid").mockReturnValue(uid + 1);
    const rename = vi.spyOn(fs, "renameSync");
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/belongs to another user/);
    expect(rename).not.toHaveBeenCalled(); expect(tree(f.home)).toEqual(before);
  });

  it.each([false, true])("restores a moved link as a link without changing its referent (macOS link semantics=%s)", mac => {
    const f = fixture(), s = selected(f), rename = fs.renameSync, neighbour = join(f.root, "LEARNED.md");
    put(neighbour, "Earned knowledge\n");
    const link = fs.linkSync;
    if (mac) vi.spyOn(fs, "linkSync").mockImplementation((from, to) => link(fs.lstatSync(from).isSymbolicLink() ? fs.realpathSync(from) : from, to));
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      fs.unlinkSync(f.target); fs.symlinkSync(neighbour, f.target); rename(from, to);
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/symlinks/);
    expect(fs.lstatSync(f.target).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(f.target)).toBe(neighbour);
    const backups = fs.readdirSync(f.root).filter(name => name !== "CRAFT.md" && name !== "LEARNED.md");
    expect(backups).toHaveLength(1);
    expect(fs.readlinkSync(join(f.root, backups[0]!))).toBe(neighbour);
    expect(fs.statSync(neighbour).nlink).toBe(1);
    expect(fs.readFileSync(neighbour, "utf8")).toBe("Earned knowledge\n");
  });

  it("an interrupted move previews Missing without changes and the default installer can fill it later", () => {
    const f = fixture(), prior = fs.readFileSync(f.target), backup = `${f.target}.backup-interrupted`;
    fs.renameSync(f.target, backup);
    const before = tree(f.home), preview = previewCraft(f.spec, f.root, "example");
    expect(preview.files[0]?.state).toBe("missing"); expect(tree(f.home)).toEqual(before);
    expect(installTopologyDefaults({ specDir: f.spec, topologyRoot: f.root, rigName: "example" }).installed).toContain(f.target);
    expect(fs.readFileSync(f.target)).toEqual(fs.readFileSync(f.source)); expect(fs.readFileSync(backup)).toEqual(prior);
  });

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

  it("preserves a target name taken again after moving the backup", () => {
    const f = fixture(), s = selected(f), rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => {
      rename(from, to); fs.writeFileSync(f.target, "Edit made during backup\n");
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/both paths need inspection.*Original retained at.*target:/);
    expect(fs.readFileSync(f.target, "utf8")).toBe("Edit made during backup\n");
  });

  it("a failed staged write restores the complete original and cleans the partial temporary", () => {
    const f = fixture(), s = selected(f), prior = fs.readFileSync(f.target), write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementationOnce(file => {
      write(file, "Partial replacement"); throw new Error("no space left");
    });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Original restored.*no space left/);
    expect(fs.readFileSync(f.target)).toEqual(prior);
    const backups = fs.readdirSync(f.root).filter(name => name !== "CRAFT.md");
    expect(backups).toHaveLength(1); expect(fs.readFileSync(join(f.root, backups[0]!))).toEqual(prior);
  });

  it("a refused move or a changed moved file prevents publication", () => {
    const f = fixture(), s = selected(f), before = fs.readFileSync(f.target), rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementationOnce(() => { throw new Error("backup denied"); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/backup denied/);
    expect(fs.readFileSync(f.target)).toEqual(before);
    vi.mocked(fs.renameSync).mockImplementationOnce((from, to) => { fs.writeFileSync(f.target, "New edit\n"); rename(from, to); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Original restored.*moved craft file changed/);
    expect(fs.readFileSync(f.target, "utf8")).toBe("New edit\n");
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
    const f = fixture(), s = selected(f), rename = fs.renameSync, prior = fs.readFileSync(f.target);
    vi.spyOn(fs, "renameSync").mockImplementationOnce((from, to) => { rename(from, to); fs.writeFileSync(f.source, "New package\n"); });
    expect(() => replaceCraft(s.preview, f.target, s.current, s.chosen)).toThrow(/Original restored.*Chosen craft bytes changed/);
    expect(fs.readFileSync(f.target)).toEqual(prior);
  });
});
