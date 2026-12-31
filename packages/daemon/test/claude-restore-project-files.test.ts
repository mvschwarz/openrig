// #5782: managed reading material is available inside the launch project without widening Claude's permissions.
import { afterEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { buildPostCompactRestorePrompt } from "../src/domain/claude-compaction-enforcer.js";

const { boundForClaude, saveFullText, projectCompactionDir } = createRequire(import.meta.url)("../assets/plugins/openrig-core/hooks/scripts/context-output.cjs");
const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function fixture(seat = "one@lab", root?: string) {
  root ??= fs.mkdtempSync(path.join(tmpdir(), "restore-project-"));
  root = fs.realpathSync(root);
  roots.push(root);
  const project = path.join(root, "launch");
  const home = path.join(root, "home");
  fs.mkdirSync(project, { recursive: true });
  const markerPath = path.join(home, "compaction", "restore-pending", `${seat}.json`);
  fs.mkdirSync(path.dirname(markerPath), { recursive: true });
  const marker = JSON.stringify({ sessionName: seat, outputDir: "/old-explicit/packet", postCompactInstruction: `marker for ${seat}` });
  fs.writeFileSync(markerPath, marker);
  const extra = path.join(root, `${seat}.extra.md`);
  fs.writeFileSync(extra, `extra for ${seat}\n漢字🙂\n`);
  const input = { sessionName: seat, openrigHome: home, launchProjectDir: project, postCompactInstructionFilePath: extra };
  return { root, project, home, markerPath, marker, extra, input };
}

const copies = (prompt: string): string[] => [...prompt.matchAll(/(?:at |file: )(.*?)\.context\.txt\./g)].map(m => `${m[1]}.context.txt`);

it("a second creator can use storage while the first ignore file is being written", () => {
  const f = fixture(), dir = path.join(f.project, ".openrig", "compaction");
  const write = fs.writeFileSync;
  let paused = false, second: string | null = null;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (!paused && path.dirname(String(file)) === dir) {
      paused = true;
      write(file, "", { flag: "wx", mode: 0o600 });
      second = projectCompactionDir(f.project);
      return write(file, "*\n", { flag: "w", mode: 0o600 });
    }
    return write(file, ...args);
  });
  expect(projectCompactionDir(f.project)).toBe(dir);
  expect(second).toBe(dir);
  expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
});

it("a full drive leaves no incomplete ignore file and storage recovers after space returns", () => {
  const f = fixture(), dir = path.join(f.project, ".openrig", "compaction");
  const write = fs.writeFileSync;
  const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (path.dirname(String(file)) === dir) {
      write(file, "", { flag: "wx", mode: 0o600 });
      throw Object.assign(new Error("fixture full ignore drive"), { code: "ENOSPC" });
    }
    return write(file, ...args);
  });
  expect(projectCompactionDir(f.project)).toBe(null);
  expect(fs.readdirSync(dir)).toEqual([]);
  fault.mockRestore();
  expect(projectCompactionDir(f.project)).toBe(dir);
  expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
});

it("repairs an empty own ignore file left by an earlier failed write", () => {
  const f = fixture(), dir = path.join(f.project, ".openrig", "compaction");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), "");
  expect(projectCompactionDir(f.project)).toBe(dir);
  expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
});

it("keeps project storage on filesystems without hard links", () => {
  const f = fixture(), dir = path.join(f.project, ".openrig", "compaction");
  vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("fixture no hard links"), { code: "EOPNOTSUPP" }); });
  expect(projectCompactionDir(f.project)).toBe(dir);
  expect(fs.readdirSync(dir)).toEqual([".gitignore"]);
  expect(fs.readFileSync(path.join(dir, ".gitignore"), "utf8")).toBe("*\n");
});

