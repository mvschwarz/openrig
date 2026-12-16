import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { chmodSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { Command } from "commander";
import { Hono } from "hono";
import { contextCommand } from "../../cli/src/commands/context.js";
import { STATE_FILE, type LifecycleDeps } from "../../cli/src/daemon-lifecycle.js";
import type { DaemonClient } from "../../cli/src/client.js";
import { ContextPackLibraryService } from "../src/domain/context-packs/context-pack-library-service.js";
import { contextPacksRoutes } from "../src/routes/context-packs.js";
const hook = resolve(import.meta.dirname, "../assets/plugins/openrig-core/hooks/scripts/refocus.cjs");
let root: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "role-refocus-"));
  mkdirSync(join(root, "bin"));
  const rig = join(root, "bin/rig");
  writeFileSync(rig, `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
if [ "$1 $2" = "queue whoami" ]; then printf '%s' "$ANSWER"; exit "\${ROLE_STATUS:-0}"; fi
if [ "$1 $2" = "context get" ]; then printf 'CUSTOM REF CONTENT'; exit "\${CONTEXT_STATUS:-0}"; fi
exit 1
`);
  chmodSync(rig, 0o755);
  const python = join(root, "bin/python");
  writeFileSync(python, '#!/bin/sh\nprintf "TRACE OK"\nexit "${PYTHON_STATUS:-0}"\n'); chmodSync(python, 0o755);
  const role = { state: "present", recordedAt: "2026-01-01", note: "Binding record write, not verified startup or current bytes.", files: [
    { state: "present", path: "role.md", ownerRoot: "/seat/a", absolutePath: "/seat/a/role.md", resolvedPath: "/seat/a/role.md", resolvedOwnerRoot: "/seat/a" },
  ] };
  env = { PATH: join(root, "bin") + ":" + process.env.PATH, HOME: root, OPENRIG_HOME: join(root, "rig"), CODEX_HOME: join(root, "codex"),
    CLAUDE_CONFIG_DIR: join(root, "claude"), TMPDIR: root, OPENRIG_SESSION_NAME: "a@test", OPENRIG_REFOCUS_TREES: "both",
    OPENRIG_TOPOLOGY_ROOT: root, OPENRIG_WORKSPACE_ROOT: root, PYTHON: python, CALLS: join(root, "calls"),
    ANSWER: JSON.stringify({ currentWork: { workNodePath: "/work/a" }, role }) };
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); rmSync(root, { recursive: true, force: true }); });
function run(runtime: string, event: string, overrides: NodeJS.ProcessEnv = {}, preload?: string) {
  return spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), hook, "--runtime", runtime], {
    input: JSON.stringify({ hook_event_name: event, session_id: "test-occupant" }), env: { ...env, ...overrides }, encoding: "utf8", timeout: 5000,
  });
}
const context = (r: ReturnType<typeof run>) => { expect(r.status, r.stderr || String(r.error)).toBe(0); return JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string; };
const calls = () => existsSync(env.CALLS!) ? readFileSync(env.CALLS!, "utf8").trim().split("\n") : [];
const refocusStatePath = () => join(env.OPENRIG_HOME!, "refocus", `${env.OPENRIG_SESSION_NAME}__test-occupant.json`);

