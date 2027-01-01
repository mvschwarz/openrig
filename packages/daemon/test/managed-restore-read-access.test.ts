import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { shellQuote } from "../src/adapters/shell-quote.js";
import type { ClaudeManagedLaunch } from "../src/domain/claude-managed-launch.js";
import { ClaudeResumeAdapter } from "../src/adapters/claude-resume.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

const CHILD = "11111111-1111-4111-8111-111111111111";
const PARENT = "22222222-2222-4222-8222-222222222222";
// The seat whose hooks save a long context's complete text beside its own restore marker and refocus state.
const SAVED = "owner@rig";
const roots: string[] = [];
afterEach(() => { vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(managed = false) {
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", "/tmp/claude-compaction-restore");
  const root = mkdtempSync(path.join(tmpdir(), "restore-read-")); roots.push(root);
  const cwd = path.join(root, "project"), home = path.join(root, "instance");
  mkdirSync(cwd); mkdirSync(path.join(home, "compaction", "restore-pending"), { recursive: true });
  const marker = path.join(home, "compaction", "restore-pending", "owner@rig.json");
  writeFileSync(marker, JSON.stringify({ sessionName: "owner@rig", sessionId: CHILD }));
  const commands: string[] = [];
  const send = vi.fn(async (_seat: string, cmd: string) => { commands.push(cmd); return { ok: true }; });
  const tmux = { sendText: send, sendShellCommand: send,
    sendKeys: vi.fn(async () => ({ ok: true })) } as unknown as TmuxAdapter;
  const claudeManagedLaunch = { prepare: vi.fn(async () => ({
    command: (args: string[], env: Record<string, string> = {}) =>
      `${Object.entries(env).map(([key, value]) => `${key}=${shellQuote(value)} `).join("")}claude ${args.map(shellQuote).join(" ")}`,
    assertCurrent: () => {},
    warnings: [],
  })) } as unknown as ClaudeManagedLaunch;
  const adapter = new ClaudeCodeAdapter({ tmux, stateDir: home, sessionIdFactory: () => CHILD,
    ...(managed ? { claudeManagedLaunch } : {}),
    fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {} } });
  // Only native readiness is replaced: these tests exercise the real command builders and shell argv.
  vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  const binding = { nodeId: "node", cwd, tmuxSession: "owner@rig", launchPosture: "floor", teamPermissionDefault: true, ...(managed ? { permissionMode: "acceptEdits" } : {}) } as NodeBinding;
  return { root, cwd, home, marker, commands, tmux, adapter, binding, claudeManagedLaunch };
}
/** A directory's two spellings, as Claude Code checks a read through a symlink: as given, and where it resolves (macOS's
 *  /tmp is /private/tmp). The same when nothing on the way is a link. */
function spellings(dir: string): string[] {
  let real = dir; const rest: string[] = [];
  for (;;) {
    try { real = path.join(realpathSync.native(real), ...rest); break; }
    catch { rest.unshift(path.basename(real)); real = path.dirname(real); }
  }
  return [...new Set([path.resolve(dir), real])];
}
const shippedPacks = path.resolve(fileURLToPath(new URL("../context-packs/", import.meta.url)));
// The running install's own Markdown: its specs, then its context packs.
const bundledSpecReads = [path.resolve(fileURLToPath(new URL("../specs/", import.meta.url))), shippedPacks]
  .flatMap(root => spellings(root).map(dir => `Read(/${dir}/**/*.md)`));

it("anchors a configured relative extra read to the launch project", async () => {
  const { managedRestoreReadRules } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  const extra = path.join(f.cwd, "docs", "extra.md"); mkdirSync(path.dirname(extra)); writeFileSync(extra, "owned extra\n");
  const allow = managedRestoreReadRules({ openrigHome: f.home, session: SAVED, cwd: f.cwd,
    nativeSessionId: CHILD, extraInstructionFile: "docs/extra.md" });
  expect(allow).toContain(`Read(/${extra})`);
  expect(allow).not.toContain(`Read(/${path.resolve("docs/extra.md")})`);
});

function settings(command: string) {
  // No provider executable: a private shell function records its arguments with NUL separators.
  const args = execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\0' "$@"; }; ${command}`], { encoding: "utf8" }).split("\0");
  expect(args.filter(x => x === "--settings")).toHaveLength(1);
  return JSON.parse(args[args.indexOf("--settings") + 1]!);
}

it.each(
  ["fresh", "fork", "resume", "continuation", "restart", "legacy", "legacy-continuation"].flatMap(kind =>
    [false, true].flatMap(managed => ["unset", "absolute", "relative", "both"].map(selection => ({ kind, managed, selection })))),
)("$kind managed=$managed forwards only the daemon's explicit packet root ($selection)", async ({ kind, managed, selection }) => {
  const f = fixture(managed);
  const selected = selection === "unset" ? undefined : selection === "relative" ? "relative packet root" : path.join(f.root, "selected packets");
  const seatRoot = selection === "both" ? path.join(f.cwd, "seat packets") : undefined;
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", selected);
  const executable = path.join(f.root, "claude-env-fixture");
  writeFileSync(executable, `#!${process.execPath}\nprocess.stdout.write(JSON.stringify({ root: process.env.OPENRIG_COMPACTION_OUT_ROOT ?? null, legacy: process.env.OPENRIG_COMPACTION_PACKET_ROOT ?? null }));\n`, { mode: 0o700 });
  f.binding.claudeExecutable = executable;
  const captured = { args: ["--permission-mode", "acceptEdits"], warnings: [] };
  let command: string;
  if (kind === "restart") {
    const built = await f.adapter.buildRestartCommand(f.binding, { resumeToken: CHILD, executable, args: captured.args, configDir: null });
    expect(built.ok).toBe(true); if (!built.ok) return;
    command = built.command;
  } else if (kind.startsWith("legacy")) {
    const resume = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, ...(managed ? { claudeManagedLaunch: f.claudeManagedLaunch } : {}) });
    vi.spyOn(resume as any, "verifyResume").mockResolvedValue({ ok: true });
    await resume.resume(SAVED, "claude_id", CHILD, f.cwd, "floor", undefined, managed ? "acceptEdits" : undefined, "node", undefined, undefined, false, true,
      undefined, undefined, undefined, undefined, executable, undefined, undefined, kind === "legacy-continuation" ? captured : undefined);
    command = f.commands.at(-1)!;
  } else {
    if (kind === "continuation") f.binding.claudeLaunch = captured;
    expect((await f.adapter.launchHarness(f.binding, { name: SAVED,
      ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: PARENT } } : {}),
      ...(kind === "resume" || kind === "continuation" ? { resumeToken: CHILD } : {}) })).ok).toBe(true);
    command = f.commands.at(-1)!;
  }
  // The child runs elsewhere with its own optional root: daemon transfer must not overwrite that seat setting.
  const output = execFileSync("/bin/sh", ["-c", `claude() { ${shellQuote(executable)} "$@"; }; ${command}`], {
    encoding: "utf8", cwd: f.cwd, env: { PATH: process.env.PATH, HOME: f.root, OPENRIG_COMPACTION_OUT_ROOT: seatRoot },
  });
  expect(JSON.parse(output)).toEqual({ root: seatRoot ?? null, legacy: selected ? path.resolve(selected) : null });
});

