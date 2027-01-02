import { readClaudePermissionRules, type ClaudePermissionRules } from "./claude-permission-rules.js";
import { readClaudeAutoModeForLaunch, type ClaudeAutoModeChoice } from "./claude-auto-mode.js";
import { readClaudeDeniedMcpServersForLaunch } from "./claude-denied-mcp-servers.js";
import { parseStoredCodexMemberPermissions, type CodexMemberPermissions } from "./codex-member-permissions.js";
import type Database from "better-sqlite3";
import type { NodeBinding } from "./runtime-adapter.js";
import { permissionBindingOverride, type NativePermissionSelection } from "./native-permission-selection.js";
import { builtinLaunchPosture } from "./permission-policy/policy-ref.js";

export interface StoredNativePermissionSelection extends NativePermissionSelection {
  actor: string;
  reason: string;
  updatedAt: string;
}

export type ProvenancedPermissionSelection = NativePermissionSelection & Partial<Pick<StoredNativePermissionSelection, "actor" | "reason">>;

const NEW_TEAM_AUTO_REASON = "Native Auto default for a new Claude team.";

/** Only the default written by creation; an operator's Auto remains an explicit choice. */
export function isNewTeamAutoDefault(selection: { runtime: string; mode: string; actor?: string; reason?: string } | null | undefined): boolean {
  return selection?.runtime === "claude-code" && selection.mode === "auto" && selection.actor === "openrig"
    && selection.reason === NEW_TEAM_AUTO_REASON;
}

export type PermissionModeSource = "explicit" | "member_spec" | "rig_spec" | "kernel_default" | "system_default";

/** A Claude seat on the default with no permission flag (migration 214): Claude's own order decides its mode, a
 *  defaultMode in the person's settings, else Auto where it's available, else Manual. The live mode comes from the
 *  seat's own hooks, not from here. */
export const CLAUDE_DEFAULT_MODE = "claude_default";

export interface ResolvedSeatPermission {
  effectiveMode: string;
  source: PermissionModeSource;
  launchPosture?: "floor" | "full_bypass" | "auto";
  permissionMode?: string;
  fallbackReason?: string;
}

export type LaunchOverrideSelectionFact =
  | { state: "available"; value: { runtime: string; mode: string; actor?: string; reason?: string } | null | undefined }
  | { state: "unavailable"; error: unknown };

export interface LaunchDefaultMetadata {
  rigName: string;
  memberPolicy: string | null;
  rigPolicy: string | null;
  codexProfile: string | null;
  /** The seat was materialized from a spec since migration 214. */
  nativeDefault?: boolean;
}

export interface LaunchOverrideFacts {
  nodeId: string;
  runtime: string;
  selection: LaunchOverrideSelectionFact;
  logicalId?: string | null;
  codexPermissionsJson?: string | null;
  codexEnvelopeReadError?: unknown;
  codexPermissions?: CodexMemberPermissions;
  claudePermissions?: ClaudePermissionRules;
  claudeAutoMode?: ClaudeAutoModeChoice;
  claudeDeniedMcpServers?: import("./claude-denied-mcp-servers.js").ClaudeDeniedMcpServersChoice;
  launchDefaultMetadata?: LaunchDefaultMetadata | null;
  target?: { selection: ProvenancedPermissionSelection | null; codexProfile: string | null };
}

export function validatePersistedPermissionSelection(row: { runtime: string; mode: string }): NativePermissionSelection {
  if ((row.runtime !== "codex" && row.runtime !== "claude-code") || !/^[A-Za-z][A-Za-z0-9_]*$/.test(row.mode)
    || (row.runtime === "codex" && row.mode !== "floor" && row.mode !== "full_bypass")) {
    throw new Error("Invalid persisted native permission selection; launch refused.");
  }
  return { runtime: row.runtime, mode: row.mode };
}

/** Recorded built-ins that keep the team default: both default to allow, and their rules aren't applied at launch, so
 *  recording one mustn't leave a seat stricter than recording nothing. Every other policy keeps its meaning. */