it.each([6_000, 12_000, 28_000])("Codex refocus output budgets %i standing-content bytes and records any omitted tail", (bytes) => {
  const content = join(root, "standing.md");
  writeFileSync(content, `STANDING START\n${"🙂".repeat(bytes / 4)}\nSTANDING END`);
  run("codex", "PostCompact");
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }));
  const manifest = JSON.parse(readFileSync(resolve(hook, "../../codex.json"), "utf8"));
  const handler = manifest.hooks.UserPromptSubmit.flatMap((group: any) => group.hooks)
    .find((entry: any) => entry.command.includes("refocus.cjs"));
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2_500 * 4);
  expect(handler.additionalContextLimit).toBeUndefined();
  const state = JSON.parse(readFileSync(refocusStatePath(), "utf8"));
  expect(state.firedAt).toEqual(expect.any(String));
  expect(state.contextOutput.outputBytes).toBe(Buffer.byteLength(text));
  if (bytes === 6_000) {
    expect(text).toContain("STANDING END");
    expect(state.contextOutput).toMatchObject({ status: "full", omittedBytes: 0 });
  } else {
    expect(text).toContain("REFOCUS SHORTENED");
    expect(text).not.toContain("STANDING END");
    expect(text).not.toContain("\uFFFD");
    expect(state.contextOutput.status).toBe("shortened");
    const full = readFileSync(state.contextOutput.fullPath, "utf8");
    expect(full).toContain("STANDING END");
    expect(state.contextOutput.originalBytes).toBe(Buffer.byteLength(full));
    expect(state.contextOutput.omittedBytes).toBe(Buffer.byteLength(full) - state.contextOutput.prefixBytes);
    expect(text.startsWith(Buffer.from(full).subarray(0, state.contextOutput.prefixBytes).toString("utf8"))).toBe(true);
    writeFileSync(content, `NEXT STANDING CONTENT\n${"x".repeat(25_000)}`);
    context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content, OPENRIG_REFOCUS_NOW: "1" }));
    const next = JSON.parse(readFileSync(refocusStatePath(), "utf8"));
    expect(next.contextOutput.fullPath).not.toBe(state.contextOutput.fullPath);
    expect(readFileSync(state.contextOutput.fullPath, "utf8")).toBe(full);
  }
  expect(run("codex", "UserPromptSubmit").stdout).toBe("");
});