it.each([
  { kind: "fresh", managed: false }, { kind: "fork", managed: false }, { kind: "resume", managed: false },
  { kind: "fresh", managed: true }, { kind: "fork", managed: true }, { kind: "resume", managed: true },
])("$kind, explicit mode=$managed: command grants packaged specs, canonical seat files and launched conversation packet", async ({ kind, managed }) => {
  const f = fixture(managed);
  expect((await f.adapter.launchHarness(f.binding, { name: "owner@rig",
    ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: PARENT } } : {}),
    ...(kind === "resume" ? { resumeToken: CHILD } : {}) })).ok).toBe(true);
  const allow = settings(f.commands[0]!).permissions.allow as string[];
  expect(allow.filter(rule => rule.startsWith("Read(") && rule !== "Read(./**)")).toEqual([
    ...bundledSpecReads,
    ...spellings(f.home).flatMap(home => [
      `Read(/${home}/compaction/restore-pending/owner@rig.json)`,
      `Read(/${home}/compaction/restore-pending/${SAVED}.json.*.context.txt)`,
      `Read(/${home}/refocus/${SAVED}__*.context.txt)`,
      `Read(/${home}/plugins/openrig-core/skills/refocusing/SKILL.md)`,
      `Read(/${home}/plugins/openrig-core/skills/claude-compaction-restore/SKILL.md)`,
      `Read(/${home}/compaction/post-compact-extra/owner@rig.md)`,
      `Read(/${home}/compaction/post-compact-extra.md)`,
      `Read(/${home}/compaction/preparation/owner@rig/*/RESTORE-MAP.md)`,
      `Read(/${home}/compaction/preparation/owner@rig/*/RESTORED-*.md)`,
    ]),
    ...spellings(f.cwd).flatMap(cwd => [`Read(/${cwd}/.openrig/compaction/preparation/owner@rig/*/RESTORE-MAP.md)`,
      `Read(/${cwd}/.openrig/compaction/preparation/owner@rig/*/RESTORED-*.md)`]),
    ...spellings("/tmp/claude-compaction-restore").flatMap(packets =>
      ["restore-instructions.md", "restore-summary.json", "transcript.txt", "transcript-narrative.txt", "touched-files.md"]
        .map(file => `Read(/${packets}/${CHILD}-*/${file})`)),
  ]);
});

it("runtime-switch command keys restore files to the canonical seat, not its staging session", async () => {
  const f = fixture(true);
  f.binding.tmuxSession = "openrig-switch-x";
  expect((await f.adapter.launchHarness(f.binding, { name: "owner@rig" })).ok).toBe(true);
  const allow = settings(f.commands[0]!).permissions.allow as string[];
  expect(allow).toContain(`Read(/${f.marker})`);
  expect(allow.some(rule => rule.includes("openrig-switch-x"))).toBe(false);
});

it.each([false, true])("legacy resume, explicit mode=%s: command keeps the exact marker allowance, launched conversation packet and permission mode", async managed => {
  const f = fixture(managed);
  const adapter = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, ...(managed ? { claudeManagedLaunch: f.claudeManagedLaunch } : {}) });
  vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
  await adapter.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, managed ? "acceptEdits" : undefined, "node", undefined, undefined, false, true);
  const allow = settings(f.commands[0]!).permissions.allow as string[];
  expect(allow).toContain(`Read(/${f.marker})`);
  expect(allow).toContain(`Read(//tmp/claude-compaction-restore/${CHILD}-*/restore-instructions.md)`);
  expect(f.commands[0]).toMatch(/--permission-mode'? '?acceptEdits/);
});

it("keeps native deny/ask and hook settings while adding only this seat's restore reads", async () => {
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  const original = { permissions: { allow: ["Read(./**)"], deny: [`Read(/${f.marker})`], ask: ["Read(//tmp/**)"] }, hooks: { PreToolUse: [] }, idleCompaction: false };
  const args = ["--settings", JSON.stringify(original)];
  const context = { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD };
  const once = withManagedRestoreReads(args, context);
  const merged = JSON.parse(once[1]!);
  expect(merged.permissions.deny).toEqual(original.permissions.deny);
  expect(merged.permissions.ask).toEqual(original.permissions.ask);
  expect(merged.hooks).toEqual(original.hooks);
  expect(merged.idleCompaction).toBe(false);
  expect(withManagedRestoreReads(once, context)).toEqual(once);
  const legacy = JSON.parse(withManagedRestoreReads([], { ...context, nativeSessionId: "legacy name" })[1]!);
  expect(legacy.permissions.allow.some((rule: string) => rule.includes("claude-compaction-restore/legacy"))).toBe(false);
});

it("grants each restore file both where it's named and where it resolves, when a directory on the way is a symlink", async () => {
  // Claude Code applies an allow rule to a read through a symlink only when the requested path and the file it resolves to
  // both match, so a Mac seat (whose /tmp is /private/tmp) or a symlinked home or project needs both spellings.
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "restore-link-"))); roots.push(root);
  for (const dir of ["home", "project", "packets"]) mkdirSync(path.join(root, `real-${dir}`));
  for (const dir of ["home", "project", "packets"]) symlinkSync(path.join(root, `real-${dir}`), path.join(root, dir));
  // The packet root may not exist yet at launch: it keeps its name under the nearest real parent.
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", path.join(root, "packets", "not-yet"));
  const allow = JSON.parse(withManagedRestoreReads([], { openrigHome: path.join(root, "home"), session: "owner@rig",
    cwd: path.join(root, "project"), nativeSessionId: CHILD })[1]!).permissions.allow as string[];
  for (const [named, real] of [["home", "real-home"], ["project", "real-project"]] as const) {
    const rule = named === "home" ? "compaction/restore-pending/owner@rig.json" : ".openrig/compaction/preparation/owner@rig/*/RESTORE-MAP.md";
    expect(allow).toContain(`Read(/${root}/${named}/${rule})`);
    expect(allow).toContain(`Read(/${root}/${real}/${rule})`);
  }
  expect(allow).toContain(`Read(/${root}/packets/not-yet/${CHILD}-*/restore-instructions.md)`);
  expect(allow).toContain(`Read(/${root}/real-packets/not-yet/${CHILD}-*/restore-instructions.md)`);
  // Every other grant stays inside the fixture at either spelling.
  expect(allow.every(rule => bundledSpecReads.includes(rule) || rule.startsWith(`Read(/${root}/`))).toBe(true);
});

