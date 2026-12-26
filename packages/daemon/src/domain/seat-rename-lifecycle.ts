import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { probeShowsNoServer, type TmuxAdapter } from "../adapters/tmux.js";
import { SeatAddressIdentity, seatNodeAtAddress, type SeatIdentityWorkPlan } from "./seat-address-identity.js";
import { hasOtherSeatHistory } from "./session-registry.js";
import { renameAddress, renamedRigSpec, renameSeatDefinition } from "./seat-rename-definition.js";
import { RigRepository } from "./rig-repository.js";
import { PodRepository } from "./pod-repository.js";
import { slackSeatBindingFacts } from "./gateway/slack/seat-identity.js";
import { assertSeatRenameConfigClear } from "./seat-rename-config.js";
import type { SeatDeliveryGuard } from "./seat-delivery-guard.js";
import { finishPendingSeatRenamePaths, previewSeatTopologyMove, type SeatRenamePath } from "./seat-rename-paths.js";

export interface SeatRenameLifecyclePlan {
  version: 1;
  nodeId: string;
  sessionId: string;
  from: string;
  logicalId: string;
  to: string;
  nextSession: string;
  runtime: string;
  definitionCheck: string;
  readiness: { canApply: boolean; message: string };
  moves: SeatRenamePath[];
  work: SeatIdentityWorkPlan;
}
export interface SeatRenameLifecycleResult {
  renameId: string;
  nodeId: string;
  from: string;
  to: string;
  state: "complete";
}
const json = (value: unknown) => JSON.stringify(value);
const digest = (value: unknown) => createHash("sha256").update(json(value)).digest("hex");

/** Stopped-seat metadata mutation. No process is stopped or started here. A committed rename receipt, the definition,
 * work ownership and storage reservation are one transaction; an interrupted caller can retry the exact request. */
export class SeatRenameLifecycle {
  constructor(private readonly db: Database.Database, private readonly identity: SeatAddressIdentity,
    private readonly guard: SeatDeliveryGuard, private readonly tmux: Pick<TmuxAdapter, "probeSession">,
    private readonly folders: { topologyRoot?: () => string; move?: (from: string, to: string) => void;
      configConflicts: (session: string) => string[] }) {}

  async preview(nodeId: string, to: string): Promise<SeatRenameLifecyclePlan> {
    if (this.db.prepare("SELECT 1 FROM seat_renames WHERE node_id=? AND path_moves_pending=1").get(nodeId)) throw new Error("Finish this seat's pending folder move by retrying its rename or starting the seat before another rename");
    const repo = new RigRepository(this.db);
    const node = this.db.prepare("SELECT * FROM nodes WHERE id=?").get(nodeId) as
      { rig_id: string; logical_id: string; runtime: string | null; pod_id: string | null } | undefined;
    if (!node?.runtime || !node.pod_id) throw new Error("rename requires a managed pod-aware seat");
    if (["pi", "omp", "omp-tui"].includes(node.runtime)) throw new Error("Pi and OMP cannot be renamed in this version: their own session files hold absolute paths. No provider session file was changed.");
    const rig = this.db.prepare("SELECT name,archived_at FROM rigs WHERE id=?").get(node.rig_id) as { name: string; archived_at: string | null };
    if (!rig || rig.archived_at) throw new Error("rename requires an active rig");
    const session = this.db.prepare("SELECT * FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1").get(nodeId) as
      { id: string; session_name: string; origin: string; status: string; intentionally_stopped: number; stop_attempt: string | null } | undefined;
    if (!session || session.origin !== "launched") throw new Error("rename requires a managed session, not an adopted process");
    assertSeatRenameConfigClear(session.session_name, this.folders.configConflicts(session.session_name));
    if (seatNodeAtAddress(this.db, session.session_name) !== nodeId) throw new Error("source name no longer denotes this seat alone");
    if (to === node.logical_id) throw new Error("target is already this seat's name");
    const next = renameAddress(to, rig.name);
    if (next.session === session.session_name) throw new Error("target logical name produces the same session address; choose a distinct name");
    const occupied = seatNodeAtAddress(this.db, next.session);
    if ((occupied && occupied !== nodeId) || hasOtherSeatHistory(this.db, next.session, nodeId)) throw new Error("target address conflict");
    if (this.db.prepare("SELECT 1 FROM nodes WHERE rig_id=? AND logical_id=? AND id!=?").get(node.rig_id, to, nodeId)) throw new Error("target logical identity exists");
    const pods = new PodRepository(this.db), sourcePod = pods.getPod(node.pod_id), targetPod = pods.getPodByNamespace(node.rig_id, next.pod);
    if (targetPod && sourcePod && targetPod.id !== sourcePod.id && targetPod.continuityPolicyJson !== sourcePod.continuityPolicyJson) throw new Error("target pod has a different continuity policy; rename would change behavior");
    const recipe = repo.getNodeLaunchRecipe(nodeId);
    if (!recipe?.rigSpec.pods.some(p => p.members.some(m => `${p.id}.${m.id}` === node.logical_id))) throw new Error("rename requires this seat's valid saved launch recipe");
    const declarations = repo.getRigWatchdogs(node.rig_id);
    if ("error" in declarations) throw new Error(`Cannot rename stored watchdog declarations: ${declarations.error}`);
    for (const other of repo.getRig(node.rig_id)!.nodes) {
      const saved = repo.getNodeLaunchRecipe(other.id);
      if (saved) renamedRigSpec(saved.rigSpec, node.logical_id, to);
    }
    const work = this.identity.preview(nodeId);
    if (work.blocked.length) throw new Error("rename has unresolved deliveries");
    // Capture metadata before awaiting observations. Apply compares it again under the lifecycle lease and transaction.
    const definitionCheck = this.definitionCheck(nodeId);
    let readiness: SeatRenameLifecyclePlan["readiness"];
    if (session.status !== "exited" || !session.intentionally_stopped || session.stop_attempt
      || this.db.prepare("SELECT 1 FROM bindings WHERE node_id=? AND (tmux_session IS NOT NULL OR external_session_name IS NOT NULL)").get(nodeId)) {
      readiness = { canApply: false, message: `Stop this seat first with rig seat stop ${session.session_name} --reason 'rename seat', then preview the rename again.` };
    } else {
      const source = await this.tmux.probeSession(session.session_name);
      const target = await this.tmux.probeSession(next.session);
      const absent = (probe: typeof source) => probe.state === "absent" || probeShowsNoServer(probe);
      readiness = !absent(source) ? { canApply: false, message: "The old process is present or its stop cannot be confirmed; nothing renamed." }
        : !absent(target) ? { canApply: false, message: "The target process exists or its absence cannot be confirmed; nothing renamed." }
          : { canApply: true, message: "The seat is intentionally stopped; rename leaves it stopped." };
    }
    const moves = previewSeatTopologyMove(session.session_name, next.session, this.folders.topologyRoot?.());
    return { version: 1, nodeId, sessionId: session.id, from: session.session_name, logicalId: node.logical_id,
      to, nextSession: next.session, runtime: node.runtime, definitionCheck, readiness, moves, work };
  }