it.each(["directory", "ignore"].flatMap(kind => [true, false].map(valid => ({ kind, valid }))))(
  "rechecks a concurrent $kind creator once with the same checks (valid=$valid)", ({ kind, valid }) => {
    const f = fixture();
    const dir = path.join(f.project, ".openrig", "compaction");
    const mkdir = fs.mkdirSync, write = fs.writeFileSync;
    let conflicts = 0;
    if (kind === "directory") {
      vi.spyOn(fs, "mkdirSync").mockImplementation((file, ...args) => {
        if (String(file) === path.join(f.project, ".openrig") && conflicts++ === 0) {
          if (valid) mkdir(file, ...args); else write(file, "not a directory");
          throw Object.assign(new Error("fixture concurrent directory"), { code: "EEXIST" });
        }
        return mkdir(file, ...args);
      });
    } else {
      vi.spyOn(fs, "linkSync").mockImplementation((source, file) => {
        if (String(file) === path.join(dir, ".gitignore") && conflicts++ === 0) {
          write(file, valid ? "*\n" : "x\n");
          throw Object.assign(new Error("fixture concurrent ignore"), { code: "EEXIST" });
        }
        throw new Error(`unexpected fixture link ${source} to ${file}`);
      });
    }
    expect(projectCompactionDir(f.project)).toBe(valid ? dir : null);
    expect(conflicts).toBe(1);
  },
);

it("cleans a failed exclusive ignore write when hard links are unavailable", () => {
  const f = fixture(), dir = path.join(f.project, ".openrig", "compaction");
  vi.spyOn(fs, "linkSync").mockImplementation(() => { throw Object.assign(new Error("fixture no hard links"), { code: "EOPNOTSUPP" }); });
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (typeof file === "number") {
      write(file, "*");
      throw Object.assign(new Error("fixture full fallback drive"), { code: "ENOSPC" });
    }
    return write(file, ...args);
  });
  expect(projectCompactionDir(f.project)).toBe(null);
  expect(fs.readdirSync(dir)).toEqual([]);
});