it("grants the generic post-compact-extra.md and the configured extra file and preparation root the restore reads", async () => {
  // With no per-seat file, the restore request names the global extra (policies.claude_compaction.message_file_path,
  // by default <home>/compaction/post-compact-extra.md), even before it exists; with policies.claude_compaction.preparation_root
  // set, the restore map lives under that root. Reading either must not stop at an approval.
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  const allowOf = (policy: { extraInstructionFile?: string; preparationRoot?: string } = {}) => JSON.parse(withManagedRestoreReads([],
    { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD, ...policy })[1]!).permissions.allow as string[];
  for (const home of spellings(f.home)) expect(allowOf()).toContain(`Read(/${home}/compaction/post-compact-extra.md)`);
  const custom = path.join(f.root, "elsewhere", "team-restore.md");
  const prep = path.join(f.root, "maps");
  const allow = allowOf({ extraInstructionFile: custom, preparationRoot: prep });
  for (const dir of spellings(path.dirname(custom))) expect(allow).toContain(`Read(/${dir}/team-restore.md)`);
  for (const dir of spellings(prep)) expect(allow).toContain(`Read(/${dir}/owner@rig/*/RESTORE-MAP.md)`);
  // Exact files only: nothing else in that directory, and no other seat's maps.
  expect(allow.some(rule => rule.includes("/elsewhere/") && !rule.endsWith("/team-restore.md)"))).toBe(false);
  expect(allow.some(rule => rule.includes("/maps/") && !rule.includes("/maps/owner@rig/"))).toBe(false);
});

// A Read(//abs) rule as a whole-path pattern: `**/` is any depth of folders, `*` is one path segment, `\x` is a literal x.
const ruleRegex = (rule: string) => new RegExp(`^${rule.slice("Read(/".length, -1).replace(/\\(.)|\*\*\/|\*|([.+?^${}()|[\]])/g,
  (m, lit, meta) => lit !== undefined ? lit.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") : meta !== undefined ? `\\${meta}`
    : m === "**/" ? "(?:.*/)?" : "[^/]*")}$`);

// A managed restore stopped at a native Read prompt on files its own guidance led it to. The
// restore skill re-enters the world with `rig context profile … --situation post-compaction` and `rig context get
// onboarding-width`, whose output names pack files (and can be too long to show), and a seat opens the workspace's
// project.yaml to find its project. Seen: the installed CLI's context-packs/world-public/start-here.md, and project.yaml.
it("grants the Markdown of every context-pack root the restore's world profile serves, and the workspace's project declarations, and nothing beside them", async () => {
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  const workspaceRoot = path.join(f.root, "workspace"), contextRoot = path.join(f.root, "context");
  const allow = (JSON.parse(withManagedRestoreReads([], { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD,
    workspaceRoot, contextRoot })[1]!).permissions.allow as string[]).filter(rule => rule.startsWith("Read(/"));
  const granted = (file: string) => spellings(path.dirname(file)).every(dir => allow.some(rule => ruleRegex(rule).test(`${dir}/${path.basename(file)}`)));
  for (const file of [
    path.join(shippedPacks, "world-public", "start-here.md"),
    path.join(shippedPacks, "onboarding-width", "public-what-you-can-do.md"),
    path.join(contextRoot, "world", "install", "04-ontology.md"),
    path.join(contextRoot, "system", "help", "help.md"),
    path.join(workspaceRoot, ".openrig", "context-packs", "team-world", "start.md"),
    path.join(workspaceRoot, "project.yaml"),
    path.join(workspaceRoot, "projects", "book", "project.yaml"),
  ]) expect(granted(file), file).toBe(true);
  // A read outside what the guidance names keeps its normal permission check.
  for (const file of [
    path.join(shippedPacks, "world-public", "verify-world.sh"),
    path.join(contextRoot, "world", "install", "manifest.yaml"),
    path.join(workspaceRoot, "notes.md"),
    path.join(workspaceRoot, ".openrig", "settings.md"),
    path.join(workspaceRoot, "missions", "release-1", "project.yaml"),
    path.join(workspaceRoot, "projects", "book", "draft.md"),
    path.join(f.root, "elsewhere", "start-here.md"),
  ]) expect(granted(file), file).toBe(false);
  // No context or workspace setting: only the running install's own packs.
  const bare = JSON.parse(withManagedRestoreReads([], { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD })[1]!)
    .permissions.allow as string[];
  expect(bare.filter(rule => rule.endsWith("/**/*.md)"))).toEqual(bundledSpecReads);
});

// The chain files the restore's own reading list names are read with no prompt too: the work chain's SPEC, NOTES and
// PROGRESS, and the topology chain's LEARNED, plus this seat's recap, maps and RESTORED notes. A managed restore
// stopped at the home's workspace/SPEC.md once role.md was granted. Only those names, in those places, and only this
// seat's topology folder.
it("grants the work and topology chain files a managed restore reads, and nothing beside them", async () => {
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  const workspaceRoot = path.join(f.home, "workspace"), topologyRoot = path.join(f.home, "topology");
  const allow = (JSON.parse(withManagedRestoreReads([], { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD,
    workspaceRoot, topologyRoot })[1]!).permissions.allow as string[]).filter(rule => rule.startsWith("Read(/"));
  const granted = (file: string) => spellings(path.dirname(file)).every(dir => allow.some(rule => ruleRegex(rule).test(`${dir}/${path.basename(file)}`)));
  const seatFolder = path.join(topologyRoot, "rigs", "rig", "seats", "owner");
  for (const file of [
    ...["SPEC.md", "NOTES.md", "PROGRESS.md"].flatMap(name => [path.join(workspaceRoot, name),
      path.join(workspaceRoot, "missions", "release-1", name), path.join(workspaceRoot, "missions", "release-1", "slices", "01-a", name)]),
    path.join(topologyRoot, "LEARNED.md"), path.join(topologyRoot, "rigs", "rig", "LEARNED.md"),
    ...["LEARNED.md", "RECAP.md", "RESTORE-MAP-20261128-1200.md", "RESTORED-20261128-1210.md"].map(name => path.join(seatFolder, name)),
    path.join(f.home, "compaction", "preparation", "owner@rig", "a1", "RESTORED-20261128-1210.md"),
  ]) expect(granted(file), file).toBe(true);
  for (const file of [
    path.join(workspaceRoot, "missions", "release-1", "evidence.md"), path.join(workspaceRoot, "secrets.md"),
    path.join(topologyRoot, "rigs", "rig", "seats", "other", "LEARNED.md"), path.join(topologyRoot, "rigs", "other", "LEARNED.md"),
    path.join(seatFolder, "notes.md"),
  ]) expect(granted(file), file).toBe(false);
});

