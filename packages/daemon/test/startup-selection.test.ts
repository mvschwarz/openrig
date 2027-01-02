import { runningBuiltinAssetsRoot } from "../src/domain/builtin-startup-files.js";
import { describe, it, expect } from "vitest";
import { refreshStartupSelection, inspectStartupSelection } from "../src/domain/startup-selection.js";
import { removeDeselectedGuidance, managedBlockBodyHash } from "../src/domain/managed-block-records.js";
import { managedBlockText } from "../src/domain/managed-blocks.js";
import type { ProjectionEntry, ProjectionPlan } from "../src/domain/projection-planner.js";
import type { ResolvedStartupFile } from "../src/domain/runtime-adapter.js";

const file = (path: string): ResolvedStartupFile => ({ path, absolutePath: `/spec/${path}`, ownerRoot: "/spec",
  deliveryHint: "guidance_merge", required: true, appliesOn: ["fresh_start", "restore"] });
const entry = (id: string, category: ProjectionEntry["category"] = "guidance"): ProjectionEntry => ({ category,
  effectiveId: id, absolutePath: `/spec/${id}`, sourceSpec: "agent", sourcePath: "/spec", resourcePath: id, classification: "safe_projection" });
const plan = (entries: ProjectionEntry[]): ProjectionPlan => ({ runtime: "codex", cwd: "/seat", entries,
  startup: { files: [], actions: [] }, conflicts: [], noOps: [], diagnostics: [] });
const identity = { type: "send_text", value: "native identity", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true, builtin: "session_identity" } as const;

describe("explicit fresh startup selection", () => {
  it("keeps saved skills, native resources and identity while replacing authored files, role and actions", async () => {
    const saved = { plan: plan([entry("old-role"), entry("skill", "skill"), entry("native", "runtime_resource")]),
      resolvedStartupFiles: [file("old.md")], startupActions: [{ ...identity, builtin: undefined, value: "old" }, { ...identity, appliesOn: [...identity.appliesOn] }] };
    const before = structuredClone(saved), warnings: string[] = [];
    const current = { ok: true as const, files: [file("new.md")], guidance: [entry("new-role")], actions: [{ ...identity, builtin: undefined, appliesOn: [...identity.appliesOn], value: "new" }] };
    const out = await refreshStartupSelection(saved, async () => current, "rig", "node", warnings);
    expect(out.plan.entries.map(e => e.effectiveId)).toEqual(["skill", "native", "new-role"]);
    expect(out.startupActions.map(a => a.value)).toEqual(["new", "native identity"]);
    expect(out.selection).toEqual({ source: "current", added: ["/spec/new.md", "/spec/new-role"], removed: ["/spec/old.md", "/spec/old-role"] });
    expect(out.deselectedGuidance).toEqual(["old.md", "old-role"]);
    expect(saved).toEqual(before);
    expect(warnings).toEqual([]);
  });

  it.each(["unresolved", "throws"])("warns and retains the saved selection when resolution %s", async mode => {
    const saved = { plan: plan([entry("old")]), resolvedStartupFiles: [file("old.md")], startupActions: [] };
    const warnings: string[] = [];
    const out = await refreshStartupSelection(saved, async () => { if (mode === "throws") throw Error("bad spec"); return { ok: false, reason: "bad spec" }; }, "r", "n", warnings);
    expect(out.plan).toBe(saved.plan);
    expect(out.resolvedStartupFiles).toBe(saved.resolvedStartupFiles);
    expect(out.deselectedGuidance).toEqual([]);
    expect(warnings).toEqual([expect.stringContaining("using the saved startup files")]);
  });

  it("does not call a reanchored native startup file deselected after an upgrade", async () => {
    const oldRoot = "/prior-install/node_modules/@openrig/cli/daemon/assets";
    const saved = { ...file("openrig-start.md"), ownerRoot: oldRoot, absolutePath: `${oldRoot}/guidance/openrig-start.md` };
    const current = { ...saved, ownerRoot: runningBuiltinAssetsRoot(), absolutePath: `${runningBuiltinAssetsRoot()}/guidance/openrig-start.md` };
    const out = await inspectStartupSelection(async () => ({ ok: true, files: [current], guidance: [], actions: [] }), "r", "n", [saved], []);
    expect(out.removed).toEqual([]);
    expect(out.added).toEqual(expect.not.arrayContaining([current.absolutePath]));
  });

  it("keeps a legacy untagged native identity action", async () => {
    const legacy = { ...identity, builtin: undefined, value: "OpenRig session identity:\nlegacy" };
    const out = await refreshStartupSelection({ plan: plan([]), resolvedStartupFiles: [], startupActions: [{ ...legacy, appliesOn: [...identity.appliesOn] }] },
      async () => ({ ok: true, files: [], guidance: [], actions: [] }), "r", "n", []);
    expect(out.startupActions).toEqual([legacy]);
  });

  it("read-only inspection names deselected files", async () => {
    expect(await inspectStartupSelection(async () => ({ ok: true, files: [file("new.md")], guidance: [], actions: [] }), "r", "n", [file("old.md")], []))
      .toEqual({ source: "current", added: ["/spec/new.md"], removed: ["/spec/old.md"], warnings: [] });
  });
});

describe("deselected managed guidance", () => {
  it.each(["written", "edited", "unrecorded", "unreadable", "damaged"])("removes only confirmed writes: %s", mode => {
    const body = mode === "edited" ? "edited by person" : "written by OpenRig";
    const block = mode === "damaged" ? "<!-- BEGIN OpenRig MANAGED BLOCK: old.md -->\nbroken" : managedBlockText("old.md", body);
    const unrelated = managedBlockText("still-selected.md", "keep") + "\nowner text before\n";
    let text = unrelated + block + "\nowner text after";
    const before = text, warnings: string[] = [];
    removeDeselectedGuidance({ exists: () => true, readFile: () => text, writeFile: (_, value) => { text = value; } }, "/seat/AGENTS.md", ["old.md"], {
      get: () => { if (mode === "unreadable") throw Error("store unavailable"); return mode === "unrecorded" ? undefined : managedBlockBodyHash("written by OpenRig"); }, set: () => {},
    }, warnings);
    expect(text).toBe(mode === "written" ? unrelated + "\nowner text after" : before);
    expect(warnings.length).toBe(mode === "written" ? 0 : 1);
  });
});