const TEAM_DEFAULT_POLICIES = new Set(["builtin:standard", "builtin:open"]);

function resolveLaunchDefaultFromMetadata(
  runtime: string,
  meta: LaunchDefaultMetadata | null | undefined,
  codexProfileOverride?: string | null,
  seatRules = false,
): "kernel" | "team" | undefined {
  if (runtime !== "claude-code" && runtime !== "codex") return undefined;
  if (!meta || (runtime === "codex" && (codexProfileOverride === undefined ? meta.codexProfile : codexProfileOverride)?.trim())) {
    return undefined;
  }
  // The member's own policy decides over the rig's, whatever it is.
  const policy = meta.memberPolicy ?? meta.rigPolicy;
  if (policy == null) return meta.rigName === "kernel" ? "kernel" : "team";
  // A seat's own native rules may be that policy applied, so they keep their meaning and precedence alone.
  return meta.rigName !== "kernel" && !seatRules && TEAM_DEFAULT_POLICIES.has(policy.trim()) ? "team" : undefined;
}

/** Pure launch-permission decision over already-read facts, shared by NativePermissionStore.launchOverride and batched node inventory. */
export function resolveLaunchOverrideFromFacts(
  facts: LaunchOverrideFacts,
): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault" | "claudePermissions" | "claudeAutoMode" | "claudeDeniedMcpServers" | "codexPermissions" | "claudeNativeDefault" | "automaticPermissionFallback"> {
  const ruleBinding = { ...(facts.claudePermissions === undefined ? {} : { claudePermissions: facts.claudePermissions }),
    ...(facts.claudeAutoMode === undefined ? {} : { claudeAutoMode: facts.claudeAutoMode }),
    ...(facts.claudeDeniedMcpServers === undefined ? {} : { claudeDeniedMcpServers: facts.claudeDeniedMcpServers }) };
  let selection: NativePermissionSelection | null;
  if (facts.target) {
    selection = facts.target.selection;
  } else {
    if (facts.selection.state === "unavailable") {
      throw facts.selection.error;
    }
    selection = facts.selection.value ? validatePersistedPermissionSelection(facts.selection.value) : null;
  }
  // A runtime switch's explicit target mode is a new choice that replaces the envelope: its successor launches with
  // the mode, and its commit clears the envelope. So that launch doesn't read the envelope at all.
  let codexPermissions: CodexMemberPermissions | undefined;
  if (facts.runtime === "codex" && !(facts.target && selection)) {
    if (facts.codexEnvelopeReadError !== undefined) {
      throw new Error(`Seat ${facts.nodeId}: cannot read codex_permissions (${(facts.codexEnvelopeReadError as Error).message}). Repair it with rig seat set-permissions <seat> --codex-permissions <file> --reason <reason>, or choose a mode with --mode, before launching.`);
    }
    codexPermissions = facts.codexPermissions !== undefined
      ? facts.codexPermissions
      : parseStoredCodexMemberPermissions(facts.nodeId, facts.codexPermissionsJson, facts.logicalId);
  }
  if (selection && selection.runtime !== facts.runtime) {
    throw new Error("Seat runtime changed since permission selection; explicitly select again or inherit.");
  }
  // The envelope is this seat's explicit choice, like a mode: no kernel or team default, and the posture decision is
  // replaced by its flags. The setter keeps one of the two; both stored means another writer, so refuse this seat
  // rather than guess which one the person meant.
  if (codexPermissions !== undefined) {
    if (selection) throw new Error(`Seat ${facts.nodeId} records both a Codex permission envelope and the ${selection.mode} mode; launch refused. Choose one with rig seat set-permissions <seat> --codex-permissions <file> or --mode <mode> --reason <reason>.`);
    return { codexPermissions, kernelAuthority: false, teamPermissionDefault: false };
  }
  const recorded = facts.target ? facts.target.selection : facts.selection.state === "available" ? facts.selection.value : undefined;
  const automatic = isNewTeamAutoDefault(recorded);
  const policyOverridesDefault = automatic && (facts.launchDefaultMetadata?.memberPolicy != null
    || facts.launchDefaultMetadata?.rigPolicy != null || facts.claudePermissions !== undefined);
  if (policyOverridesDefault) selection = null;
  const launchDefault = selection
    ? undefined
    : resolveLaunchDefaultFromMetadata(facts.runtime, facts.launchDefaultMetadata, facts.target?.codexProfile, facts.claudePermissions !== undefined);
  // A Claude seat materialized since migration 214, on the kernel or team default with no choice of its
  // own, launches without a permission flag, so Claude's own order decides (claudePostureFlag). An explicit choice, a
  // policy that isn't the team default and every seat created before keep their launch as it was.
  const claudeNative = facts.runtime === "claude-code" && !selection && launchDefault !== undefined
    && facts.launchDefaultMetadata?.nativeDefault === true ? { claudeNativeDefault: true } : {};
  if (launchDefault === "kernel") {
    return { ...ruleBinding, kernelAuthority: true, teamPermissionDefault: false, launchPosture: facts.runtime === "codex" ? "full_bypass" : "floor", ...claudeNative };
  }
  const priorDefault = automatic
    ? resolveLaunchDefaultFromMetadata(facts.runtime, facts.launchDefaultMetadata, undefined, facts.claudePermissions !== undefined)
    : undefined;
  return { ...ruleBinding, kernelAuthority: false, teamPermissionDefault: launchDefault === "team", ...permissionBindingOverride(selection),
    ...(policyOverridesDefault ? { permissionMode: undefined } : {}),
    ...(automatic && !policyOverridesDefault ? { automaticPermissionFallback: { kernelAuthority: priorDefault === "kernel", teamPermissionDefault: priorDefault === "team" } } : {}),
    ...claudeNative };
}