it.each([
  { name: "default settings" },
  { name: "a configured extra file and preparation root", configured: true },
  { name: "a configured extra file that is a symlink to a file elsewhere", configured: true, link: true },
  { name: "a configured extra file set with outer whitespace", configured: true, padded: true },
])("$name: every file the restore request names is granted where it's named and where it resolves", async ({ configured, link, padded }) => {
  // Parity with the enforcer's own restore request, so a resolver fallback added without a grant fails here rather than at a
  // native approval. The JSONL fallback is left out: the request names it only when the marker and the map are both missing.
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const { buildPostCompactRestorePrompt } = await import("../src/domain/claude-compaction-enforcer.js");
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", "/tmp/claude-compaction-restore");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "restore-parity-"))); roots.push(root);
  const home = path.join(root, "home"), cwd = path.join(root, "project"), prep = configured ? path.join(root, "maps") : null;
  const extra = configured ? path.join(root, "elsewhere", "team-restore.md") : path.join(home, "compaction", "post-compact-extra.md");
  if (link) {
    mkdirSync(path.join(root, "shared")); writeFileSync(path.join(root, "shared", "context.md"), "");
    mkdirSync(path.dirname(extra)); symlinkSync(path.join(root, "shared", "context.md"), extra);
  }
  const setting = configured ? (padded ? `  ${extra}\n` : extra) : null;
  const map = path.join(prep ?? path.join(home, "compaction", "preparation"), "owner@rig", "att-1", "RESTORE-MAP.md");
  // The request names the setting trimmed.
  const prompt = buildPostCompactRestorePrompt({ sessionName: "owner@rig", openrigHome: home, attemptMapPath: map, sessionId: CHILD,
    postCompactInstructionFilePath: setting ?? extra });
  const named = [...prompt.matchAll(/(\/[^\s;,]+?)(?=[.;,]?(?:\s|$))/g)].map(m => m[1]!).filter(p => p.startsWith(root));
  const allow = (JSON.parse(withManagedRestoreReads([], { openrigHome: home, session: "owner@rig", cwd, nativeSessionId: CHILD,
    extraInstructionFile: setting, preparationRoot: prep })[1]!).permissions.allow as string[]).filter(rule => rule.startsWith("Read(/"));
  expect(named).toContain(extra);
  expect(named.length).toBeGreaterThanOrEqual(4);
  // Claude Code needs both the path read and the file it resolves to.
  expect(named.flatMap(spellings).filter(p => !allow.some(rule => ruleRegex(rule).test(p)))).toEqual([]);
  // Apart from packaged Markdown, exact files only: the link target, not its siblings, plus the packet root.
  expect(allow.filter(rule => rule.startsWith(`Read(/${root}/shared/`))).toEqual(link ? [`Read(/${root}/shared/context.md)`] : []);
  expect(allow.filter(rule => !rule.startsWith(`Read(/${root}/`) && !rule.includes("/claude-compaction-restore/") && !bundledSpecReads.includes(rule))).toEqual([]);
});

it("with no packet root set, the request and the grant name the OpenRig home's runtime folder, and the grant keeps the previous root for this session only", async () => {
  const { compactionPacketRoot, withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const { buildPostCompactRestorePrompt } = await import("../src/domain/claude-compaction-enforcer.js");
  const { deriveCanonicalSessionName } = await import("../src/domain/session-name.js");
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", "");
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "restore-packets-"))); roots.push(root);
  const home = path.join(root, "home"), packets = path.join(home, "run", "compaction-restore");
  const seat = deriveCanonicalSessionName("dev", "owner", "rig");
  expect(compactionPacketRoot(home)).toBe(packets);
  expect(compactionPacketRoot(path.relative(process.cwd(), home))).toBe(packets);
  for (const sessionId of [CHILD, null]) {
    const prompt = buildPostCompactRestorePrompt({ sessionName: seat, openrigHome: home, sessionId });
    expect(prompt).toContain(`inspect the newest matching packet under ${packets}/ for `);
    expect(prompt).not.toContain("/tmp/claude-compaction-restore");
  }
  const allow = JSON.parse(withManagedRestoreReads([], { openrigHome: home, session: seat, cwd: path.join(root, "project"),
    nativeSessionId: CHILD })[1]!).permissions.allow as string[];
  const files = ["restore-instructions.md", "restore-summary.json", "transcript.txt", "transcript-narrative.txt", "touched-files.md"];
  // An upgrade: a marker written before it still names a packet under the previous root, and the seat reads its own.
  const expected = [...spellings(packets), ...spellings("/tmp/claude-compaction-restore")]
    .flatMap(root => files.map(file => `Read(/${root}/${CHILD}-*/${file})`));
  expect(allow.filter(rule => rule.includes(`/${CHILD}-*/`))).toEqual(expected);
  expect(allow.some(rule => rule.includes(PARENT))).toBe(false);
});

it("both Claude launch paths grant the configured extra file and the chain files the restore will name", async () => {
  const f = fixture();
  const custom = path.join(f.root, "elsewhere", "team-restore.md");
  const workspaceRoot = path.join(f.root, "workspace"), topologyRoot = path.join(f.root, "topology"), contextRoot = path.join(f.root, "context");
  const restoreReadPolicy = () => ({ extraInstructionFile: custom, preparationRoot: null, workspaceRoot, topologyRoot, contextRoot });
  // Use real directory links even on Linux, so both launch paths must carry both spellings.
  for (const alias of [workspaceRoot, topologyRoot, contextRoot]) {
    mkdirSync(`${alias}-real`);
    symlinkSync(`${alias}-real`, alias);
    expect(spellings(alias)).toHaveLength(2);
  }
  const expected = [...spellings(path.dirname(custom)).map(dir => `Read(/${dir}/team-restore.md)`),
    ...spellings(workspaceRoot).flatMap(dir => [`Read(/${dir}/SPEC.md)`, `Read(/${dir}/project.yaml)`]),
    ...spellings(topologyRoot).map(dir => `Read(/${dir}/rigs/rig/seats/owner/LEARNED.md)`),
    ...spellings(contextRoot).map(dir => `Read(/${dir}/**/*.md)`)];
  const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, stateDir: f.home, sessionIdFactory: () => CHILD, restoreReadPolicy,
    fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {} } });
  vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  expect((await adapter.launchHarness(f.binding, { name: "owner@rig" })).ok).toBe(true);
  expect(settings(f.commands.at(-1)!).permissions.allow).toEqual(expect.arrayContaining(expected));
  const resume = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, restoreReadPolicy });
  vi.spyOn(resume as any, "verifyResume").mockResolvedValue({ ok: true });
  await resume.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, undefined, "node", undefined, undefined, false, true);
  expect(settings(f.commands.at(-1)!).permissions.allow).toEqual(expect.arrayContaining(expected));
});

it.each([false, true])("legacy resume composes member deny rules with managed restore reads in one settings argument (explicit=%s)", async managed => {
  const f = fixture(managed);
  const adapter = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, ...(managed ? { claudeManagedLaunch: f.claudeManagedLaunch } : {}) });
  vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
  await adapter.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, managed ? "acceptEdits" : undefined,
    "node", undefined, undefined, false, true, undefined, undefined, { allow: ["Read(./work/**)"], deny: ["Read(./private/**)"] });
  const result = settings(f.commands[0]!);
  expect(result.permissions.allow).toEqual(expect.arrayContaining(["Read(./work/**)", `Read(/${f.marker})`]));
  expect(result.permissions.deny).toEqual(["Read(./private/**)"]);
});

