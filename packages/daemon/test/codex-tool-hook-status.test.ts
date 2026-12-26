// #5208: written, trusted and in effect are three answers, each from what shows it. A config entry alone answers only the first.
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { codexHookRanAt, readCodexToolHookStatus, type CodexToolHookStatusInput, type RunningCodexEvidence } from "../src/domain/codex-tool-hook-status.js";

let root: string, config: string, db: Database.Database;
const WRITTEN = '[[hooks.PreToolUse]]\nmatcher = "Bash"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = "guard.sh"\n';

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "codex-tool-hook-status-")));
  config = path.join(root, "config.toml");
  fs.writeFileSync(path.join(root, "guards.json"), JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] }] } }));
  db = new Database(":memory:");
  db.exec("CREATE TABLE node_startup_context (node_id TEXT, projection_entries_json TEXT, runtime TEXT)");
  db.prepare("INSERT INTO node_startup_context VALUES ('node', ?, 'codex')").run(JSON.stringify([
    { category: "runtime_resource", effectiveId: "guards", resourceType: "codex_tool_hooks", absolutePath: path.join(root, "guards.json") }]));
});
afterEach(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });

const row = (over: Record<string, unknown> = {}) => ({ key: `${config}:pre_tool_use:0:0`, command: "guard.sh", enabled: true, trustStatus: "trusted", ...over });
const listing = (...hooks: unknown[]) => vi.fn(async () => ({ ok: true as const, list: { data: [{ cwd: root, hooks, warnings: [], errors: [] }] } }));
/** A Codex running with this home, started after (or, with a negative offset, before) the config was written just now, in which
 *  one of OpenRig's hooks ran `hookAfter` seconds after it started. */
const codex = (over: Partial<RunningCodexEvidence> = {}, offset = 60, hookAfter: number | null = 5) => async () => {
  const startedAt = Math.floor(Date.now() / 1000) + offset;
  return { startedAt, home: root, argv: ["codex", "--no-daemon", "-c", "model_reasoning_effort=high"], ...(hookAfter === null ? {} : { hookRanAt: (startedAt + hookAfter) * 1000 }), ...over };
};
async function status(over: Partial<CodexToolHookStatusInput> = {}) {
  const result = await readCodexToolHookStatus({ db, nodeId: "node", cwd: root, home: root, running: true, listHooks: listing(row()), observeCodex: codex(), ...over });
  return result![0]!;
}

it("reads yes throughout only when Codex trusts it and the config stood still since the seat's Codex started", async () => {
  fs.writeFileSync(config, WRITTEN);
  expect(await status()).toMatchObject({ resource: "guards", event: "PreToolUse", timing: "before_call_can_stop_it", written: "yes", trusted: "yes", enabled: "yes", inEffect: "yes" });
});