it.each(["staging", "stream", "publish"].flatMap(stage => ["automatic", "env", "daemon", "argument"].map(selection => ({ stage, selection }))))(
  "packet $stage failure uses home only for automatic project output ($selection)", ({ stage, selection }) => {
    const f = fixture();
    const packets = path.join(f.project, ".openrig", "compaction", "packets");
    const transcript = path.join(f.root, "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({ type: "user", sessionId: "full-drive-fixture", message: { role: "user", content: "COMPLETE_PACKET_CANARY" } }) + "\n");
    const preload = path.join(f.root, "full-project.cjs");
    fs.writeFileSync(preload, `const fs = require("node:fs"), path = require("node:path");
const root = ${JSON.stringify(packets)}, stage = ${JSON.stringify(stage)};
const fail = () => { throw Object.assign(new Error("fixture project drive full"), { code: "ENOSPC" }); };
const mkdtemp = fs.mkdtempSync, open = fs.openSync, write = fs.writeFileSync, close = fs.closeSync, remove = fs.rmSync;
const projectFds = new Set();
fs.mkdtempSync = (prefix, ...args) => { if (stage === "staging" && path.dirname(prefix) === root && path.basename(prefix).startsWith(".partial-")) fail(); return mkdtemp(prefix, ...args); };
fs.openSync = (file, ...args) => { const fd = open(file, ...args); if (String(file).startsWith(root + path.sep)) projectFds.add(fd); return fd; };
fs.closeSync = fd => { projectFds.delete(fd); return close(fd); };
fs.rmSync = (file, ...args) => { if (String(file).startsWith(root + path.sep) && projectFds.size) throw new Error("packet sinks must close before cleanup"); return remove(file, ...args); };
fs.writeFileSync = (file, ...args) => {
  if (stage === "stream" && projectFds.has(file)) { write(file, "partial"); fail(); }
  if (stage === "publish" && String(file).startsWith(root + path.sep) && path.basename(String(file)) === "restore-summary.json") { write(file, "partial"); fail(); }
  return write(file, ...args);
};`);
    const writer = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/restore-from-jsonl.mjs", import.meta.url));
    const run = spawnSync(process.execPath, ["--require", preload, writer, "--jsonl", transcript, "--json", ...(selection === "argument" ? ["--out", packets] : [])], {
      encoding: "utf8", env: { ...process.env, OPENRIG_COMPACTION_OUT_ROOT: selection === "env" ? packets : undefined,
        OPENRIG_COMPACTION_PACKET_ROOT: selection === "daemon" ? packets : undefined,
        OPENRIG_HOME: f.home, OPENRIG_SEAT_PROJECT_DIR: f.project },
    });
    if (selection === "automatic") {
      expect(run.status, run.stderr).toBe(0);
      const output = JSON.parse(run.stdout).outputDir;
      expect(path.dirname(output)).toBe(path.join(f.home, "run", "compaction-restore"));
      expect(fs.readFileSync(path.join(output, "transcript.txt"), "utf8")).toContain("COMPLETE_PACKET_CANARY");
      expect(run.stderr).toContain("retrying");
      expect(run.stderr).toContain("home");
    } else {
      expect(run.status).not.toBe(0);
      expect(run.stderr).toContain("fixture project drive full");
      expect(fs.existsSync(path.join(f.home, "run", "compaction-restore"))).toBe(false);
      expect(run.stderr).not.toContain("retrying");
    }
    expect(fs.readdirSync(packets)).toEqual([]);
  },
);

it.each(["both", "daemon", "old-home", "old-home-no-project", "relative-daemon", "relative-seat", "argument"])(
  "writer packet root precedence ($0)", selection => {
    const f = fixture();
    const writer = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/restore-from-jsonl.mjs", import.meta.url));
    const seat = selection === "relative-seat" ? "relative seat packets" : path.join(f.root, "seat packets");
    const daemon = path.join(f.root, "daemon packets");
    const home = path.join(f.home, "run", "compaction-restore");
    const transcript = path.join(f.root, "transcript.jsonl");
    fs.writeFileSync(transcript, JSON.stringify({ type: "user", sessionId: "precedence", message: { role: "user", content: "ROOT_PRECEDENCE_CANARY" } }) + "\n");
    const run = spawnSync(process.execPath, [writer, "--jsonl", transcript, "--json",
      ...(selection === "argument" ? ["--out", path.join(f.root, "argument packets")] : [])], {
      cwd: f.project, encoding: "utf8", env: { ...process.env, OPENRIG_HOME: f.home,
        OPENRIG_SEAT_PROJECT_DIR: selection === "old-home-no-project" ? undefined : f.project, CLAUDE_PROJECT_DIR: undefined,
        OPENRIG_COMPACTION_OUT_ROOT: ["both", "relative-seat", "argument"].includes(selection) ? seat : undefined,
        OPENRIG_COMPACTION_PACKET_ROOT: selection.startsWith("old-home") ? home : selection === "relative-daemon" ? "relative daemon packets" : daemon },
    });
    expect(run.status, run.stderr).toBe(0);
    const output = JSON.parse(run.stdout).outputDir;
    const expected = selection === "argument" ? path.join(f.root, "argument packets")
      : ["both", "relative-seat"].includes(selection) ? path.resolve(f.project, seat)
      : selection === "daemon" ? daemon
      : selection === "old-home-no-project" ? home : path.join(f.project, ".openrig", "compaction", "packets");
    expect(path.dirname(output)).toBe(expected);
    expect(fs.readFileSync(path.join(output, "transcript.txt"), "utf8")).toContain("ROOT_PRECEDENCE_CANARY");
  },
);

it.skipIf(process.platform === "win32").each([
  ".openrig", ".openrig/compaction", ".openrig/compaction/packets", ".openrig/compaction/.gitignore",
])("rejects a real link at %s before creating storage through it, and packets use home fallback", relative => {
  const f = fixture();
  const outside = path.join(f.root, "outside"); fs.mkdirSync(outside);
  const link = path.join(f.project, relative);
  fs.mkdirSync(path.dirname(link), { recursive: true });
  const target = relative.endsWith(".gitignore") ? path.join(outside, "ignore") : relative === ".openrig/compaction" ? f.project : outside;
  if (relative.endsWith(".gitignore")) fs.writeFileSync(target, "*\n");
  fs.symlinkSync(target, link);
  const before = fs.readdirSync(outside);
  expect(projectCompactionDir(f.project, { packets: true })).toBeNull();
  expect(fs.readdirSync(outside)).toEqual(before);
  expect(fs.existsSync(path.join(f.project, ".gitignore"))).toBe(false);

  const transcript = path.join(f.root, "transcript.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", sessionId: "local-storage-test", message: { role: "user", content: "storage fixture" } }) + "\n");
  const writer = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/claude-compaction-restore/scripts/restore-from-jsonl.mjs", import.meta.url));
  const run = spawnSync(process.execPath, [writer, "--jsonl", transcript, "--json"], { encoding: "utf8",
    env: { ...process.env, OPENRIG_COMPACTION_OUT_ROOT: undefined, OPENRIG_HOME: f.home, OPENRIG_SEAT_PROJECT_DIR: f.project } });
  expect(run.status, run.stderr).toBe(0);
  const packet = JSON.parse(run.stdout).outputDir;
  expect(path.dirname(packet)).toBe(path.join(f.home, "run", "compaction-restore"));
  expect(fs.readFileSync(path.join(packet, "transcript.txt"), "utf8")).toContain("storage fixture");
  expect(fs.readdirSync(outside)).toEqual(before);
  expect(fs.existsSync(path.join(f.project, ".gitignore"))).toBe(false);
});