// #3245: a seat launched with launch.claude_sideload off reads its skill list and skills by path, so the launch's one
// --settings value allows those reads beside the restore reads, on a fresh launch and a resume. Native deny/ask still win.
it.each(["fresh", "resume"])("%s: adds the sideload-off skill reads the launch is given when its launch.claude_sideload is off, and nothing otherwise", async (kind) => {
  const f = fixture();
  const seatRoot = path.join(f.home, "state", "seats", "rig", "dev.impl", "claude-code");
  const reads = { files: [path.join(seatRoot, "catalog.md")], trees: [path.join(seatRoot, "plugin", "skills"), path.join(f.home, "plugins", "openrig-core", "skills")] };
  const tmux = f.tmux;
  const launch = async (sideloadOffReads: ((nodeId: string) => { files: string[]; trees: string[] }) | undefined, claudeSideload: boolean) => {
    f.commands.length = 0;
    if (kind === "resume") {
      const adapter = new ClaudeResumeAdapter(tmux, { openrigHome: f.home, ...(sideloadOffReads ? { sideloadOffReads } : {}) });
      vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
      await adapter.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, undefined, "node", undefined, undefined, false, true,
        ...Array(14).fill(undefined), claudeSideload);
    } else {
      const adapter = new ClaudeCodeAdapter({ tmux, stateDir: f.home, sessionIdFactory: () => CHILD, ...(sideloadOffReads ? { sideloadOffReads } : {}),
        fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {} } });
      vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
      expect((await adapter.launchHarness({ ...f.binding, claudeSideload }, { name: "owner@rig" })).ok).toBe(true);
    }
    return settings(f.commands[0]!).permissions.allow as string[];
  };
  const asked: string[] = [];
  const reader = (nodeId: string) => { asked.push(nodeId); return reads; };
  // The launch's own value decides, whatever the setting now says.
  const on = await launch(reader, true);
  expect(asked).toEqual([]);
  expect(on.some((rule) => rule.includes("/state/seats/") || rule.endsWith("/skills/**)"))).toBe(false);
  const allow = await launch(reader, false);
  expect(asked).toEqual(["node"]);
  for (const home of spellings(f.home)) {
    const seat = path.join(home, "state", "seats", "rig", "dev.impl", "claude-code");
    expect(allow).toContain(`Read(/${seat}/catalog.md)`);
    expect(allow).toContain(`Read(/${seat}/plugin/skills/**)`);
    expect(allow).toContain(`Read(/${home}/plugins/openrig-core/skills/**)`);
  }
  // Another seat's storage isn't named.
  expect(allow.some((rule) => rule.includes("/state/seats/") && !rule.includes("/rig/dev.impl/"))).toBe(false);
  const without = await launch(undefined, false);
  expect(without.some((rule) => rule.includes("/state/seats/") || rule.endsWith("/skills/**)"))).toBe(false);
});


/** What the launched Claude gets in OPENRIG_COMPACTION_PACKET_ROOT, from the command as the pane shell runs it. */
function packetVariable(command: string): string | undefined {
  const out = execFileSync("/bin/sh", ["-c", `claude() { printf '%s' "\${OPENRIG_COMPACTION_PACKET_ROOT-unset}"; }; ${command}`], { encoding: "utf8" });
  return out === "unset" ? undefined : out;
}

it.each([
  { kind: "fresh", managed: false }, { kind: "fork", managed: false }, { kind: "resume", managed: false },
  { kind: "fresh", managed: true }, { kind: "fork", managed: true }, { kind: "resume", managed: true },
])("$kind, explicit mode=$managed: launch keeps packet selection in the project's existing writer", async ({ kind, managed }) => {
  const f = fixture(managed);
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", "");
  expect((await f.adapter.launchHarness(f.binding, { name: "owner@rig",
    ...(kind === "fork" ? { forkSource: { kind: "native_id" as const, value: PARENT } } : {}),
    ...(kind === "resume" ? { resumeToken: CHILD } : {}) })).ok).toBe(true);
  const packets = path.join(f.home, "run", "compaction-restore");
  expect(packetVariable(f.commands[0]!)).toBeUndefined();
  expect(settings(f.commands[0]!).permissions.allow).toContain(`Read(/${packets}/${CHILD}-*/restore-instructions.md)`);
});

it.each([false, true])("legacy resume, explicit mode=%s: leaves packet selection to the writer", async managed => {
  const f = fixture(managed);
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", "");
  const adapter = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, ...(managed ? { claudeManagedLaunch: f.claudeManagedLaunch } : {}) });
  vi.spyOn(adapter as any, "verifyResume").mockResolvedValue({ ok: true });
  await adapter.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, managed ? "acceptEdits" : undefined, "node", undefined, undefined, false, true);
  expect(packetVariable(f.commands[0]!)).toBeUndefined();
});

it.each([
  { grant: "the running Claude's, from before packets moved", previous: true },
  { grant: "the running Claude's, naming the OpenRig home's packet folder", previous: false },
])("a relaunch keeps the running Claude's grant without overriding packet selection: $grant", async ({ previous }) => {
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", previous ? "/tmp/claude-compaction-restore" : "");
  // The running process's own --settings, as a pre-upgrade launch (only the /tmp folder) or a current one wrote it.
  const running = withManagedRestoreReads([], { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD });
  vi.stubEnv("OPENRIG_COMPACTION_OUT_ROOT", "");
  const executable = path.join(f.root, "claude-exe");
  writeFileSync(executable, "#!/bin/sh\nprintf '%s' \"${OPENRIG_COMPACTION_PACKET_ROOT-unset}\"\n", { mode: 0o755 });
  f.binding.claudeLaunch = { args: running, configDir: null, warnings: [] };
  f.binding.claudeExecutable = executable;
  expect((await f.adapter.launchHarness(f.binding, { name: "owner@rig", resumeToken: CHILD })).ok).toBe(true);
  const out = execFileSync("/bin/sh", ["-c", f.commands[0]!], { encoding: "utf8" });
  expect(out).toBe("unset");
});