it.each([
  ["started before the config changed", codex({}, -60), /changed after it started/],
  ["can't be observed", async () => undefined, /can't be read/],
  ["has run none of OpenRig's hooks", codex({}, 60, null), /its hooks may be off/],
  ["last ran one before it started", codex({}, 60, -5), /its hooks may be off/],
  ["runs with another Codex home", codex({ home: os.tmpdir() }), /another Codex home/],
  ["was started with a profile", codex({ argv: ["codex", "-p", "strict"] }), /options that can change its hooks/],
  ["was started with hooks off", codex({ argv: ["codex", "-c", "features.hooks=false"] }), /options that can change its hooks/],
  ["was started without hook trust", codex({ argv: ["codex", "--dangerously-bypass-hook-trust"] }), /options that can change its hooks/],
])("is unknown, not in effect, when the seat's Codex %s", async (_, observeCodex, detail) => {
  fs.writeFileSync(config, WRITTEN);
  for (const over of [{}, { trustStatus: "untrusted" }]) {
    const result = await status({ observeCodex, listHooks: listing(row(over)) });
    expect(result).toMatchObject({ written: "yes", inEffect: "unknown" });
    expect(result.detail).toMatch(detail);
  }
});

it("takes only one of OpenRig's own Codex hooks as proof that hooks run", () => {
  const activity = { runtime: "codex", evidenceSource: "runtime_hook" as const, rawEvent: "Stop", eventAt: "2026-01-02T03:04:05.000Z" };
  expect(codexHookRanAt(activity)).toBe(Date.parse(activity.eventAt));
  // Read from the pane, from another runtime, not from a hook, or undated.
  for (const over of [{ rawEvent: "PermissionPromptConfirmed" }, { runtime: "claude-code" }, { evidenceSource: "pane_heuristic" as never }, { eventAt: null }]) {
    expect(codexHookRanAt({ ...activity, ...over })).toBeUndefined();
  }
  expect(codexHookRanAt(null)).toBeUndefined();
});

it("reads everything as unknown when the config changes while Codex is asked", async () => {
  fs.writeFileSync(config, WRITTEN);
  const listHooks = vi.fn(async () => { fs.writeFileSync(config, `${WRITTEN}# edited\n`); return { ok: true as const, list: { data: [{ hooks: [row()], errors: [] }] } }; });
  const result = await status({ listHooks });
  expect(result).toMatchObject({ written: "unknown", trusted: "unknown", enabled: "unknown", inEffect: "unknown" });
  expect(result.detail).toMatch(/changed while it was being read/);
});

it("isn't fooled by a config put back with its old date", async () => {
  fs.writeFileSync(config, WRITTEN);
  fs.utimesSync(config, 1000, 1000);
  expect((await status({ observeCodex: codex({}, -60) })).inEffect).toBe("unknown");
});

it("reads unknown when two equal groups have different answers", async () => {
  fs.writeFileSync(config, `${WRITTEN}\n${WRITTEN}`);
  const second = { ...row(), key: `${config}:pre_tool_use:1:0` };
  expect(await status({ listHooks: listing(row(), second) })).toMatchObject({ trusted: "yes", inEffect: "yes" });
  expect(await status({ listHooks: listing(row({ enabled: false }), second) })).toMatchObject({ written: "yes", trusted: "unknown", inEffect: "unknown" });
});

it.each([
  ["untrusted", { trustStatus: "untrusted" }, { trusted: "no", enabled: "yes" }, /until a person trusts it/],
  ["edited since it was trusted", { trustStatus: "modified" }, { trusted: "no", enabled: "yes" }, /changed since it was trusted/],
  ["turned off", { enabled: false }, { trusted: "yes", enabled: "no" }, /turned off in Codex/],
])("reports a hook that is %s as not in effect", async (_, over, expected, detail) => {
  fs.writeFileSync(config, WRITTEN);
  const result = await status({ listHooks: listing(row(over)) });
  expect(result).toMatchObject({ written: "yes", ...expected, inEffect: "no" });
  expect(result.detail).toMatch(detail);
});

// Each case is built when its test runs: row() needs the config path that beforeEach sets.
it.each([
  ["Codex didn't answer", () => ({ listHooks: async () => ({ ok: false as const, reason: "codex app-server did not answer within 4000 ms" }) }), /did not answer/],
  ["the reader failed", () => ({ listHooks: async () => { throw new Error("boom"); } }), /boom/],
  ["Codex doesn't list it", () => ({ listHooks: listing() }), /doesn't list it/],
  ["Codex lists another command there", () => ({ listHooks: listing(row({ command: "other" })) }), /doesn't list it/],
  ["Codex answers in another shape", () => ({ listHooks: async () => ({ ok: true as const, list: {} }) }), /unrecognized shape/],
  ["Codex can't read its configuration", () => ({ listHooks: async () => ({ ok: true as const, list: { data: [{ hooks: [], errors: [{ path: "/p", message: "config.toml:5:3: invalid type" }] }] } }) }), /can't read its configuration: config\.toml:5:3/],
  ["the trust status is new", () => ({ listHooks: listing(row({ trustStatus: "quarantined" })) }), /quarantined/],
])("reads trust and effect as unknown when %s", async (_, over, detail) => {
  fs.writeFileSync(config, WRITTEN);
  const result = await status(over());
  expect(result).toMatchObject({ written: "yes", trusted: "unknown", inEffect: "unknown" });
  expect(result.detail).toMatch(detail);
});

it("doesn't ask Codex about a seat whose profile or wrapper may read other settings", async () => {
  fs.writeFileSync(config, WRITTEN);
  const listHooks = listing(row());
  expect(await status({ listHooks, otherSettings: "the seat's launch wrapper may choose another Codex home" })).toMatchObject({ written: "yes", trusted: "unknown", inEffect: "unknown" });
  expect(listHooks).not.toHaveBeenCalled();
});

it("reports a declared hook that isn't in the config as not written, without starting Codex", async () => {
  const listHooks = listing();
  expect(await status({ listHooks })).toMatchObject({ written: "no", trusted: "unknown", inEffect: "unknown" });
  fs.writeFileSync(config, WRITTEN.replace("guard.sh", "older.sh"));
  expect(await status({ listHooks })).toMatchObject({ written: "no" });
  fs.writeFileSync(config, "not toml [");
  expect(await status({ listHooks })).toMatchObject({ written: "unknown" });
  expect(listHooks).not.toHaveBeenCalled();
});

it("isn't in effect in a seat that isn't running", async () => {
  fs.writeFileSync(config, WRITTEN);
  expect(await status({ running: false })).toMatchObject({ written: "yes", trusted: "yes", inEffect: "no" });
  // One attached from outside may be running with it.
  expect(await status({ running: "unknown" })).toMatchObject({ written: "yes", trusted: "yes", inEffect: "unknown" });
});

it("names a declaration it can't read, and says nothing for a seat that declares none", async () => {
  fs.writeFileSync(path.join(root, "guards.json"), "{");
  expect(await status()).toMatchObject({ resource: "guards", written: "unknown", inEffect: "unknown" });
  const listHooks = listing();
  expect(await readCodexToolHookStatus({ db, nodeId: "other", cwd: root, home: root, running: true, listHooks })).toBeUndefined();
  expect(listHooks).not.toHaveBeenCalled();
});