it.each([3_000, 12_000])("Claude refocus output stays under the 10,000-character hook limit with %i standing-content bytes", (bytes) => {
  const content = join(root, "standing.md");
  // Unicode, quotes and control characters that JSON escapes, with numbered lines so a lost tail is visible.
  const lines = Array.from({ length: bytes / 100 }, (_, i) => `${String(i).padStart(4, "0")} 🙂 "quoted" \\ tab\t ${"é".repeat(36)}`);
  writeFileSync(content, `STANDING START\n${lines.join("\n")}\nSTANDING END`);
  run("claude", "PostCompact");
  const r = run("claude", "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content });
  const text = context(r);
  expect(text.length).toBeLessThan(10_000);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(9_000);
  expect(r.stdout.length).toBeLessThan(10_000 + 2_000);
  const state = JSON.parse(readFileSync(refocusStatePath(), "utf8"));
  expect(state.firedAt).toEqual(expect.any(String));
  expect(state.contextOutput).toMatchObject({ limitBytes: 9_000, outputBytes: Buffer.byteLength(text) });
  if (bytes === 3_000) {
    expect(text).toContain("STANDING END");
    expect(state.contextOutput).toMatchObject({ status: "full", omittedBytes: 0 });
  } else {
    expect(text.startsWith("[REFOCUS SHORTENED:")).toBe(true);
    expect(text).not.toContain("STANDING END");
    expect(text).not.toContain("�");
    const full = readFileSync(state.contextOutput.fullPath, "utf8");
    expect(text).toContain(`Full text saved to: ${state.contextOutput.fullPath}`);
    expect(full).toContain("STANDING END");
    expect(full).toContain(`${String(lines.length - 1).padStart(4, "0")} 🙂`);
    expect(state.contextOutput).toMatchObject({ status: "shortened", originalBytes: Buffer.byteLength(full) });
    expect(state.contextOutput.omittedBytes).toBe(Buffer.byteLength(full) - state.contextOutput.prefixBytes);
    expect(text.endsWith(Buffer.from(full).subarray(0, state.contextOutput.prefixBytes).toString("utf8"))).toBe(true);
  }
  // Delivered once per compaction.
  expect(run("claude", "UserPromptSubmit").stdout).toBe("");
});

it("Codex refocus output still fires and records shortening when the full-text file cannot be saved", () => {
  const content = join(root, "standing.md");
  writeFileSync(content, "x".repeat(25_000));
  run("codex", "PostCompact");
  const stateFile = refocusStatePath();
  const preload = join(root, "fail-context-save.cjs");
  writeFileSync(preload, `const fs = require("node:fs"), write = fs.writeFileSync;
fs.writeFileSync = (file, ...args) => {
  if (String(file).endsWith(".context.txt")) throw new Error("fixture context save refused");
  return write(file, ...args);
};`);
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_CONTENT_FILE: content }, preload));
  expect(text).toContain("REFOCUS SHORTENED");
  expect(text).toContain("Full text could not be saved");
  const state = JSON.parse(readFileSync(stateFile, "utf8"));
  expect(state.firedAt).toEqual(expect.any(String));
  expect(state.contextOutput).toMatchObject({ status: "shortened", fullPath: null });
  expect(state.contextOutput.omittedBytes).toBeGreaterThan(0);
});
const WORLD_POINTER = "POST-COMPACTION CONTEXT: re-enter your declared operating context";
const count = (text: string, part: string) => text.split(part).length - 1;
it.each([
  ["the default content", {}],
  ["a custom content ref", { OPENRIG_REFOCUS_CONTENT_REF: "custom/ref" }],
  ["a failed content ref", { OPENRIG_REFOCUS_CONTENT_REF: "custom/ref", CONTEXT_STATUS: "1" }],
  ["shortened output", { OPENRIG_REFOCUS_CONTENT_FILE: "LONG" }],
])("Codex post-compaction refocus points once at the declared world profiles with %s", (_label, overrides: NodeJS.ProcessEnv) => {
  if (overrides.OPENRIG_REFOCUS_CONTENT_FILE) {
    overrides = { OPENRIG_REFOCUS_CONTENT_FILE: join(root, "standing.md") };
    writeFileSync(overrides.OPENRIG_REFOCUS_CONTENT_FILE!, "x".repeat(25_000));
  }
  run("codex", "PostCompact");
  const text = context(run("codex", "UserPromptSubmit", overrides));
  expect(count(text, WORLD_POINTER)).toBe(1);
  expect(text).toContain("`rig context work-install`");
  expect(text).toContain("--situation post-compaction --runtime codex");
  if (overrides.CONTEXT_STATUS) expect(text).toContain("REFOCUS CONTENT REF FAILED");
  if (overrides.OPENRIG_REFOCUS_CONTENT_FILE) expect(text).toContain("REFOCUS SHORTENED");
  // The pointer adds no lookup of its own.
  expect(calls().filter(x => x.startsWith("context ") && x !== "context get custom/ref")).toEqual([]);
});
it("Codex keeps the pointer on a post-compaction retry without a new compaction obligation", () => {
  run("codex", "PostCompact");
  const revision = JSON.parse(readFileSync(refocusStatePath(), "utf8")).pendingRevision;
  expect(revision).toEqual(expect.any(String));
  expect(count(context(run("codex", "UserPromptSubmit", { PYTHON_STATUS: "1" })), WORLD_POINTER)).toBe(1);
  const failed = JSON.parse(readFileSync(refocusStatePath(), "utf8"));
  expect(failed).toMatchObject({ pendingOn: "PostCompact", pendingRevision: revision });
  expect(failed.pendingFailure).toContain("trace gap");
  const retry = context(run("codex", "UserPromptSubmit"));
  expect(retry).toContain("retrying the post-compaction refocus");
  expect(count(retry, WORLD_POINTER)).toBe(1);
  const state = JSON.parse(readFileSync(refocusStatePath(), "utf8"));
  expect(state.pendingOn).toBeUndefined();
  expect(state.pendingRevision).toBeUndefined();
  expect(run("codex", "UserPromptSubmit").stdout).toBe("");
});
it.each([
  ["Codex on-demand refocus", "codex", false],
  ["Claude post-compaction refocus", "claude", true],
])("%s carries no world pointer", (_label, runtime, compact) => {
  if (compact) run(runtime, "PostCompact");
  const text = context(run(runtime, "UserPromptSubmit", compact ? {} : { OPENRIG_REFOCUS_NOW: "1" }));
  expect(text).not.toContain(WORLD_POINTER);
});
// Retrieval already exists; this joins it to the pointer. Not a native compaction, and not an agent following it.
it("Codex post-compaction pointer leads through work-install to the project's declared Codex profile", async () => {
  run("codex", "PostCompact");
  const text = context(run("codex", "UserPromptSubmit"));
  expect(count(text, WORLD_POINTER)).toBe(1);
  expect(text).toContain("`rig context work-install`");
  expect(text).toContain("`--profile <name>`");
  const profileArgs = text.match(/`rig context profile <world-ref> ([^`]+)`/)?.[1]?.split(" ") ?? [];
  expect(profileArgs).toEqual(["--situation", "post-compaction", "--runtime", "codex"]);

  // A project declaring one world with a distinct Codex profile; the pack's default and fresh walks carry other bytes.
  const catalog = join(root, "catalog"), project = join(catalog, "alpha"), pack = join(root, "lib", "alpha", "world");
  mkdirSync(project, { recursive: true }); mkdirSync(pack, { recursive: true }); mkdirSync(join(root, "context"));
  writeFileSync(join(catalog, "workspace.yaml"), "schema: openrig.workspace/v0alpha1\nprojects:\n  - id: alpha\n    root: alpha\n");
  writeFileSync(join(project, "SPEC.md"), "# Alpha\n");
  writeFileSync(join(project, "project.yaml"), `schema: openrig.project/v0alpha1
kind: project
id: alpha
install:
  intent: SPEC.md
  worlds:
    - ref: alpha/world
      profiles: { claude: claude-restore, codex: codex-restore }
`);
  const atom = (id: string, situations: string, extra = "") =>
    `  - { id: ${id}, address: ${id}.md, taxonomy: world, situations: [${situations}], purpose: depth, runtime: any, order: 1, priority: core${extra} }\n`;
  writeFileSync(join(pack, "manifest.yaml"), `name: alpha-world
version: "1"
taxonomy: world
files:
${["fresh", "default-restore", "codex-restore", "claude-restore"].map(id => `  - { path: ${id}.md, role: world }\n`).join("")}atoms:
${atom("fresh", "fresh")}${atom("default-restore", "post-compaction")}${atom("codex-restore", "post-compaction", ", profile_only: true")}${atom("claude-restore", "post-compaction", ", profile_only: true")}profiles:
  - { id: codex-restore, situations: [post-compaction], runtimes: [codex], phases: [{ id: restore, atoms: [codex-restore] }] }
  - { id: claude-restore, situations: [post-compaction], runtimes: [claude], phases: [{ id: restore, atoms: [claude-restore] }] }
`);
  for (const id of ["fresh", "default-restore", "codex-restore", "claude-restore"]) {
    writeFileSync(join(pack, `${id}.md`), `## ${id}\n${id.toUpperCase()} SENTINEL\n`);
  }
  vi.stubEnv("OPENRIG_HOME", join(root, "rig")); vi.stubEnv("OPENRIG_WORKSPACE_ROOT", catalog);
  vi.stubEnv("OPENRIG_WORKSPACE_CATALOG_PATH", ""); vi.stubEnv("OPENRIG_CONTEXT_ROOT", join(root, "context"));
  vi.stubEnv("OPENRIG_CONTEXT_SYSTEM_WORLD", "disabled"); vi.stubEnv("OPENRIG_SESSION_NAME", env.OPENRIG_SESSION_NAME!);
  vi.stubEnv("OPENRIG_RUNTIME", "");

  // The CLI talks to the real profile route, served in process instead of by a running daemon.
  const library = new ContextPackLibraryService({ roots: [{ path: join(root, "lib"), sourceType: "user_file" }] });
  library.scan();
  const app = new Hono();
  app.use("*", async (c, next) => { c.set("contextPackLibrary" as never, library); await next(); });
  app.route("/api/context-packs", contextPacksRoutes());
  const lifecycleDeps = {
    spawn: vi.fn(), fetch: vi.fn(async () => ({ ok: true })), kill: vi.fn(() => true),
    readFile: vi.fn((p: string) => p === STATE_FILE ? JSON.stringify({ pid: 123, port: 1, db: "t.sqlite", startedAt: "2026-01-01T00:00:00Z" }) : null),
    writeFile: vi.fn(), removeFile: vi.fn(), exists: vi.fn((p: string) => p === STATE_FILE),
    mkdirp: vi.fn(), openForAppend: vi.fn(() => 3), isProcessAlive: vi.fn(() => true),
  } as unknown as LifecycleDeps;
  const client = { get: async (path: string) => { const r = await app.request(path); return { status: r.status, data: await r.json() }; } };
  const rigContext = async (...args: string[]) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const saved = process.exitCode; process.exitCode = undefined;
    try {
      const command = new Command().exitOverride();
      command.addCommand(contextCommand({ lifecycleDeps, clientFactory: () => client as unknown as DaemonClient }));
      await command.parseAsync(["node", "rig", "context", ...args]);
      return { output: log.mock.calls.map(call => call.join(" ")).join("\n"), errors: error.mock.calls.join("\n"), exitCode: process.exitCode };
    } finally { process.exitCode = saved; log.mockRestore(); error.mockRestore(); }
  };

  // 1. The selected System World and the project's ordered worlds.
  const install = await rigContext("work-install", "--json");
  expect(install.exitCode, install.errors).toBeUndefined();
  const plan = JSON.parse(install.output) as { systemWorld: { state: string; context: unknown[] }; worlds: Array<{ ref: string; profiles?: { codex?: string } }> };
  expect(plan.systemWorld).toMatchObject({ state: "disabled", context: [] });
  expect(plan.worlds).toEqual([{ ref: "alpha/world", profiles: { claude: "claude-restore", codex: "codex-restore" } }]);
  const [world] = plan.worlds;

  // 2. Follow the pointer with the world's declared Codex profile.
  const profile = await rigContext("profile", world!.ref, ...profileArgs, "--profile", world!.profiles!.codex!, "--json");
  expect(profile.exitCode, profile.errors).toBeUndefined();
  const composed = JSON.parse(profile.output) as { profileId: string; situation: string; runtime: string; pieces: Array<{ atomId: string; text: string }> };

  // 3. The selected profile's own content comes back, not the default, fresh or other runtime's walk.
  expect(composed).toMatchObject({ profileId: "codex-restore", situation: "post-compaction", runtime: "codex" });
  expect(composed.pieces.map(piece => piece.atomId)).toEqual(["codex-restore"]);
  const served = composed.pieces.map(piece => piece.text).join("\n");
  expect(served).toContain("CODEX-RESTORE SENTINEL");
  for (const other of ["DEFAULT-RESTORE", "FRESH", "CLAUDE-RESTORE"]) expect(served).not.toContain(`${other} SENTINEL`);
  // Control: without --profile the same command serves the pack's default post-compaction walk.
  const fallback = JSON.parse((await rigContext("profile", world!.ref, ...profileArgs, "--json")).output) as { pieces: Array<{ atomId: string }> };
  expect(fallback.pieces.map(piece => piece.atomId)).toEqual(["default-restore"]);
});
it.each(["claude", "codex"])("%s carries only A's role after PostCompact and reuses the work response", (runtime) => {
  expect(run(runtime, "PostCompact").stdout).toBe("");
  const text = context(run(runtime, "UserPromptSubmit"));
  expect(text).toContain("Your seat's role file:"); expect(text).toContain("/seat/a/role.md");
  expect(text).toContain("Re-read it if your role is unclear"); expect(text).not.toContain("/seat/b");
  // One lookup serves role and work; with the packet off it also asks for held and pending work.
  expect(calls().filter(x => x === "queue whoami --json --held-work")).toHaveLength(1);
  expect(run(runtime, "UserPromptSubmit").stdout).toBe("");
});
it.each(["claude", "codex"])("%s obtains role once with explicit work override even when Python fails", (runtime) => {
  const text = context(run(runtime, "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_WORK_NODE: "/explicit", PYTHON_STATUS: "1" }));
  expect(text).toContain("TRACE GAP"); expect(text).toContain("/seat/a/role.md");
  expect(calls()).toEqual(["queue whoami --json"]);
});
it("keeps role independent of configured content, including context refs", () => {
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_CONTENT_REF: "custom/ref" }));
  expect(text).toContain("CUSTOM REF CONTENT"); expect(text).toContain("/seat/a/role.md");
  expect(calls()).toEqual(["queue whoami --json --held-work", "context get custom/ref"]);
});
it.each([{ ROLE_STATUS: "1" }, { ANSWER: "broken" }, { ANSWER: "{}" }])("reports failed/unavailable role lookup honestly %j", (overrides) => {
  const text = context(run("codex", "UserPromptSubmit", { ...overrides, OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_WORK_NODE: "/explicit" }));
  expect(text).toContain("Role file: unknown"); expect(text).not.toContain("Role file: missing");
  expect(calls()).toEqual(["queue whoami --json"]);
});
it("skips role lookup when no bounded time remains and still emits an unknown", () => {
  const preload = join(root, "clock.cjs"); writeFileSync(preload, "process.uptime = () => 2.4;");
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_WORK_NODE: "/explicit" }, preload));
  expect(text).toContain("Role file: unknown (no budget left)");
  expect(calls()).toEqual([]);
});
it("honors work-only and disabled hooks without extra role lookups", () => {
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_WORK_NODE: "/explicit", OPENRIG_REFOCUS_TREES: "work" }));
  expect(text).not.toContain("Role file:"); expect(text).not.toContain("Your seat's role file:");
  expect(calls()).toEqual([]);
  expect(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_ENABLED: "false" }).stdout).toBe("");
  expect(calls()).toEqual([]);
});
it("shows multiple marked entries and distinguishes absence from malformed answers", () => {
  const answer = JSON.parse(env.ANSWER!);
  answer.role.files.push({ ...answer.role.files[0], state: "missing", resolvedPath: "/seat/a/second.md" }); answer.role.state = "missing";
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", ANSWER: JSON.stringify(answer) }));
  expect(text).toContain("/seat/a/role.md"); expect(text).toContain("/seat/a/second.md"); expect(text).toContain("missing");
});


it("includes role in topology-only mode without inventing a current work node", () => {
  const answer = JSON.parse(env.ANSWER!); answer.currentWork = null; answer.currentWorkBasis = "no typed work";
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", OPENRIG_REFOCUS_TREES: "topology", ANSWER: JSON.stringify(answer) }));
  expect(text).toContain("/seat/a/role.md"); expect(calls()).toEqual(["queue whoami --json"]);
});
it.each(["no-record", "not-declared"])("renders an explicit %s without guessing a filename", state => {
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", ANSWER: JSON.stringify({ role: { state, files: [] } }) }));
  expect(text).toContain(`Role file: ${state}`); expect(text).not.toContain("Re-read it");
});
it("keeps malformed role information unknown, rather than missing", () => {
  const text = context(run("codex", "UserPromptSubmit", { OPENRIG_REFOCUS_NOW: "1", ANSWER: JSON.stringify({ role: { state: "present", files: [null] } }) }));
  expect(text).toContain("Role file: unknown (malformed role information)");
});