it("grants reads of packaged Markdown specs, including the role a restore map names, without granting writes or other roots", async () => {
  const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
  const f = fixture();
  const specs = path.resolve(fileURLToPath(new URL("../specs/", import.meta.url)));
  const prior = { permissions: { deny: [`Read(/${specs}/agents/**/guidance/role.md)`], ask: ["Read(//elsewhere/**)"] } };
  const result = JSON.parse(withManagedRestoreReads(["--settings", JSON.stringify(prior)],
    { openrigHome: f.home, session: "owner@rig", cwd: f.cwd, nativeSessionId: CHILD })[1]!);
  for (const root of spellings(specs)) expect(result.permissions.allow).toContain(`Read(/${root}/**/*.md)`);
  expect(result.permissions.deny).toEqual(prior.permissions.deny);
  expect(result.permissions.ask).toEqual(prior.permissions.ask);
  expect(result.permissions.allow).not.toContain("Read");
  expect(result.permissions.allow.some((rule: string) => /^(Edit|Write)\(/.test(rule))).toBe(false);
});

/** The arguments a launch command passes to `claude`, in order. */
function argvOf(command: string): string[] {
  return execFileSync("/bin/sh", ["-c", `claude() { printf '%s\\0' "$@"; }; ${command}`], { encoding: "utf8" }).split("\0").slice(0, -1);
}

// A continuation keeps the running Claude's own arguments, so its captured --settings can predate a grant: a seat whose
// Claude started before an upgrade. OpenRig's own Read grants then reach it with --allowedTools, which Claude Code adds to
// the captured settings (a second --settings would replace them instead), whatever form those settings take.
it.each([
  { shape: "inline JSON settings", captured: ["--settings", JSON.stringify({ permissions: { allow: ["Read(./**)"] } })] },
  { shape: "a settings file", captured: ["--settings", "/elsewhere/settings.json"] },
  { shape: "no settings", captured: [] as string[] },
  { shape: "inline JSON settings and recorded Claude rules", captured: ["--settings", JSON.stringify({ permissions: { allow: ["Read(./**)"] } })], rules: true },
])("both Claude launch paths give a continuation with $shape OpenRig's own Read grants", async ({ captured, rules }) => {
  const f = fixture(true);
  const workspaceRoot = path.join(f.root, "workspace"), topologyRoot = path.join(f.root, "topology");
  const restoreReadPolicy = () => ({ extraInstructionFile: null, preparationRoot: null, workspaceRoot, topologyRoot });
  const claudePermissions = rules ? { allow: ["Bash(git status:*)"], deny: [] } : undefined;
  const continuation = { args: [...captured, "--model", "opus"], warnings: [] };
  const expected = [`Read(/${spellings(workspaceRoot)[0]}/SPEC.md)`, `Read(/${spellings(topologyRoot)[0]}/rigs/rig/seats/owner/LEARNED.md)`,
    `Read(/${f.marker})`, ...bundledSpecReads];
  const granted = (argv: string[]) => {
    const at = argv.indexOf("--allowedTools"), end = argv.indexOf("--resume");
    expect(at, argv.join(" ")).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(at);
    expect(argv.slice(at + 1, end)).toEqual(expect.arrayContaining(expected));
    expect(argv.slice(at + 1, end).every(rule => rule.startsWith("Read(/"))).toBe(true);
    expect(argv.filter(arg => arg === "--settings")).toHaveLength(captured.length ? 1 : 0);
  };
  const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, stateDir: f.home, sessionIdFactory: () => CHILD, restoreReadPolicy, claudeManagedLaunch: f.claudeManagedLaunch,
    fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {} } });
  vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  expect((await adapter.launchHarness({ ...f.binding, claudeExecutable: "/native/claude", claudeLaunch: continuation, ...(claudePermissions ? { claudePermissions } : {}) },
    { name: "owner@rig", resumeToken: CHILD })).ok).toBe(true);
  granted(argvOf(f.commands.at(-1)!));
  const resume = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, restoreReadPolicy, claudeManagedLaunch: f.claudeManagedLaunch });
  vi.spyOn(resume as any, "verifyResume").mockResolvedValue({ ok: true });
  await resume.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, "acceptEdits", "node", undefined, undefined, false, true, undefined,
    undefined, claudePermissions, undefined, "/native/claude", undefined, undefined, continuation);
  granted(argvOf(f.commands.at(-1)!));
});

// #3245: a continuation keeps the running Claude's --settings, which can predate launch.claude_sideload off. The seat's
// skill reads reach it with OpenRig's other Read grants, as --allowedTools, whatever form those settings take.
it.each([
  { shape: "inline JSON settings", captured: ["--settings", JSON.stringify({ permissions: { allow: ["Bash(ls)"], deny: ["Read(./private/**)"] } })] },
  { shape: "a settings file", captured: ["--settings", "/elsewhere/settings.json"] },
])("both Claude launch paths give a continuation with $shape the sideload-off skill reads", async ({ captured }) => {
  const f = fixture(true);
  const reads = { files: [path.join(f.home, "seat", "catalog.md")], trees: [path.join(f.home, "seat", "skills")] };
  const continuation = { args: [...captured, "--permission-mode", "acceptEdits"], warnings: [] };
  const expected = spellings(f.home).flatMap(home => [`Read(/${home}/seat/catalog.md)`, `Read(/${home}/seat/skills/**)`]);
  const granted = (argv: string[]) => {
    const at = argv.indexOf("--allowedTools"), end = argv.indexOf("--resume");
    expect(at, argv.join(" ")).toBeGreaterThan(-1);
    expect(argv.slice(at + 1, end)).toEqual(expect.arrayContaining(expected));
    // The captured settings are sent as they were: one value, its deny rules kept.
    expect(argv.filter(arg => arg === "--settings")).toHaveLength(1);
    expect(argv[argv.indexOf("--settings") + 1]).toBe(captured[1]);
  };
  const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, stateDir: f.home, sessionIdFactory: () => CHILD, claudeManagedLaunch: f.claudeManagedLaunch,
    sideloadOffReads: () => reads, fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {} } });
  vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  expect((await adapter.launchHarness({ ...f.binding, claudeExecutable: "/native/claude", claudeLaunch: continuation, claudeSideload: false },
    { name: "owner@rig", resumeToken: CHILD })).ok).toBe(true);
  granted(argvOf(f.commands.at(-1)!));
  const resume = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, claudeManagedLaunch: f.claudeManagedLaunch, sideloadOffReads: () => reads });
  vi.spyOn(resume as any, "verifyResume").mockResolvedValue({ ok: true });
  // Only the resume's own command is checked, not the launch's above.
  f.commands.length = 0;
  const resumed = await resume.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, "acceptEdits", "node", undefined, undefined, false, true,
    undefined, undefined, undefined, undefined, "/native/claude", undefined, undefined, continuation, undefined, undefined, undefined, undefined, undefined, undefined, false);
  expect(resumed.ok, JSON.stringify(resumed)).toBe(true);
  expect(f.commands).toHaveLength(1);
  granted(argvOf(f.commands[0]!));
});

