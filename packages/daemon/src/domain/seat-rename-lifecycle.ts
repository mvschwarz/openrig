import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { probeShowsNoServer, type TmuxAdapter } from "../adapters/tmux.js";
import { SeatAddressIdentity, seatNodeAtAddress, type SeatIdentityWorkPlan } from "./seat-address-identity.js";
import { hasOtherSeatHistory } from "./session-registry.js";
import { renameAddress, renamedRigSpec, renameSeatDefinition } from "./seat-rename-definition.js";
import { RigRepository } from "./rig-repository.js";
import { PodRepository } from "./pod-repository.js";
import { slackSeatBindingFacts } from "./gateway/slack/seat-identity.js";
import { previewSeatRenameConfiguration, journalSeatRenameConfigMoves, type SeatRenameConfiguration, type SeatRenameConfigMove } from "./seat-rename-config.js";
import type { SeatDeliveryGuard } from "./seat-delivery-guard.js";
import { finishPendingSeatRenamePaths, assertNoPendingSeatPathReuse, previewSeatTopologyMove, previewSeatRenamePaths, isSeatRenamePath, readSeatRenameRecord, type SeatRenameMove } from "./seat-rename-paths.js";
import { assertNoPendingSeatCompaction, previewSeatOwnedFiles } from "./seat-rename-files.js";
import { mcpTokenFilePath, pinGrantSeatIdentities, previewGrantSeatIdentities } from "./mcp-grant-store.js";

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
  moves: SeatRenameMove[];
  configurationBlocked?: string[];
  work: SeatIdentityWorkPlan;
  bindings?: {
    grants: ReturnType<typeof previewGrantSeatIdentities>["grants"];
    network: Array<{ id: string; state: string }>;
    slack: { roots: number; parts: number };
    leftUnchanged: string[];
  };
}
export interface SeatRenameLifecycleResult {
  renameId: string;
  nodeId: string;
  from: string;
  to: string;
  state: "complete";
  moves?: SeatRenameMove[];
}
const json = (value: unknown) => JSON.stringify(value);
const digest = (value: unknown) => createHash("sha256").update(json(value)).digest("hex");

/** Stopped-seat metadata mutation. No process is stopped or started here. A committed rename receipt, the definition,
 * work ownership and storage reservation are one transaction; an interrupted caller can retry the exact request. */
export class SeatRenameLifecycle {
  private readonly grantChecks = new WeakMap<SeatRenameLifecyclePlan, string>();
  constructor(private readonly db: Database.Database, private readonly identity: SeatAddressIdentity,
    private readonly guard: SeatDeliveryGuard, private readonly tmux: Pick<TmuxAdapter, "probeSession">,
    private readonly folders: { topologyRoot?: () => string; move?: (from: string, to: string) => void;
      configuration?: (from: string, to: string) => SeatRenameConfiguration;
      native?: { home: string; transcriptsRoot: string;
        applyConfigMove?: (move: SeatRenameConfigMove, from: string, to: string) => void;
        beforeMove?: (from: string) => void;
        invalidate: (from: string, to: string) => void } }) {}