/** Why a seat whose policy asks for auto launches at the floor: only Claude Code has an auto mode. */
export function noAutoModeFallback(runtime: string): string {
  const runtimeName = runtime === "codex" ? "Codex" : runtime === "pi" ? "Pi" : runtime;
  return `${runtimeName} has no auto mode and launches at the floor`;
}

/** The stable node owns the desired setting. Native history and current processes are untouched. */
export class NativePermissionStore {
  constructor(private readonly db: Database.Database) {}

  /** Kernel is the persisted class-of-one rig, never a pane-name or cwd heuristic.
   * Authored policies and named Codex profiles keep their existing meaning. */
  private readLaunchDefaultMetadata(nodeId: string, runtime: string): LaunchDefaultMetadata | undefined {
    if (runtime !== "claude-code" && runtime !== "codex") return undefined;
    try {
      const row = this.db.prepare(`SELECT r.name, n.permission_policy AS member_policy,
        r.permission_policy AS rig_policy, n.codex_config_profile AS profile
        FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`).get(nodeId) as {
          name: string; member_policy: string | null; rig_policy: string | null; profile: string | null;
        } | undefined;
      if (!row) return undefined;
      return {
        rigName: row.name,
        memberPolicy: row.member_policy,
        rigPolicy: row.rig_policy,
        codexProfile: row.profile,
        ...(runtime === "claude-code" && this.readNativeDefault(nodeId) ? { nativeDefault: true } : {}),
      };
    } catch {
      // This optional default must not block otherwise supported launches when
      // its metadata lookup is unavailable. Keep the existing permission path.
      return undefined;
    }
  }

  /** Migration 214's mark; a database without the column has no such seats. */
  private readNativeDefault(nodeId: string): boolean {
    try {
      return (this.db.prepare("SELECT native_permission_default AS mark FROM nodes WHERE id = ?").get(nodeId) as { mark: number | null } | undefined)?.mark === 1;
    } catch {
      return false;
    }
  }

