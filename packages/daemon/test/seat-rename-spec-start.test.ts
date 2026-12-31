import { afterEach, expect, it, vi } from "vitest";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import type { RigSpec } from "../src/domain/types.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";

const cleanup: Array<() => void> = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

it.each(["pi", "terminal"].flatMap(runtime => [false, true].map(blocked => ({ runtime, blocked }))))(
  "$runtime spec start finishes rename recovery before preparation, blocked=$blocked", async ({ runtime, blocked }) => {
    const db = cloneAllMigrationsTestDb(); cleanup.push(() => db.close());
    const root = mkdtempSync(join(tmpdir(), "rename-spec-start-")); cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const from = join(root, "old"), to = join(root, "new"); mkdirSync(from); writeFileSync(join(from, "RECAP.md"), "retained decisions");
    if (blocked) { mkdirSync(to); writeFileSync(join(to, "RECAP.md"), "newer decisions"); }
    const fsOps = { exists: vi.fn(() => true), readFile: vi.fn(() => 'name: worker\nversion: "1.0.0"\nresources:\n  skills: []\nprofiles:\n  default:\n    uses:\n      skills: []\n') };
    const adapter: RuntimeAdapter = { runtime, listInstalled: async () => [], project: vi.fn(async () => {
      expect(existsSync(from)).toBe(false); expect(readFileSync(join(to, "RECAP.md"), "utf8")).toBe("retained decisions");
      return { projected: [], skipped: [], failed: [] };
    }), deliverStartup: async () => ({ delivered: 0, failed: [] }), launchHarness: vi.fn(async () => ({ ok: true })), checkReady: async () => ({ ready: true }) };
    const tmux = mockTmuxAdapter(); tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
    tmux.deliveryGuard = new SeatDeliveryGuard(db, address => resolveGuardTarget(db, address));
    const f = createTestApp(db, { tmux, adapters: { [runtime]: adapter }, podInstantiatorFsOps: fsOps });
    const rig = f.rigRepo.createRig("spec-move"), pod = new PodRepository(db).createPod(rig.id, "build", "Build");
    const node = f.rigRepo.addNode(rig.id, "build.worker", { runtime, podId: pod.id, cwd: root });
    const member = { id: "worker", agentRef: runtime === "terminal" ? "builtin:terminal" : "local:agent", profile: "default", runtime, model: "provider/model", statuslineThrottle: 5, cwd: root };
    const rigSpec: RigSpec = { version: "0.2", name: rig.name, pods: [{ id: "build", label: "Build", members: [member], edges: [] }], edges: [] };
    const stat = lstatSync(from);
    db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
      VALUES ('spec-recovery',?,'dev.worker','build.worker','dev-worker@spec-move','build-worker@spec-move',?,'{}',1)`).run(node.id,
      JSON.stringify({ plan: { moves: [{ from, to, root, kind: "directory", source: { device: String(stat.dev), inode: String(stat.ino) } }] } }));
    const before = db.prepare("SELECT total_changes() AS n").get();
    const result = await f.podInstantiator.launchBinding({ rigId: rig.id, rigSpec, rigRoot: root, pod: rigSpec.pods[0]!, member, nodeId: node.id, qualifiedId: node.logicalId });
    if (blocked) {
      expect(result).toMatchObject({ status: "failed", code: "seat_path_move_pending", error: expect.stringContaining(to) });
      expect(db.prepare("SELECT total_changes() AS n").get()).toEqual(before);
      expect(fsOps.readFile).not.toHaveBeenCalled(); expect(adapter.project).not.toHaveBeenCalled(); expect(adapter.launchHarness).not.toHaveBeenCalled();
      expect(readFileSync(join(from, "RECAP.md"), "utf8")).toBe("retained decisions");
      expect(readFileSync(join(to, "RECAP.md"), "utf8")).toBe("newer decisions");
    } else {
      expect(result, JSON.stringify(result)).toMatchObject({ status: "launched" });
      expect(existsSync(from)).toBe(false); expect(readFileSync(join(to, "RECAP.md"), "utf8")).toBe("retained decisions");
      expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames").get()).toEqual({ pending: 0 });
    }
  });