  async preview(nodeId: string, to: string): Promise<SeatRenameLifecyclePlan> {
    if (this.db.prepare("SELECT 1 FROM seat_renames WHERE node_id=? AND path_moves_pending=1").get(nodeId)) throw new Error("Finish this seat's pending folder move by retrying its rename or starting the seat before another rename");
    const repo = new RigRepository(this.db);
    const node = this.db.prepare("SELECT * FROM nodes WHERE id=?").get(nodeId) as
      { rig_id: string; logical_id: string; runtime: string | null; pod_id: string | null; cwd: string | null } | undefined;
    if (!node?.runtime || !node.pod_id) throw new Error("rename requires a managed pod-aware seat");
    if (["pi", "omp", "omp-tui"].includes(node.runtime)) throw new Error("Pi and OMP cannot be renamed in this version: their own session files hold absolute paths. No provider session file was changed.");
    const rig = this.db.prepare("SELECT name,archived_at FROM rigs WHERE id=?").get(node.rig_id) as { name: string; archived_at: string | null };
    if (!rig || rig.archived_at) throw new Error("rename requires an active rig");
    const session = this.db.prepare("SELECT * FROM sessions WHERE node_id=? ORDER BY id DESC LIMIT 1").get(nodeId) as
      { id: string; session_name: string; origin: string; status: string; intentionally_stopped: number; stop_attempt: string | null } | undefined;
    if (!session || session.origin !== "launched") throw new Error("rename requires a managed session, not an adopted process");
    const ownAddress = renameAddress(node.logical_id, rig.name).session;
    if (session.session_name !== ownAddress) throw new Error(`Seat rename is unsupported in this version: saved session '${session.session_name}' differs from this seat's address '${ownAddress}'.`);
    this.assertInboxClear(ownAddress);
    if (seatNodeAtAddress(this.db, session.session_name) !== nodeId) throw new Error("source name no longer denotes this seat alone");
    if (to === node.logical_id) throw new Error("target is already this seat's name");
    const next = renameAddress(to, rig.name);
    const configuration = this.configuration(session.session_name, next.session);
    assertNoPendingSeatPathReuse(this.db, node.rig_id, to);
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
      readiness = { canApply: false, message: `Stop this seat first with rig seat stop ${session.session_name} --reason 'rename seat', then preview the rename again. After renaming, use rig launch ${rig.name} ${to} to resume the saved conversation under the new name.` };
    } else {
      const source = await this.tmux.probeSession(session.session_name);
      const target = await this.tmux.probeSession(next.session);
      const absent = (probe: typeof source) => probe.state === "absent" || probeShowsNoServer(probe);
      readiness = !absent(source) ? { canApply: false, message: "The old process is present or its stop cannot be confirmed; nothing renamed." }
        : !absent(target) ? { canApply: false, message: "The target process exists or its absence cannot be confirmed; nothing renamed." }
          : { canApply: true, message: "The seat is intentionally stopped; rename leaves it stopped." };
    }
    if (this.db.prepare("SELECT 1 FROM stream_subscriptions WHERE reader_session=?").get(next.session))
      readiness = { canApply: false, message: `The target already has a stream subscription; nothing renamed. Choose another name, or deliberately run rig stream unsubscribe ${next.session}, which drops that reader's read position, then preview again.` };
    if (configuration.blocked.length) readiness = { canApply: false, message: configuration.blocked.join("\n") };
    const moves = [...previewSeatTopologyMove(session.session_name, next.session, this.folders.topologyRoot?.()),
      ...(this.folders.native ? previewSeatOwnedFiles({ home: this.folders.native.home, transcriptsRoot: this.folders.native.transcriptsRoot,
        from: session.session_name, to: next.session, rig: rig.name, cwd: node.cwd }) : []), ...configuration.moves];
    if (this.folders.native) {
      assertNoPendingSeatCompaction({ home: this.folders.native.home, session: session.session_name, conversationId: this.savedClaudeConversation(session.id) });
    }
    let grants: ReturnType<typeof previewGrantSeatIdentities> | undefined;
    if (this.folders.native) {
      try { grants = previewGrantSeatIdentities(mcpTokenFilePath(this.folders.native.home), Object.fromEntries(work.addresses.map(address => [address, nodeId]))); }
      catch { throw new Error("Local MCP token grants cannot be read; inspect them with the native owner tools. Nothing renamed."); }
    }
    const plan: SeatRenameLifecyclePlan = { version: 1, nodeId, sessionId: session.id, from: session.session_name, logicalId: node.logical_id,
      to, nextSession: next.session, runtime: node.runtime, definitionCheck, readiness, moves, work, configurationBlocked: configuration.blocked };
    if (grants) {
      const slack = slackSeatBindingFacts(this.db, nodeId, plan.from);
      this.grantChecks.set(plan, grants.check);
      plan.bindings = { grants: grants.grants,
        network: this.db.prepare("SELECT id,state FROM network_bindings WHERE node_id=? ORDER BY id").all(nodeId) as Array<{ id: string; state: string }>,
        slack: { roots: slack?.roots.length ?? 0, parts: slack?.parts.length ?? 0 },
        leftUnchanged: ["Closed rows and historical source/actor text", "Native provider session files, credentials and authored external paths",
          "Saved specs that name this seat's old address as an escalation target",
          "Returns from other hosts addressed to the released name on this host",
          "Cross-host configuration and external grant services; reconnect them with their native owner tools",
          "Network installation publishes the current local address on its next connector pass; remote credentials are unchanged"] };
    }
    return plan;
  }

  async apply(input: { renameId: string; plan: SeatRenameLifecyclePlan; reason: string; actor: string }): Promise<SeatRenameLifecycleResult> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(input.renameId) || !input.reason.trim() || !input.actor.trim()) throw new Error("rename needs a retry id, reason and actor");
    const request = json(readSeatRenameRecord(json(input)));
    return this.guard.lifecycle([input.plan.nodeId], async () => {
      const prior = this.db.prepare("SELECT request_json,result_json FROM seat_renames WHERE rename_id=?").get(input.renameId) as
        { request_json: string; result_json: string } | undefined;
      if (prior) {
        if (json(readSeatRenameRecord(prior.request_json)) !== request) throw new Error("rename id reused for a different request");
        finishPendingSeatRenamePaths(this.db, input.plan.nodeId, this.folders.move, this.folders.native?.invalidate, this.folders.native?.beforeMove, this.folders.native?.applyConfigMove);
        return readSeatRenameRecord<SeatRenameLifecycleResult>(prior.result_json);
      }
      const plan = input.plan;
      const observed = await this.preview(plan.nodeId, plan.to);
      if (!observed.readiness.canApply) throw new Error(observed.readiness.message);
      if (json(observed) !== json(plan)) throw new Error("rename preview changed; preview again before applying");
      if (this.folders.native && (this.grantChecks.get(plan) === undefined || this.grantChecks.get(plan) !== this.grantChecks.get(observed)))
        throw new Error("Local MCP token grants changed since preview; preview again. Nothing renamed.");
      const result: SeatRenameLifecycleResult = { renameId: input.renameId, nodeId: plan.nodeId, from: plan.from, to: plan.nextSession, state: "complete", moves: plan.moves };
      const commit = () => {
        const native = this.folders.native;
        if (native) {
          const node = this.db.prepare("SELECT n.cwd,r.name FROM nodes n JOIN rigs r ON r.id=n.rig_id WHERE n.id=?").get(plan.nodeId) as { cwd: string | null; name: string };
          previewSeatOwnedFiles({ home: native.home, transcriptsRoot: native.transcriptsRoot, from: plan.from, to: plan.nextSession, rig: node.name, cwd: node.cwd });
          assertNoPendingSeatCompaction({ home: native.home, session: plan.from, conversationId: this.savedClaudeConversation(plan.sessionId) });
        }
        const paths = plan.moves.filter(isSeatRenamePath);
        if (json(previewSeatRenamePaths(paths)) !== json(paths)) throw new Error("Seat files changed since preview; nothing renamed");
        this.identity.carry(plan.work, plan.nextSession, input.renameId, () => {
          renameSeatDefinition(this.db, plan.nodeId, plan.to, plan.sessionId);
          this.db.prepare(`INSERT INTO seat_renames(rename_id,node_id,from_logical_id,to_logical_id,from_session,to_session,request_json,result_json,path_moves_pending)
            VALUES (?,?,?,?,?,?,?,?,?)`).run(input.renameId, plan.nodeId, plan.logicalId, plan.to, plan.from, plan.nextSession,
              json({ ...input, plan: { ...plan, moves: journalSeatRenameConfigMoves(plan.moves) } }), json(result),
              this.folders.native || plan.moves.some(move => !isSeatRenamePath(move) || move.source) ? 1 : 0);
        }, () => {
          this.assertInboxClear(plan.from);
          if (json(this.configuration(plan.from, plan.nextSession)) !== json({ moves: plan.moves.filter(move => !isSeatRenamePath(move)), blocked: plan.configurationBlocked ?? [] }))
            throw new Error("Seat configuration changed since preview; nothing renamed");
          const rig = this.db.prepare("SELECT rig_id FROM nodes WHERE id=?").get(plan.nodeId) as { rig_id: string };
          assertNoPendingSeatPathReuse(this.db, rig.rig_id, plan.to);
          if (this.definitionCheck(plan.nodeId) !== plan.definitionCheck) throw new Error("seat definition changed during preflight");
        });
        this.guard.rebindLifecycle(plan.nodeId);
        // Native invalidation may persist its final history record. Do that while its old folder still exists;
        // otherwise it could recreate the old folder after the move. No live holder can reuse the name yet.
        finishPendingSeatRenamePaths(this.db, plan.nodeId, this.folders.move, this.folders.native?.invalidate, this.folders.native?.beforeMove, this.folders.native?.applyConfigMove);
      };
      if (this.folders.native) {
        let enteredCommit = false;
        try {
          await pinGrantSeatIdentities(mcpTokenFilePath(this.folders.native.home),
            Object.fromEntries(plan.work.addresses.map(address => [address, plan.nodeId])), this.grantChecks.get(plan),
            () => { enteredCommit = true; commit(); });
        } catch (error) {
          if (!enteredCommit) throw new Error("Local MCP token grants changed, are unreadable or their writer lock is held; preview again after inspecting them with the native owner tools. Nothing renamed.");
          throw error;
        }
      } else commit();
      return result;
    });
  }

  private configuration(from: string, to: string): SeatRenameConfiguration {
    return this.folders.configuration?.(from, to) ?? (this.folders.native
      ? previewSeatRenameConfiguration(from, to, { home: this.folders.native.home }) : { moves: [], blocked: [] });
  }

  /** A lost answer is recovered by its recorded identity, even after another seat takes the old spelling. */
  async retry(input: { renameId: string; source: string; to: string; reason: string; actor: string }): Promise<SeatRenameLifecycleResult | null> {
    const row = this.db.prepare("SELECT request_json FROM seat_renames WHERE rename_id=?").get(input.renameId) as { request_json: string } | undefined;
    if (!row) return null;
    const request = readSeatRenameRecord<Parameters<SeatRenameLifecycle["apply"]>[0]>(row.request_json);
    if (!matchesSeatRenameRequest(request, input)) throw new Error("rename id reused for a different request");
    return this.apply(request);
  }

  private assertInboxClear(session: string): void {
    if (this.db.prepare("SELECT 1 FROM inbox_entries WHERE destination_session=? AND state='pending' LIMIT 1").get(session)) {
      throw new Error(`Absorb or deny pending inbox drops for ${session} before renaming this seat; their destination is not identity-bound.`);
    }
  }

  private savedClaudeConversation(sessionId: string): string | null {
    // Hook-recorded resume rotations update this token; the launch's older token is not the conversation a start resumes.
    const row = this.db.prepare("SELECT resume_type,resume_token FROM sessions WHERE id=?").get(sessionId) as
      { resume_type: string | null; resume_token: string | null } | undefined;
    return row?.resume_type === "claude_id" ? row.resume_token?.trim() || null : null;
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

/** Retry names the recorded seat, including the rig-qualified logical spelling accepted on first resolution. */
export function matchesSeatRenameRequest(request: Parameters<SeatRenameLifecycle["apply"]>[0],
  input: { source: string; to: string; reason: string; actor: string }): boolean {
  const rig = request.plan.from.split("@")[1];
  return [request.plan.nodeId, request.plan.from, request.plan.logicalId, `${request.plan.logicalId}@${rig}`].includes(input.source)
    && request.plan.to === input.to && request.reason === input.reason && request.actor === input.actor;
}