  private launchDefault(nodeId: string, runtime: string, codexProfile?: string | null): "kernel" | "team" | undefined {
    return resolveLaunchDefaultFromMetadata(runtime, this.readLaunchDefaultMetadata(nodeId, runtime), codexProfile);
  }

  /** One decision shared by fresh/continue, legacy restore and same-seat handover. Slice 16's runtime switch passes
   *  `target`: the target runtime's explicit selection (or none, to inherit policy) and its Codex profile, since the
   *  stored ones belong to the runtime being left. A Codex envelope, like Claude rules, stays with the seat and applies
   *  whenever it runs Codex, until an explicit mode replaces it. */
  launchOverride(nodeId: string, runtime: string, target?: { selection: ProvenancedPermissionSelection | null; codexProfile: string | null }): Pick<NodeBinding, "launchPosture" | "permissionMode" | "kernelAuthority" | "teamPermissionDefault" | "claudePermissions" | "claudeAutoMode" | "claudeDeniedMcpServers" | "codexPermissions" | "claudeNativeDefault" | "automaticPermissionFallback"> {
    const claudePermissions = runtime === "claude-code" ? readClaudePermissionRules(this.db, nodeId) : undefined;
    const claudeAutoMode = runtime === "claude-code" ? readClaudeAutoModeForLaunch(this.db, nodeId) : undefined;
    const claudeDeniedMcpServers = runtime === "claude-code" ? readClaudeDeniedMcpServersForLaunch(this.db, nodeId) : undefined;
    let selection: LaunchOverrideSelectionFact;
    if (target) {
      selection = { state: "available", value: target.selection };
    } else {
      try {
        const row = this.db.prepare("SELECT runtime, mode, actor, reason FROM node_permission_selections WHERE node_id = ?").get(nodeId) as {
          runtime: string; mode: string; actor: string; reason: string;
        } | undefined;
        selection = { state: "available", value: row ?? null };
      } catch (error) {
        selection = { state: "unavailable", error };
      }
    }
    let logicalId: string | null | undefined;
    let codexPermissionsJson: string | null | undefined;
    let codexEnvelopeReadError: unknown;
    if (runtime === "codex" && !(target && target.selection)) {
      try {
        const nodeRow = this.db.prepare("SELECT * FROM nodes WHERE id = ?").get(nodeId) as {
          logical_id?: string | null; codex_permissions_json?: string | null;
        } | undefined;
        logicalId = nodeRow?.logical_id;
        codexPermissionsJson = nodeRow?.codex_permissions_json;
      } catch (error) {
        codexEnvelopeReadError = error;
      }
    }
    return resolveLaunchOverrideFromFacts({
      nodeId,
      runtime,
      selection,
      logicalId,
      codexPermissionsJson,
      codexEnvelopeReadError,
      claudePermissions,
      claudeAutoMode,
      claudeDeniedMcpServers,
      launchDefaultMetadata: this.readLaunchDefaultMetadata(nodeId, runtime),
      target,
    });
  }

  /** Record the new-team choice once, at creation, through the existing native
   * selection path. Existing teams, the kernel and authored choices keep their
   * meaning; later Manual selections and restores use the same stored record. */
  recordNewTeamDefault(nodeId: string): string | undefined {
    try {
      const row = this.db.prepare(`SELECT n.runtime, r.name AS rig_name,
        n.permission_policy AS member_policy, r.permission_policy AS rig_policy,
        n.claude_permissions_json AS native_rules
        FROM nodes n JOIN rigs r ON r.id = n.rig_id WHERE n.id = ?`).get(nodeId) as {
          runtime: string; rig_name: string; member_policy: string | null;
          rig_policy: string | null; native_rules: string | null;
        } | undefined;
      if (!row || row.runtime !== "claude-code" || row.rig_name === "kernel"
        || row.member_policy !== null || row.rig_policy !== null || row.native_rules !== null
        || this.read(nodeId)) return;
      this.write(nodeId, { runtime: "claude-code", mode: "auto" }, "openrig",
        NEW_TEAM_AUTO_REASON);
    } catch (error) {
      // This optional default must not roll back creation or overwrite an unreadable choice.
      return `Seat ${nodeId}: native Auto default unavailable (${(error as Error).message}); keeping the existing permission path.`;
    }
  }

