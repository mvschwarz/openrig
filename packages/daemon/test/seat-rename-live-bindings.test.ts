import { afterEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createDaemon } from "../src/startup.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SeatRenameLifecycle } from "../src/domain/seat-rename-lifecycle.js";
import { SeatAddressIdentity } from "../src/domain/seat-address-identity.js";
import { WatchdogJobsRepository } from "../src/domain/watchdog-jobs-repository.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { previewSeatRenameConfiguration } from "../src/domain/seat-rename-config.js";

vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

describe("recorded rename settings in the running daemon", () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

  it.each(["dev-maker@demo", "alex@external", undefined])(
    "pending-start completion uses the current operator setting with env=%s", async override => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), "rename-live-binding-"));
      vi.stubEnv("OPENRIG_HOME", home);
      vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", "dev-maker@demo");
      const settings = new SettingsStore(path.join(home, "config.json")), source = "dev-maker@demo", destination = "build-maker@demo";
      settings.set("workspace.operator_seat_name", source);
      let daemon: Awaited<ReturnType<typeof createDaemon>> | undefined;
      try {
        daemon = await createDaemon({ dbPath: path.join(home, "test.sqlite"), tmuxExec: async () => "",
          cmuxFactory: async () => { throw new Error("no cmux in this fixture"); } });
        vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", undefined);
        const { db, deps } = daemon, rig = deps.rigRepo.createRig("demo");
        const pod = new PodRepository(db).createPod(rig.id, "dev", "Dev");
        const node = deps.rigRepo.addNode(rig.id, "dev.maker", { runtime: "codex", podId: pod.id, cwd: home,
          launchRecipe: { version: 1, rigRoot: home, rigSpec: { version: "1", name: "demo", pods: [{ id: "dev", label: "Dev",
            members: [{ id: "maker", agentRef: "worker", profile: "default", runtime: "codex", cwd: home }], edges: [] }], edges: [] } } });
        const session = deps.sessionRegistry.registerSession(node.id, source);
        deps.sessionRegistry.markIntentionallyStopped(session.id);
        vi.spyOn(deps.tmuxAdapter, "probeSession").mockResolvedValue({ state: "absent" });
        const guard = deps.tmuxAdapter.deliveryGuard!;
        const rename = new SeatRenameLifecycle(db, new SeatAddressIdentity(db, deps.queueRepo, new WatchdogJobsRepository(db)), guard, deps.tmuxAdapter, {
          topologyRoot: () => path.join(home, "topology"),
          configuration: (from, to) => previewSeatRenameConfiguration(from, to, { home, settings }),
          native: { home, transcriptsRoot: path.join(home, "transcripts"), applyConfigMove: () => { throw new Error("interrupt before settings"); } },
        });
        const plan = await rename.preview(node.id, "build.maker");
        expect(plan.moves).toContainEqual(expect.objectContaining({ kind: "setting", key: "workspace.operator_seat_name" }));
        await expect(rename.apply({ renameId: "live-binding", plan, reason: "role", actor: "owner@demo" })).rejects.toThrow("interrupt before settings");
        expect(deps.missionControlReadLayer!.getDefaultOperatorSession()).toBe(source);
        vi.stubEnv("OPENRIG_WORKSPACE_OPERATOR_SEAT_NAME", override);
        await guard.lifecycle([node.id], async () => deps.nodeLauncher.finishPendingSeatRename(node.id));
        expect(settings.resolveOne("workspace.operator_seat_name").value).toBe(override ?? destination);
        expect(deps.missionControlReadLayer!.getDefaultOperatorSession()).toBe(override ?? destination);
        expect(db.prepare("SELECT path_moves_pending AS pending FROM seat_renames WHERE rename_id='live-binding'").get()).toEqual({ pending: 0 });
      } finally {
        daemon?.eventLoopMonitor.stop(); daemon?.contextMonitor.stop(); daemon?.deps.seatActivityService?.stop(); daemon?.db.close();
        fs.rmSync(home, { recursive: true, force: true });
      }
    }, 30_000);

  it("saves a writable native settings mount when its sibling reports EROFS", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "settings-readonly-mount-")), file = path.join(home, "config.json");
    try {
      const settings = new SettingsStore(file);
      settings.set("bundle.services_enabled", "false");
      const open = fs.openSync.bind(fs);
      let injected = false;
      const fault = vi.spyOn(fs, "openSync").mockImplementation((target, flags, mode) => {
        if (String(target).startsWith(`${file}.tmp-`)) { injected = true; throw Object.assign(new Error("read-only filesystem"), { code: "EROFS" }); }
        return open(target, flags, mode);
      });
      try { settings.set("bundle.services_enabled", "true"); } finally { fault.mockRestore(); }
      expect(injected).toBe(true);
      expect(JSON.parse(fs.readFileSync(file, "utf8")).bundle.servicesEnabled).toBe(true);
      expect(fs.readdirSync(home)).toEqual(["config.json"]);
    } finally { fs.rmSync(home, { recursive: true, force: true }); }
  });
});
