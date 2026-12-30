import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { CLAUDE_DEFAULT_MODE, NativePermissionStore } from "../src/domain/native-permission-store.js";
import { claudePostureFlag } from "../src/adapters/yolo-mode.js";
import { observeClaudePermission } from "../src/domain/permission-drift.js";
import { planPermissionAccount } from "../src/domain/permission-account.js";
import type { NodeBinding } from "../src/domain/runtime-adapter.js";

// A new self-hosted Claude seat with no explicit permission choice starts in Claude
// Code's own mode (Auto where it's available), without a launcher flag that would defeat the person's settings.
const dbs: ReturnType<typeof createFullTestDb>[] = [];
afterEach(() => { for (const db of dbs.splice(0)) db.close(); vi.unstubAllEnvs(); });

function seat(opts: { rig?: string; runtime?: string; created?: "materialized" | "before" } = {}) {
  vi.stubEnv("OPENRIG_YOLO", "0");
  const db = createFullTestDb(); dbs.push(db);
  const repo = new RigRepository(db), rig = repo.createRig(opts.rig ?? "starter");
  const node = repo.addNode(rig.id, "dev.build", { runtime: opts.runtime ?? "claude-code", cwd: "/inert/project",
    ...(opts.created === "before" ? {} : { nativePermissionDefault: true }) });
  const binding = { id: "binding", nodeId: node.id, cwd: "/inert/project", launchPosture: "floor" } as NodeBinding;
  return { db, repo, rig, node, store: new NativePermissionStore(db), binding };
}

describe("a new self-hosted Claude seat starts in Claude's own mode", () => {
  it("launches with no permission flag; a chosen mode, a policy's auto and the full bypass still decide first", () => {
    expect(claudePostureFlag({}, "floor", undefined, true)).toBe("");
    expect(claudePostureFlag({}, undefined, undefined, true)).toBe("");
    expect(claudePostureFlag({}, "floor")).toBe("--permission-mode acceptEdits");
    expect(claudePostureFlag({}, "floor", "default", true)).toBe("--permission-mode default");
    expect(claudePostureFlag({}, "auto", undefined, true)).toBe("--permission-mode auto");
    expect(claudePostureFlag({}, "full_bypass", undefined, true)).toBe("--dangerously-skip-permissions");
    expect(claudePostureFlag({ OPENRIG_YOLO: "1" }, undefined, undefined, true)).toBe("--dangerously-skip-permissions");
    expect(observeClaudePermission("")).toMatchObject({ state: "unknown", value: null, reason: "claude_own_mode" });
  });

  it.each(["starter", "kernel"])("a seat materialized in %s with no choice of its own is on Claude's own mode", rigName => {
    const { store, node, binding } = seat({ rig: rigName });
    const applied = store.apply(binding, "claude-code");
    expect(applied).toMatchObject({ claudeNativeDefault: true, launchPosture: "floor" });
    expect(applied.permissionMode).toBeUndefined();
    expect(claudePostureFlag({}, applied.launchPosture, applied.permissionMode, applied.claudeNativeDefault)).toBe("");
    expect(store.resolve(node.id, "claude-code")).toMatchObject({ effectiveMode: CLAUDE_DEFAULT_MODE, launchPosture: "floor" });
  });

  it.each(["starter", "kernel"])("a seat created before in %s keeps the acceptEdits floor on resume and upgrade", rigName => {
    const { store, node, binding } = seat({ rig: rigName, created: "before" });
    const applied = store.apply(binding, "claude-code");
    expect(applied.claudeNativeDefault).toBeUndefined();
    expect(claudePostureFlag({}, applied.launchPosture, applied.permissionMode, applied.claudeNativeDefault)).toBe("--permission-mode acceptEdits");
    expect(store.resolve(node.id, "claude-code").effectiveMode).toBe("acceptEdits");
  });

  it("an explicit Manual choice, a policy other than the team default and another runtime keep their launch", () => {
    const manual = seat();
    manual.store.write(manual.node.id, { runtime: "claude-code", mode: "default" }, "person", "use Manual mode");
    const chosen = manual.store.apply(manual.binding, "claude-code");
    expect(chosen).toMatchObject({ permissionMode: "default" });
    expect(chosen.claudeNativeDefault).toBeUndefined();
    expect(manual.store.resolve(manual.node.id, "claude-code")).toMatchObject({ effectiveMode: "default", source: "explicit" });

    const locked = seat();
    locked.repo.setNodePermissionPolicy(locked.node.id, "builtin:locked");
    expect(locked.store.apply(locked.binding, "claude-code").claudeNativeDefault).toBeUndefined();
    expect(locked.store.resolve(locked.node.id, "claude-code").effectiveMode).toBe("acceptEdits");

    const auto = seat();
    auto.repo.setRigPermissionPolicy(auto.rig.id, "builtin:auto");
    expect(auto.store.apply(auto.binding, "claude-code").claudeNativeDefault).toBeUndefined();
    expect(auto.store.resolve(auto.node.id, "claude-code")).toMatchObject({ effectiveMode: "auto", permissionMode: "auto" });

    const codex = seat({ runtime: "codex" });
    expect(codex.store.apply(codex.binding, "codex").claudeNativeDefault).toBeUndefined();
  });

  it("a recorded team-default policy keeps Claude's own mode, and clearing a choice returns to it", () => {
    const standard = seat();
    standard.repo.setRigPermissionPolicy(standard.rig.id, "builtin:standard");
    expect(standard.store.apply(standard.binding, "claude-code")).toMatchObject({ claudeNativeDefault: true, teamPermissionDefault: true });

    const cleared = seat();
    cleared.store.write(cleared.node.id, { runtime: "claude-code", mode: "default" }, "person", "use Manual mode");
    cleared.store.write(cleared.node.id, null, "person", "inherit");
    expect(cleared.store.apply(cleared.binding, "claude-code")).toMatchObject({ claudeNativeDefault: true });
  });

  it("rig seat status's plan says Claude chooses the mode, with the team's allowances still added", () => {
    const { db, node } = seat();
    const plan = planPermissionAccount(db, node.id, "dev-build@starter", "claude-code", {});
    expect(plan.nativeArgument).toBe("");
    expect(plan.summary).toContain("no permission flag, so Claude chooses its mode");
    expect(plan.openRigAdds.claudeAllow.length).toBeGreaterThan(0);
  });
});