  read(nodeId: string): StoredNativePermissionSelection | null {
    const row = this.db.prepare("SELECT * FROM node_permission_selections WHERE node_id = ?").get(nodeId) as {
      runtime: string; mode: string; actor: string; reason: string; updated_at: string;
    } | undefined;
    if (!row) return null;
    const validated = validatePersistedPermissionSelection(row);
    return { ...validated, actor: row.actor, reason: row.reason, updatedAt: row.updated_at };
  }

  write(nodeId: string, selection: NativePermissionSelection | null, actor: string, reason: string): void {
    if (!selection) {
      this.db.prepare("DELETE FROM node_permission_selections WHERE node_id = ?").run(nodeId);
      return;
    }
    this.db.prepare(`INSERT INTO node_permission_selections (node_id, runtime, mode, actor, reason, updated_at)
      VALUES (?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(node_id) DO UPDATE SET runtime=excluded.runtime, mode=excluded.mode,
        actor=excluded.actor, reason=excluded.reason, updated_at=excluded.updated_at`)
      .run(nodeId, selection.runtime, selection.mode, actor, reason);
  }

  resolve(nodeId: string, runtime: string): ResolvedSeatPermission {
    const base = this.resolveBase(nodeId, runtime);
    // A seat on Claude's own mode (resolveLaunchOverrideFromFacts) reads as that, with the same source, rather than as
    // the acceptEdits floor its launch no longer passes.
    if (runtime !== "claude-code" || base.launchPosture !== "floor" || base.permissionMode !== undefined) return base;
    let native = false;
    try { native = this.launchOverride(nodeId, runtime).claudeNativeDefault === true; } catch { /* the launch reports it */ }
    return native ? { ...base, effectiveMode: CLAUDE_DEFAULT_MODE } : base;
  }

