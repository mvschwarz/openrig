import { createHash } from "node:crypto";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { CodexRuntimeAdapter } from "../src/adapters/codex-runtime-adapter.js";
import type { ProjectionPlan } from "../src/domain/projection-planner.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";
import { mockTmuxAdapter } from "./helpers/test-app.js";

// Real public projection and filesystem; every terminal operation is forbidden. No daemon or provider.
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });
const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x80, 0x81, 0xff, 0x00]);

function fixture(runtime: "claude-code" | "codex", mode: "complete" | "missing-reader" | "copy-fails" = "complete") {
  const root = fs.mkdtempSync(path.join(tmpdir(), "skill-payload-"));
  roots.push(root);
  const source = path.join(root, "source"), cwd = path.join(root, "project"), skills = path.join(root, "seat", "skills");
  fs.mkdirSync(path.join(source, "assets"), { recursive: true });
  fs.mkdirSync(cwd);
  fs.writeFileSync(path.join(source, "SKILL.md"), "# Payload\r\nPreserve café and CRLF.\r\n");
  fs.writeFileSync(path.join(source, "assets", "image.png"), payload);
  fs.writeFileSync(path.join(source, "helper.sh"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const walk = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
    entry.isDirectory() ? walk(path.join(dir, entry.name)).map(file => path.join(entry.name, file)) : [entry.name]);
  const copied: string[] = [];
  const fsOps = {
    readFile: (file: string) => fs.readFileSync(file, "utf8"),
    readBytes: mode === "missing-reader" ? undefined : (file: string) => fs.readFileSync(file),
    writeFile: (file: string, text: string) => fs.writeFileSync(file, text),
    copyFile: (from: string, to: string) => {
      if (mode === "copy-fails") throw new Error("fixture copy refused");
      fs.copyFileSync(from, to);
      copied.push(to);
    },
    exists: fs.existsSync,
    mkdirp: (dir: string) => { fs.mkdirSync(dir, { recursive: true }); },
    listFiles: walk,
    statMode: (file: string) => fs.statSync(file).mode,
    chmod: fs.chmodSync,
  };
  const tmux = new Proxy(mockTmuxAdapter(), { get() { throw new Error("Projection must not use a terminal"); } });
  const adapter = runtime === "claude-code" ? new ClaudeCodeAdapter({ tmux, fsOps }) : new CodexRuntimeAdapter({ tmux, fsOps });
  const binding: NodeBinding = { id: "binding", nodeId: "node", tmuxSession: null, tmuxWindow: null, tmuxPane: null,
    cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd, seatSkillsRoot: skills };
  const plan: ProjectionPlan = { runtime, cwd, entries: [{ category: "skill", effectiveId: "payload", sourceSpec: "fixture",
    sourcePath: root, resourcePath: "source", absolutePath: source, classification: "safe_projection" }],
    startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] };
  return { root, source, copied, target: path.join(skills, "payload"), project: () => adapter.project(plan, binding) };
}

describe.each(["claude-code", "codex"] as const)("%s skill payload projection", runtime => {
  it("preserves binary payload bytes, executable mode and the recorded ownership hash", async () => {
    const f = fixture(runtime);
    expect(await f.project()).toMatchObject({ projected: ["payload"], failed: [] });
    const image = path.join(f.target, "assets", "image.png");
    expect(fs.readFileSync(image)).toEqual(payload);
    expect(fs.readFileSync(path.join(f.target, "SKILL.md"))).toEqual(Buffer.from("# Payload\r\nPreserve café and CRLF.\r\n"));
    if (process.platform !== "win32") expect(fs.statSync(path.join(f.target, "helper.sh")).mode & 0o777).toBe(0o755);
    const record: unknown = JSON.parse(fs.readFileSync(path.join(f.root, "seat", "skill-projections.json"), "utf8"));
    expect(record).toMatchObject({ files: { [image]: { sha256: createHash("sha256").update(payload).digest("hex") } } });
  });

  it("refreshes changed bytes even when decoding both versions as UTF-8 gives the same text", async () => {
    const f = fixture(runtime);
    await f.project();
    const changed = Buffer.from(payload);
    changed[8] = 0x82;
    expect(changed.toString("utf8")).toBe(payload.toString("utf8"));
    fs.writeFileSync(path.join(f.source, "assets", "image.png"), changed);
    expect(await f.project()).toMatchObject({ projected: ["payload"], failed: [] });
    expect(fs.readFileSync(path.join(f.target, "assets", "image.png"))).toEqual(changed);
  });

  it("skips byte-identical copies while repairing the executable mode", async () => {
    const f = fixture(runtime);
    await f.project();
    f.copied.length = 0;
    const helper = path.join(f.target, "helper.sh");
    fs.chmodSync(helper, 0o600);
    expect(await f.project()).toMatchObject({ projected: ["payload"], failed: [] });
    expect(f.copied).toEqual([]);
    expect(fs.readFileSync(path.join(f.target, "assets", "image.png"))).toEqual(payload);
    if (process.platform !== "win32") expect(fs.statSync(helper).mode & 0o777).toBe(0o755);
  });

  it.each(["missing-reader", "copy-fails"] as const)("reports %s without claiming a projected or owned image", async mode => {
    const f = fixture(runtime, mode);
    const result = await f.project();
    expect(result.projected).toEqual([]);
    expect(result.failed).toMatchObject([{ effectiveId: "payload", error: expect.stringContaining(
      mode === "missing-reader" ? "byte-preserving" : "fixture copy refused") }]);
    const image = path.join(f.target, "assets", "image.png");
    expect(fs.existsSync(image)).toBe(false);
    const manifest = path.join(f.root, "seat", "skill-projections.json");
    const record: unknown = fs.existsSync(manifest) ? JSON.parse(fs.readFileSync(manifest, "utf8")) : {};
    expect(record).not.toMatchObject({ files: { [image]: expect.anything() } });
  });

  it.each(["file", "directory"] as const)("leaves repository metadata out when .git is a %s", async metadata => {
    const f = fixture(runtime);
    const marker = path.join(f.source, ".git");
    if (metadata === "file") fs.writeFileSync(marker, "gitdir: ../fixture-only\n");
    else {
      fs.mkdirSync(marker);
      fs.writeFileSync(path.join(marker, "config"), "[core]\nrepositoryformatversion = 0\n");
    }
    fs.mkdirSync(path.join(f.source, "assets", "nested", ".git"), { recursive: true });
    fs.writeFileSync(path.join(f.source, "assets", "nested", ".git", "HEAD"), "ref: refs/heads/fixture\n");
    fs.mkdirSync(path.join(f.source, ".github"));
    fs.writeFileSync(path.join(f.source, ".github", "guide.md"), "A tracked skill helper\n");
    fs.writeFileSync(path.join(f.source, ".gitignore"), "generated/\n");
    expect(await f.project()).toMatchObject({ projected: ["payload"], failed: [] });
    expect(fs.existsSync(path.join(f.target, ".git"))).toBe(false);
    expect(fs.existsSync(path.join(f.target, "assets", "nested", ".git"))).toBe(false);
    expect(fs.readFileSync(path.join(f.target, ".github", "guide.md"), "utf8")).toBe("A tracked skill helper\n");
    expect(fs.readFileSync(path.join(f.target, ".gitignore"), "utf8")).toBe("generated/\n");
  });
});