it("rejects an oversized ignore file without reading its contents", () => {
  const f = fixture();
  const dir = path.join(f.project, ".openrig", "compaction"); fs.mkdirSync(dir, { recursive: true });
  const ignore = path.join(dir, ".gitignore"); fs.writeFileSync(ignore, "owner ignore file\n");
  const read = vi.spyOn(fs, "readFileSync");
  expect(projectCompactionDir(f.project)).toBeNull();
  expect(read).not.toHaveBeenCalledWith(ignore, "utf8");
});

it("copies a project-relative extra from the launch project rather than the daemon cwd", () => {
  const f = fixture();
  const extra = path.join(f.project, "docs", "extra.md"); fs.mkdirSync(path.dirname(extra));
  fs.writeFileSync(extra, "project-relative instructions\n");
  expect(path.resolve(f.project)).not.toBe(process.cwd());
  const prompt = buildPostCompactRestorePrompt({ ...f.input, postCompactInstructionFilePath: "docs/extra.md" });
  const files = copies(prompt);
  expect(files).toHaveLength(2);
  expect(fs.readFileSync(files[1]!, "utf8")).toBe("project-relative instructions\n");
  expect(prompt).toContain(`Reading copy of ${extra}.`);
});

it.skipIf(process.platform === "win32")("compares physical packet and project paths for a linked launch project", () => {
  const f = fixture();
  const alias = path.join(f.root, "project-alias"); fs.symlinkSync(f.project, alias);
  const packet = path.join(fs.realpathSync(f.project), ".openrig", "compaction", "packets", "ready"); fs.mkdirSync(packet, { recursive: true });
  const prompt = buildPostCompactRestorePrompt({ ...f.input, launchProjectDir: alias,
    packetClaim: { source: "marker", outputDir: packet, session: "one@lab", jobId: "job", release: "release job" } });
  expect(prompt).not.toContain("The recorded packet is outside the launch project");
  expect(prompt).toContain(`The packet held for you is ${packet}`);
});

it.skipIf(process.platform === "win32")("warns when an older packet's path resolves outside the launch project", () => {
  const f = fixture();
  const outside = path.join(f.root, "old-packet"); fs.mkdirSync(outside);
  const link = path.join(f.project, "old-packet-link"); fs.symlinkSync(outside, link);
  const prompt = buildPostCompactRestorePrompt({ ...f.input,
    packetClaim: { source: "marker", outputDir: link, session: "one@lab", jobId: "job", release: "release job" } });
  expect(prompt).toContain("The recorded packet is outside the launch project");
  expect(prompt).toContain(`The packet held for you is ${link}`);
  expect(fs.readdirSync(outside)).toEqual([]);
});