// A continuation keeps the running Claude's captured arguments, so a Manual seat whose Claude started before the decisions reader's
// grants (or a team seat's, before their ~ spelling) gets them as the restore reads do: through the additive --allowedTools route,
// on both Claude resume paths, with no recorded seat rules, whatever form the captured settings take, and only once on a second
// continuation. The captured settings themselves are kept.
it.each([
  { shape: "inline JSON settings", captured: ["--settings", JSON.stringify({ permissions: { allow: ["Read(./**)"], ask: ["Bash(git push *)"], deny: ["Bash(rm *)"] } })] },
  { shape: "a settings file", captured: ["--settings", "/elsewhere/settings.json"] },
  { shape: "no settings", captured: [] as string[] },
])("both Claude resume paths give a Manual continuation with $shape the decisions reader's rules, once", async ({ captured }) => {
  const f = fixture(true);
  vi.stubEnv("HOME", f.root);
  vi.stubEnv("OPENRIG_HOME", f.home);
  const plugin = path.join(f.home, "plugins", "openrig-core");
  mkdirSync(path.join(plugin, ".claude-plugin"), { recursive: true });
  writeFileSync(path.join(plugin, ".claude-plugin", "plugin.json"), "{}");
  const script = path.join(plugin, "skills", "decisions", "scripts", "decisions.mjs");
  mkdirSync(path.dirname(script), { recursive: true });
  writeFileSync(script, "");
  const forms = (at: string) => [`Bash(node ${at})`, `Bash(node ${at} --json)`, `Bash(node ${at} show *)`, `Bash(node ${at} cite *)`];
  const expected = [...new Set([script, realpathSync(script)])].flatMap(forms).concat(forms("~/instance/plugins/openrig-core/skills/decisions/scripts/decisions.mjs"));
  const reads = (argv: string[]) => {
    const at = argv.indexOf("--allowedTools"), end = argv.indexOf("--resume");
    expect(at, argv.join(" ")).toBeGreaterThan(-1);
    return argv.slice(at + 1, end).filter(rule => rule.includes("decisions.mjs"));
  };
  const kept = (argv: string[]) => { if (captured.length) expect(argv.slice(argv.indexOf("--settings"), argv.indexOf("--settings") + 2)).toEqual(captured); };
  const adapter = new ClaudeCodeAdapter({ tmux: f.tmux, stateDir: f.home, sessionIdFactory: () => CHILD, claudeManagedLaunch: f.claudeManagedLaunch,
    fsOps: { readFile: () => "", writeFile: () => {}, exists: () => false, mkdirp: () => {}, copyFile: () => {} } });
  vi.spyOn(adapter as any, "verifyResumeLaunch").mockResolvedValue({ ok: true });
  const manual = { ...f.binding, teamPermissionDefault: false, permissionMode: "manual", claudeExecutable: "/native/claude" } as NodeBinding;
  expect((await adapter.launchHarness({ ...manual, claudeLaunch: { args: [...captured, "--model", "opus"], warnings: [] } }, { name: "owner@rig", resumeToken: CHILD })).ok).toBe(true);
  const first = argvOf(f.commands.at(-1)!);
  expect(reads(first)).toEqual(expect.arrayContaining(expected));
  kept(first);
  // A second continuation of that Claude: its captured --allowedTools already carries the rules, so none is added again.
  const again = first.slice(0, first.lastIndexOf("--resume"));
  expect((await adapter.launchHarness({ ...manual, claudeLaunch: { args: again, warnings: [] } }, { name: "owner@rig", resumeToken: CHILD })).ok).toBe(true);
  const second = argvOf(f.commands.at(-1)!);
  for (const rule of expected) expect(second.filter(arg => arg === rule), rule).toHaveLength(1);
  const resume = new ClaudeResumeAdapter(f.tmux, { openrigHome: f.home, claudeManagedLaunch: f.claudeManagedLaunch });
  vi.spyOn(resume as any, "verifyResume").mockResolvedValue({ ok: true });
  await resume.resume("owner@rig", "claude_id", CHILD, f.cwd, "floor", undefined, "manual", "node", undefined, undefined, false, false, undefined,
    undefined, undefined, undefined, "/native/claude", undefined, undefined, { args: [...captured, "--model", "opus"], warnings: [] });
  const resumed = argvOf(f.commands.at(-1)!);
  expect(reads(resumed)).toEqual(expect.arrayContaining(expected));
  kept(resumed);
});