  private resolveBase(nodeId: string, runtime: string): ResolvedSeatPermission {
    const omp = runtime === "omp" || runtime === "omp-tui";
    const floorMode = omp ? "always-ask" : runtime === "codex" ? "floor" : "acceptEdits";
    // Level 1: Explicit per-seat selection (records actor + reason, overrides member and rig)
    const explicit = this.read(nodeId);
    if (explicit && explicit.runtime !== runtime) {
      throw new Error("Seat runtime changed since permission selection; explicitly select again or inherit.");
    }
    const automatic = isNewTeamAutoDefault(explicit);
    if (explicit && !automatic) {
      return {
        effectiveMode: explicit.mode,
        source: "explicit",
        ...(explicit.mode === "floor" || explicit.mode === "full_bypass"
          ? { launchPosture: explicit.mode }
          : {}),
        ...(explicit.mode !== "floor" && explicit.mode !== "full_bypass"
          ? { permissionMode: explicit.mode }
          : {}),
      };
    }

    // Query node for member-level policy, resolved posture, and rig_id
    let memberPolicy: string | null = null;
    let nodePosture: string | null = null;
    let rigId: string | null = null;
    let rigPolicy: string | null = null;
    let rigPosture: string | null = null;

    try {
      const nodeRow = this.db.prepare(
        "SELECT permission_policy, policy_launch_posture, rig_id FROM nodes WHERE id = ?"
      ).get(nodeId) as {
        permission_policy?: string | null;
        policy_launch_posture?: string | null;
        rig_id?: string | null;
      } | undefined;

      if (nodeRow) {
        memberPolicy = nodeRow.permission_policy ?? null;
        nodePosture = nodeRow.policy_launch_posture ?? null;
        rigId = nodeRow.rig_id ?? null;
      }

      if (rigId) {
        const rigRow = this.db.prepare(
          "SELECT permission_policy, rig_policy_launch_posture FROM rigs WHERE id = ?"
        ).get(rigId) as {
          permission_policy?: string | null;
          rig_policy_launch_posture?: string | null;
        } | undefined;

        if (rigRow) {
          rigPolicy = rigRow.permission_policy ?? null;
          rigPosture = rigRow.rig_policy_launch_posture ?? null;
        }
      }
    } catch {
      // Table or column might be missing in minimal/legacy test environments
    }

    // Level 2: Member-level declaration in rig.yaml
    // Precedence: member's own declaration must never be silently outranked by a rig-wide default.
    if (memberPolicy !== null) {
      const effectivePosture = nodePosture ?? builtinLaunchPosture(memberPolicy);

      if (effectivePosture === "auto") {
        if (runtime !== "claude-code") {
          return {
            effectiveMode: omp ? "always-ask" : "floor",
            source: "member_spec",
            launchPosture: "floor",
            fallbackReason: noAutoModeFallback(runtime),
          };
        }
        return {
          effectiveMode: "auto",
          source: "member_spec",
          launchPosture: "auto",
          permissionMode: "auto",
        };
      }

      if (effectivePosture === "full_bypass") {
        return {
          effectiveMode: omp ? "yolo" : "full_bypass",
          source: "member_spec",
          launchPosture: "full_bypass",
        };
      }

      // effectivePosture === "floor" (e.g. builtin:locked, none, or custom floor policy)
      return {
        effectiveMode: floorMode,
        source: "member_spec",
        launchPosture: "floor",
      };
    }

    // Kernel's operational default also replaces persisted no-policy floor provenance.
    if (this.launchDefault(nodeId, runtime) === "kernel") {
      return { effectiveMode: runtime === "codex" ? "full_bypass" : "acceptEdits", source: "kernel_default",
        launchPosture: runtime === "codex" ? "full_bypass" : "floor" };
    }

    // Level 3: Rig-level declaration in rig.yaml
    // Applied when the member did not declare its own policy.
    const effectiveRigPosture = rigPosture ?? (
      rigPolicy !== null ? builtinLaunchPosture(rigPolicy)
      : (nodePosture && nodePosture !== "floor" ? nodePosture : null)
    );

    if (rigPolicy !== null || effectiveRigPosture !== null) {
      const posture = effectiveRigPosture ?? "floor";

      if (posture === "auto") {
        if (runtime !== "claude-code") {
          return {
            effectiveMode: omp ? "always-ask" : "floor",
            source: "rig_spec",
            launchPosture: "floor",
            fallbackReason: noAutoModeFallback(runtime),
          };
        }
        return {
          effectiveMode: "auto",
          source: "rig_spec",
          launchPosture: "auto",
          permissionMode: "auto",
        };
      }

      if (posture === "full_bypass") {
        return {
          effectiveMode: omp ? "yolo" : "full_bypass",
          source: "rig_spec",
          launchPosture: "full_bypass",
        };
      }

      // posture === "floor" (e.g. builtin:locked, none)
      return {
        effectiveMode: floorMode,
        source: "rig_spec",
        launchPosture: "floor",
      };
    }

    if (automatic && readClaudePermissionRules(this.db, nodeId) === undefined) {
      return { effectiveMode: "auto", source: "system_default", permissionMode: "auto" };
    }

    // Level 4: System default floor
    return {
      effectiveMode: floorMode,
      source: "system_default",
      launchPosture: "floor",
    };
  }

  apply(binding: NodeBinding, runtime: string): NodeBinding {
    const override = this.launchOverride(binding.nodeId, runtime);
    const effectivePosture = override.launchPosture ?? binding.launchPosture;
    const permissionMode = override.permissionMode ?? (effectivePosture === "auto" && runtime === "claude-code" ? "auto" : undefined);
    return {
      ...binding,
      ...override,
      automaticPermissionFallback: override.automaticPermissionFallback,
      ...(override.kernelAuthority ? { permissionMode: undefined } : {}),
      ...(permissionMode ? { permissionMode } : {}),
    };
  }
}