it("names immutable launch-project copies of the complete marker and extra, leaving operational files and old packet paths intact", () => {
  const f = fixture();
  const prompt = buildPostCompactRestorePrompt({ ...f.input,
    packetClaim: { source: "marker", outputDir: "/old-explicit/packet", session: "one@lab", jobId: "old-job", release: "release old-job" } });
  const [markerCopy, extraCopy] = copies(prompt);
  expect(markerCopy).toBeTruthy(); expect(extraCopy).toBeTruthy();
  for (const file of [markerCopy!, extraCopy!]) {
    expect(path.dirname(file)).toBe(path.join(f.project, ".openrig", "compaction"));
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(fs.readFileSync(markerCopy!, "utf8")).toBe(f.marker);
  expect(fs.readFileSync(extraCopy!, "utf8")).toBe(fs.readFileSync(f.extra, "utf8"));
  expect(fs.readFileSync(f.markerPath, "utf8")).toBe(f.marker);
  expect(prompt).toContain("The packet held for you is /old-explicit/packet");
  expect(prompt).toContain("release old-job");
  expect(fs.readFileSync(path.join(f.project, ".openrig", "compaction", ".gitignore"), "utf8")).toBe("*\n");
});

it("two seats sharing a launch project in the same millisecond retain their own snapshots across retries", () => {
  const first = fixture();
  const second = fixture("two@lab", first.root);
  vi.spyOn(Date, "now").mockReturnValue(1234);
  const a = copies(buildPostCompactRestorePrompt(first.input));
  const b = copies(buildPostCompactRestorePrompt(second.input));
  const retry = copies(buildPostCompactRestorePrompt(first.input));
  expect(retry).toEqual(a);
  expect(new Set([...a, ...b, ...retry]).size).toBe(4);
  for (const [files, seat] of [[a, "one@lab"], [b, "two@lab"], [retry, "one@lab"]] as const) {
    for (const file of files) expect(fs.readFileSync(file, "utf8")).toContain(seat);
  }
});

it("keeps available instructions when the marker is missing, and names the missing source", () => {
  const f = fixture();
  fs.unlinkSync(f.markerPath);
  const prompt = buildPostCompactRestorePrompt({ ...f.input, postCompactInstruction: "Continue the migration." });
  expect(prompt).toContain(`Pending restore marker could not be read at ${f.markerPath}`);
  expect(prompt).toContain("Continue the migration.");
  expect(copies(prompt)).toHaveLength(1);
  expect(fs.readFileSync(copies(prompt)[0]!, "utf8")).toContain("extra for one@lab");
});

it("a failed copy save keeps the restore request and names each gap instead of promising an unreadable copy", () => {
  const f = fixture();
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (String(file).includes(".context.txt")) throw new Error("fixture disk full");
    return write(file, ...args);
  });
  const prompt = buildPostCompactRestorePrompt({ ...f.input, postCompactInstruction: "Keep working from the map." });
  expect(prompt).toContain("Pending restore marker reading copy could not be saved (fixture disk full)");
  expect(prompt).toContain("Additional post-compaction instructions reading copy could not be saved (fixture disk full)");
  expect(prompt).toContain("Keep working from the map.");
  expect(prompt).toContain(`pending restore marker at ${f.markerPath}.`);
  expect(prompt).toContain(`instruction file: ${f.extra}.`);
  expect(prompt).toContain("may be blocked by Claude's read policy");
  expect(copies(prompt)).toEqual([]);
});

it("keeps the original sources for an unavailable project and warns that the native read block may prevent a read", () => {
  const f = fixture();
  const prompt = buildPostCompactRestorePrompt({ ...f.input, launchProjectDir: path.join(f.root, "missing") });
  const files = copies(prompt);
  expect(files).toHaveLength(0);
  expect(prompt).toContain(`pending restore marker at ${f.markerPath}.`);
  expect(prompt).toContain(`instruction file: ${f.extra}.`);
  expect(prompt).toContain("may be blocked by Claude's read policy");
});

it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a real read-only project keeps complete hook text at home and the request names its original readable sources", () => {
  const f = fixture();
  const dir = path.join(f.project, ".openrig", "compaction");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".gitignore"), "*\n");
  fs.chmodSync(dir, 0o500);
  try {
    const text = "complete readonly restore 🙂\n".repeat(1000);
    const saved = boundForClaude(text, { base: f.markerPath, projectDir: f.project, notice: ({ location }: { location: string }) => location });
    expect(saved.output.fullPath).toBeTruthy();
    expect(path.dirname(saved.output.fullPath)).toBe(path.dirname(f.markerPath));
    expect(fs.readFileSync(saved.output.fullPath, "utf8")).toBe(text);
    expect(saved.text).toContain("may be blocked by Claude's read policy");
    const prompt = buildPostCompactRestorePrompt(f.input);
    expect(prompt).toContain(`pending restore marker at ${f.markerPath}.`);
    expect(prompt).toContain(`instruction file: ${f.extra}.`);
    expect(prompt).toContain("may be blocked by Claude's read policy");
    expect(prompt).not.toContain(`This is a reading copy of ${f.markerPath}`);
    expect(fs.readFileSync(f.markerPath, "utf8")).toBe(f.marker);
  } finally { fs.chmodSync(dir, 0o700); }
});