// A seat whose working directory is elsewhere reads its own project's mission files without a native prompt: Claude Code
// in auto mode asks once before its first read outside the working directories that no rule allows, and an unanswered ask
// holds the seat. The grant is read only and covers only the missions of the project the seat works on, chosen as
// `rig whoami` chooses it (the catalog's only project, the one claiming the seat's rig, the one holding its cwd, the only
// unclaimed one), never the rest of the workspace or another project's missions.
describe("the mission files of the project a seat works on", () => {
  async function missionReads(setup: (ws: string) => void, seat = { session: "owner@rig", cwd: "" }) {
    const { withManagedRestoreReads } = await import("../src/domain/managed-restore-read-access.js");
    const f = fixture();
    const workspaceRoot = path.join(f.root, "workspace");
    mkdirSync(workspaceRoot, { recursive: true });
    setup(workspaceRoot);
    const allow = (JSON.parse(withManagedRestoreReads([], { openrigHome: f.home, session: seat.session, cwd: seat.cwd || f.cwd,
      nativeSessionId: CHILD, workspaceRoot, catalogPath: path.join(workspaceRoot, "workspace.yaml") })[1]!).permissions.allow as string[]);
    // The project mission grants are the only whole-tree (`/**`) Read rules; the restore's chain-file rules name files.
    const trees = allow.filter(rule => rule.startsWith("Read(//") && rule.endsWith("/**)")).map(rule => rule.slice("Read(/".length, -"/**)".length));
    // Every spelling of the file (as named, and through symlinks such as macOS's /var) lies under a granted tree.
    const granted = (file: string) => spellings(path.dirname(file)).every(dir => trees.some(tree => `${dir}/${path.basename(file)}`.startsWith(`${tree}/`)));
    return { workspaceRoot, granted, trees };
  }
  const write = (file: string, text = "x\n") => { mkdirSync(path.dirname(file), { recursive: true }); writeFileSync(file, text); };
  const catalog = (ws: string, entries: string) => write(path.join(ws, "workspace.yaml"), `schema: openrig.workspace/v0alpha1\nprojects:\n${entries}`);

  it("grants everything under the missions of the project that claims the seat's rig, and no other project's or the rest of the workspace", async () => {
    const { workspaceRoot: ws, granted } = await missionReads(ws => {
      catalog(ws, "  - id: default\n    root: .\n  - id: demo-ops\n    root: demo-ops\n    rigs: [rig]\n  - id: other\n    root: other\n    rigs: [other]\n");
      for (const file of ["demo-ops/missions/digest-since/SPEC.md", "demo-ops/missions/digest-since/evidence.md",
        "demo-ops/missions/digest-since/slices/s1/SPEC.md", "demo-ops/notes.md", "other/missions/m9/SPEC.md", "missions/m1/evidence.md", "secrets.md"]) write(path.join(ws, file));
    });
    for (const file of ["demo-ops/missions/digest-since/SPEC.md", "demo-ops/missions/digest-since/evidence.md", "demo-ops/missions/digest-since/slices/s1/SPEC.md"])
      expect(granted(path.join(ws, file)), file).toBe(true);
    for (const file of ["demo-ops/notes.md", "other/missions/m9/SPEC.md", "missions/m1/evidence.md", "secrets.md", "workspace.yaml"])
      expect(granted(path.join(ws, file)), file).toBe(false);
  });

  // The reported case: the workspace root is the catalog's `default` project, the team's project is a folder under it,
  // catalogued with the team's rig, whose project.yaml names it by metadata and has no work source of its own, and the
  // seat works in another folder entirely. Another project folder beside it, uncatalogued, gains nothing.
  it("grants a catalogued project folder under the workspace root through its rig claim, with no work source at its root", async () => {
    const { workspaceRoot: ws, granted } = await missionReads(ws => {
      catalog(ws, "  - id: default\n    root: .\n  - id: team-ops\n    root: team-ops\n    rigs: [rig]\n");
      write(path.join(ws, "team-ops", "project.yaml"),
        "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: team-ops\n  title: Team\nscope:\n  idPrefix: TOP\n");
      write(path.join(ws, "team-ops", "missions", "digest-since", "SPEC.md"));
      write(path.join(ws, "labs", "project.yaml"), "schema: openrig.project/v0alpha1\nkind: project\nmetadata:\n  id: labs\n");
      write(path.join(ws, "labs", "missions", "m1", "SPEC.md")); write(path.join(ws, "missions", "m1", "evidence.md"));
    });
    expect(granted(path.join(ws, "team-ops", "missions", "digest-since", "SPEC.md"))).toBe(true);
    for (const file of ["labs/missions/m1/SPEC.md", "missions/m1/evidence.md", "team-ops/project.yaml"])
      expect(granted(path.join(ws, file)), file).toBe(false);
  });

  // Claude allows a read only when the path as asked for and the file it resolves to both match, so a project reached
  // through a directory link (or a workspace under macOS's /var or /tmp aliases) is granted by both names.
  it("grants a project reached through a directory link by the name its catalog uses and by its real path", async () => {
    const { workspaceRoot: ws, granted } = await missionReads(ws => {
      write(path.join(ws, ".real", "team-ops", "missions", "m1", "evidence.md"));
      symlinkSync(path.join(ws, ".real", "team-ops"), path.join(ws, "team-ops"), "dir");
      catalog(ws, "  - id: team-ops\n    root: team-ops\n    rigs: [rig]\n");
    });
    expect(granted(path.join(ws, "team-ops", "missions", "m1", "evidence.md"))).toBe(true);
  });

  // A missions root not created yet is checked through its nearest existing parent: one whose parent links outside the
  // project grants nothing (the launch goes on), and an ordinary one inside the project is granted as it will be.
  it("grants nothing for a missions root that resolves outside the project before it exists, or through a dangling link, and grants an uncreated one inside it", async () => {
    const escaping = await missionReads(ws => {
      const elsewhere = path.join(path.dirname(ws), "elsewhere");
      mkdirSync(elsewhere, { recursive: true }); mkdirSync(path.join(ws, "team-ops"), { recursive: true });
      symlinkSync(elsewhere, path.join(ws, "team-ops", "linked"), "dir");
      write(path.join(ws, "team-ops", "project.yaml"), "id: team-ops\nmissions:\n  root: linked/missions\n");
      catalog(ws, "  - id: team-ops\n    root: team-ops\n    rigs: [rig]\n");
    });
    expect(escaping.trees).toEqual([]);
    // A link whose target doesn't exist isn't an absent folder to walk past: nothing is granted, and the launch goes on.
    const dangling = await missionReads(ws => {
      mkdirSync(path.join(ws, "team-ops"), { recursive: true });
      symlinkSync(path.join(path.dirname(ws), "not-there"), path.join(ws, "team-ops", "linked"), "dir");
      write(path.join(ws, "team-ops", "project.yaml"), "id: team-ops\nmissions:\n  root: linked/missions\n");
      catalog(ws, "  - id: team-ops\n    root: team-ops\n    rigs: [rig]\n");
    });
    expect(dangling.trees).toEqual([]);
    const uncreated = await missionReads(ws => {
      mkdirSync(path.join(ws, "team-ops"), { recursive: true });
      catalog(ws, "  - id: team-ops\n    root: team-ops\n    rigs: [rig]\n");
    });
    expect(uncreated.granted(path.join(uncreated.workspaceRoot, "team-ops", "missions", "m1", "SPEC.md"))).toBe(true);
  });

  it("follows the project's own missions.root", async () => {
    const { workspaceRoot: ws, granted } = await missionReads(ws => {
      catalog(ws, "  - id: demo-ops\n    root: demo-ops\n    rigs: [rig]\n  - id: other\n    root: other\n");
      write(path.join(ws, "demo-ops", "project.yaml"), "id: demo-ops\nmissions:\n  root: work/missions\n");
      write(path.join(ws, "demo-ops", "work", "missions", "m1", "SPEC.md")); write(path.join(ws, "demo-ops", "missions", "m1", "SPEC.md"));
    });
    expect(granted(path.join(ws, "demo-ops", "work", "missions", "m1", "SPEC.md"))).toBe(true);
    expect(granted(path.join(ws, "demo-ops", "missions", "m1", "SPEC.md"))).toBe(false);
  });

  it("takes the project holding the seat's working directory when no project claims its rig", async () => {
    let cwd = "";
    const { workspaceRoot: ws, granted } = await missionReads(ws => {
      catalog(ws, "  - id: app\n    root: app\n  - id: other\n    root: other\n");
      cwd = path.join(ws, "app", "src"); mkdirSync(cwd, { recursive: true });
      write(path.join(ws, "app", "missions", "m1", "SPEC.md")); write(path.join(ws, "other", "missions", "m1", "SPEC.md"));
    }, { session: "owner@rig", get cwd() { return cwd; } } as { session: string; cwd: string });
    expect(granted(path.join(ws, "app", "missions", "m1", "SPEC.md"))).toBe(true);
    expect(granted(path.join(ws, "other", "missions", "m1", "SPEC.md"))).toBe(false);
  });

  it("treats the catalog's only project, and an uncatalogued workspace, as the seat's project", async () => {
    for (const setup of [(ws: string) => catalog(ws, "  - id: default\n    root: .\n"), (_ws: string) => {}]) {
      const { workspaceRoot: ws, granted } = await missionReads(ws => { setup(ws); write(path.join(ws, "missions", "m1", "evidence.md")); write(path.join(ws, "secrets.md")); });
      expect(granted(path.join(ws, "missions", "m1", "evidence.md"))).toBe(true);
      expect(granted(path.join(ws, "secrets.md"))).toBe(false);
    }
  });

  it("grants no project's missions when no single project is the seat's, or the chosen one can't be read", async () => {
    const twoUnclaimed = await missionReads(ws => {
      catalog(ws, "  - id: a\n    root: a\n  - id: b\n    root: b\n");
      write(path.join(ws, "a", "missions", "m1", "SPEC.md")); write(path.join(ws, "b", "missions", "m1", "SPEC.md"));
    });
    expect(twoUnclaimed.trees).toEqual([]);
    const escaping = await missionReads(ws => {
      catalog(ws, "  - id: a\n    root: a\n    rigs: [rig]\n");
      write(path.join(ws, "a", "project.yaml"), "id: a\nmissions:\n  root: ../outside\n");
    });
    expect(escaping.trees).toEqual([]);
    const otherIdentity = await missionReads(ws => {
      catalog(ws, "  - id: a\n    root: a\n    rigs: [rig]\n");
      write(path.join(ws, "a", "project.yaml"), "id: not-a\n"); write(path.join(ws, "a", "missions", "m1", "SPEC.md"));
    });
    expect(otherIdentity.trees).toEqual([]);
  });
});