  async apply(input: { renameId: string; plan: SeatRenameLifecyclePlan; reason: string; actor: string }): Promise<SeatRenameLifecycleResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.renameId) || !input.reason.trim() || !input.actor.trim()) throw new Error("rename needs a retry id, reason and actor");
    const request = json(input);
    return this.guard.lifecycle([input.plan.nodeId], async () => {
      const prior = this.db.prepare("SELECT request_json,result_json FROM seat_renames WHERE rename_id=?").get(input.renameId) as
        { request_json: string; result_json: string } | undefined;
      if (prior) {
        if (prior.request_json !== request) throw new Error("rename id reused for a different request");
        finishPendingSeatRenamePaths(this.db, input.plan.nodeId, this.folders.move);
        return JSON.parse(prior.result_json) as SeatRenameLifecycleResult;
      }
      const plan = input.plan;
      const observed = await this.preview(plan.nodeId, plan.to);
      if (!observed.readiness.canApply) throw new Error(observed.readiness.message);
      if (json(observed) !== json(plan)) throw new Error("rename preview changed; preview again before applying");
      const result: SeatRenameLifecycleResult = { renameId: input.renameId, nodeId: plan.nodeId, from: plan.from, to: plan.nextSession, state: "complete" };
      this.db.transaction(() => {
        assertSeatRenameConfigClear(plan.from, this.folders.configConflicts(plan.from));
        if (this.definitionCheck(plan.nodeId) !== plan.definitionCheck) throw new Error("seat definition changed during preflight");
        this.identity.carry(plan.work, plan.nextSession, input.renameId,
          () => renameSeatDefinition(this.db, plan.nodeId, plan.to, plan.sessionId));
        this.db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
          VALUES (?,?,?,?,?,?,?,?,?)`).run(input.renameId, plan.nodeId, plan.logicalId, plan.to, plan.from, plan.nextSession, request, json(result), plan.moves.some(path => path.source) ? 1 : 0);
      }).immediate();
      this.guard.rebindLifecycle(plan.nodeId);
      finishPendingSeatRenamePaths(this.db, plan.nodeId, this.folders.move);
      return result;
    });
  }

  private definitionCheck(nodeId: string): string {
    const node = this.db.prepare("SELECT * FROM nodes WHERE id=?").get(nodeId) as { rig_id: string } | undefined;
    if (!node) throw new Error("rename node disappeared");
    const session = this.db.prepare("SELECT * FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1").get(nodeId) as
      { session_name: string } | undefined;
    return digest({ node, slack: slackSeatBindingFacts(this.db, nodeId, session?.session_name ?? ""),
      declarations: new RigRepository(this.db).getRigWatchdogs(node.rig_id),
      session,
      binding: this.db.prepare("SELECT * FROM bindings WHERE node_id=?").get(nodeId),
      network: this.db.prepare(`SELECT id,node_id,local_session,hub_url,hub_seat,connection_id,network_id,state,
        installation_id,participant_name,credential_revision FROM network_bindings WHERE node_id=? ORDER BY id`).all(nodeId),
      recipes: this.db.prepare("SELECT id,launch_recipe_json FROM nodes WHERE rig_id=? ORDER BY id").all(node.rig_id),
      pods: this.db.prepare("SELECT * FROM pods WHERE rig_id=? ORDER BY id").all(node.rig_id),
      edges: this.db.prepare("SELECT * FROM edges WHERE rig_id=? OR target_ref IN (SELECT session_name FROM sessions WHERE node_id=?) ORDER BY id").all(node.rig_id, nodeId) });
  }
}