it("repeated busy-seat restore retries reuse complete immutable copies, and a changed marker preserves the prior one", () => {
  const f = fixture();
  const first = copies(buildPostCompactRestorePrompt(f.input));
  for (let retry = 0; retry < 20; retry++) expect(copies(buildPostCompactRestorePrompt(f.input))).toEqual(first);
  const dir = path.join(f.project, ".openrig", "compaction");
  expect(fs.readdirSync(dir).filter(name => name.endsWith(".context.txt"))).toHaveLength(2);
  const changed = f.marker + "\n";
  fs.writeFileSync(f.markerPath, changed);
  const next = copies(buildPostCompactRestorePrompt(f.input));
  expect(next[0]).not.toBe(first[0]);
  expect(next[1]).toBe(first[1]);
  expect(fs.readFileSync(first[0]!, "utf8")).toBe(f.marker);
  expect(fs.readFileSync(next[0]!, "utf8")).toBe(changed);
});

it.each([
  { kind: "folder", explicit: true }, { kind: "folder", explicit: false },
  { kind: "script", explicit: true }, { kind: "script", explicit: false },
])("a standalone skill $kind still writes a complete packet without its plugin parent (explicit=$explicit)", ({ kind, explicit }) => {
  const f = fixture();
  const skill = fileURLToPath(new URL("../assets/plugins/openrig-core/skills/claude-compaction-restore", import.meta.url));
  const standalone = path.join(f.root, "standalone");
  fs.mkdirSync(standalone);
  if (kind === "folder") fs.cpSync(skill, standalone, { recursive: true });
  else {
    fs.mkdirSync(path.join(standalone, "scripts"));
    fs.copyFileSync(path.join(skill, "scripts", "restore-from-jsonl.mjs"), path.join(standalone, "scripts", "restore-from-jsonl.mjs"));
  }
  const transcript = path.join(f.root, "transcript.jsonl");
  fs.writeFileSync(transcript, JSON.stringify({ type: "user", sessionId: "standalone-session", message: { role: "user", content: "STANDALONE_CANARY" } }) + "\n");
  const run = spawnSync(process.execPath, [path.join(standalone, "scripts", "restore-from-jsonl.mjs"), "--jsonl", transcript, ...(explicit ? ["--out", path.join(f.root, "packets")] : []), "--json"], {
    encoding: "utf8", env: { ...process.env, OPENRIG_COMPACTION_OUT_ROOT: undefined, OPENRIG_HOME: f.home, OPENRIG_SEAT_PROJECT_DIR: f.project, CLAUDE_PROJECT_DIR: f.project },
  });
  expect(run.status, run.stderr).toBe(0);
  const packet = JSON.parse(run.stdout).outputDir;
  expect(path.dirname(packet)).toBe(explicit ? path.join(f.root, "packets") : kind === "folder"
    ? path.join(f.project, ".openrig", "compaction", "packets") : path.join(f.home, "run", "compaction-restore"));
  expect(fs.readFileSync(path.join(packet, "transcript.txt"), "utf8")).toContain("STANDALONE_CANARY");
  expect(fs.readFileSync(path.join(packet, "restore-instructions.md"), "utf8")).toContain("standalone-session");
});

it("a full project filesystem retains the full hook text at home instead of dropping it", () => {
  const f = fixture();
  const dir = path.join(f.project, ".openrig", "compaction");
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (path.dirname(String(file)) === dir && String(file).endsWith(".context.txt")) throw Object.assign(new Error("fixture project full"), { code: "ENOSPC" });
    return write(file, ...args);
  });
  const text = "full filesystem context 🙂\n".repeat(1000);
  const options = { base: f.markerPath, projectDir: f.project, notice: ({ location }: { location: string }) => location };
  const saved = boundForClaude(text, options);
  expect(path.dirname(saved.output.fullPath)).toBe(path.dirname(f.markerPath));
  expect(fs.readFileSync(saved.output.fullPath, "utf8")).toBe(text);
  expect(saved.text).toContain("may be blocked by Claude's read policy");
  const next = boundForClaude(text, options);
  expect(next.output.fullPath).not.toBe(saved.output.fullPath);
  expect(fs.readFileSync(next.output.fullPath, "utf8")).toBe(text);
});

it("repairs an incomplete digest-named copy and reuses the complete replacement on subsequent retries", () => {
  const f = fixture();
  const first = copies(buildPostCompactRestorePrompt(f.input));
  fs.writeFileSync(first[0]!, f.marker.slice(0, 10));
  expect(copies(buildPostCompactRestorePrompt(f.input))).toEqual(first);
  expect(fs.readFileSync(first[0]!, "utf8")).toBe(f.marker);
  const complete = fs.statSync(first[0]!);
  for (let retry = 0; retry < 20; retry++) expect(copies(buildPostCompactRestorePrompt(f.input))).toEqual(first);
  expect(fs.statSync(first[0]!).ino).toBe(complete.ino);
  expect(fs.readdirSync(path.dirname(first[0]!)).filter(name => name !== ".gitignore")).toHaveLength(2);
});

it("a partial write publishes no reusable copy, cleans its temporary file, and succeeds on retry", () => {
  const f = fixture();
  const dir = path.join(f.project, ".openrig", "compaction");
  const write = fs.writeFileSync;
  const failure = vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (String(file).includes(".context.txt")) {
      write(file, "partial", { flag: "wx", mode: 0o600 });
      throw Object.assign(new Error("fixture disk full after partial write"), { code: "ENOSPC" });
    }
    return write(file, ...args);
  });
  const options = { projectDir: f.project, reuse: true, fallbackToBase: false };
  expect(saveFullText(f.markerPath, f.marker, options)).toMatchObject({ fullPath: null, saveError: expect.stringContaining("disk full") });
  expect(fs.readdirSync(dir)).toEqual([".gitignore"]);
  failure.mockRestore();
  const saved = saveFullText(f.markerPath, f.marker, options);
  expect(fs.readFileSync(saved.fullPath, "utf8")).toBe(f.marker);
  expect(fs.statSync(saved.fullPath).mode & 0o777).toBe(0o600);
});

it("a failed atomic publication leaves no partial copy and can be retried", () => {
  const f = fixture();
  const failure = vi.spyOn(fs, "renameSync").mockImplementation(() => { throw new Error("fixture publication refused"); });
  const options = { projectDir: f.project, reuse: true, fallbackToBase: false };
  expect(saveFullText(f.markerPath, f.marker, options)).toEqual({ fullPath: null, saveError: "fixture publication refused" });
  expect(fs.readdirSync(path.join(f.project, ".openrig", "compaction"))).toEqual([".gitignore"]);
  failure.mockRestore();
  expect(fs.readFileSync(saveFullText(f.markerPath, f.marker, options).fullPath, "utf8")).toBe(f.marker);
});

it.skipIf(process.platform === "win32")("does not follow or replace a symlink at a reusable copy's path", () => {
  const f = fixture();
  const [marker] = copies(buildPostCompactRestorePrompt(f.input));
  const outside = path.join(f.root, "unrelated.txt");
  fs.writeFileSync(outside, "leave this intact");
  fs.unlinkSync(marker!);
  fs.symlinkSync(outside, marker!);
  const prompt = buildPostCompactRestorePrompt(f.input);
  expect(prompt).toContain("reading copy could not be saved (Saved context path is not a regular file)");
  expect(fs.lstatSync(marker!).isSymbolicLink()).toBe(true);
  expect(fs.readFileSync(outside, "utf8")).toBe("leave this intact");
});

it("saves all long hook text in the launch project; a failed save still delivers a bounded beginning and its named gap", () => {
  const f = fixture();
  const text = "漢字🙂 ".repeat(4000);
  const options = { base: f.markerPath, projectDir: f.project, notice: ({ location }: { location: string }) => location };
  const good = boundForClaude(text, options);
  expect(path.dirname(good.output.fullPath)).toBe(path.join(f.project, ".openrig", "compaction"));
  expect(fs.readFileSync(good.output.fullPath, "utf8")).toBe(text);
  const write = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
    if (String(file).endsWith(".context.txt")) throw new Error("fixture disk full");
    return write(file, ...args);
  });
  const bad = boundForClaude(text, options);
  expect(bad.output.fullPath).toBeNull();
  expect(bad.text).toContain("fixture disk full");
  expect(bad.text).toContain("漢字🙂");
  expect(bad.text).toContain("were left out");
  expect(Buffer.byteLength(JSON.stringify(bad.text)) - 2).toBeLessThanOrEqual(9800);
});
