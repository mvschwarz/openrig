// OPR.0.4.6.FAC1 — the role-resolution CONTEXT builder: the impure
// half that materializes the pure policy's fact array from the shipped
// rig-scoped inventory projection + the SYNCHRONOUS work-enrichment.
//
// SYNC-ONLY BY CONSTRUCTION (arch Q1 = guard B4): this composes
// `getNodeInventory` (synchronous SQL projection — lifecycle already
// folds session status, restore outcome, and the identity-verdict
// down-rank) with `attachTerminalActivityAndWork` WITHOUT a
// SeatActivityService (so `terminalActive` stays undefined and only the
// sync pending-work map is computed). The ASYNC `attachAgentActivity`
// tmux-probe path is STRUCTURALLY absent — it cannot enter the
// synchronous close+create transaction (planner2's headline finding).
//
// LAZY BY CONSTRUCTION (guard B1): building a context performs ZERO
// reads — the snapshot materializes only when `candidatesForRig()` is
// invoked, which happens exclusively on the tier-3 resolution path
// (AFTER the frontier + absorption guards). Absorbed waiting-replays
// and terminal frontier rejections therefore perform zero
// role-resolution inventory reads; the commit-4 read-spy pins it.
//
// FRESH NAME→ID PER RESOLUTION (arch Q4): the bound rig persists as a
// NAME; each snapshot re-resolves name→id. A vanished rig returns
// null and the caller fails loud (`bound_rig_not_found` class) — WF-5
// catches the failed instance.

import type Database from "better-sqlite3";
import {
  attachTerminalActivityAndWork,
  deriveCanonicalFromEntry,
  getNodeInventory,
} from "./node-inventory.js";
import { selectRoleSeat, type RoleSeatCandidateFacts } from "./workflow-role-resolver.js";

export interface RoleResolutionContext {
  /** The instance's bound rig NAME (never null — an unbound instance
   *  builds no context at all; tier 3 simply does not exist for it). */
  boundRig: string;
  /**
   * Materialize the candidate-facts snapshot for the bound rig, NOW.
   * null = the bound rig no longer resolves by name (vanished mid-run).
   * Reads happen only when this is called (the guard-B1 laziness pin).
   */
  candidatesForRig: () => RoleSeatCandidateFacts[] | null;
}

/** Resolve a rig name to its active rig, or to the newest archived generation when no active rig has that name. */
export function resolveWorkflowRigId(db: Database.Database, rigName: string): string | null {
  const active = db
    .prepare(`SELECT id FROM rigs WHERE name = ? AND archived_at IS NULL ORDER BY created_at LIMIT 1`)
    .get(rigName) as { id: string } | undefined;
  if (active) return active.id;
  const archived = db
    .prepare(`SELECT id FROM rigs WHERE name = ? AND archived_at IS NOT NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`)
    .get(rigName) as { id: string } | undefined;
  return archived?.id ?? null;
}

/**
 * Build the (lazy) resolution context for a bound instance.
 * Returns undefined for unbound instances so call sites can thread
 * `instance.boundRig` straight through:
 *   `roleResolutionContext(db, instance.boundRig)`
 */
export function roleResolutionContext(
  db: Database.Database,
  boundRig: string | null | undefined,
  boundPod?: string | null,
): RoleResolutionContext | undefined {
  if (!boundRig) return undefined;
  return {
    boundRig,
    candidatesForRig: () => {
      const rigId = resolveWorkflowRigId(db, boundRig);
      if (!rigId) return null;
      const entries = attachTerminalActivityAndWork(getNodeInventory(db, rigId), { db });
      return entries.filter((e) => !boundPod || e.podNamespace === boundPod).map((e) => ({
        logicalId: e.logicalId,
        role: e.role,
        nodeKind: e.nodeKind,
        lifecycleState: e.lifecycleState,
        externallyAttached: e.externalAttachment !== undefined,
        runtime: e.runtime,
        pendingWorkCount: e.pendingWorkCount ?? 0,
        coordinate: deriveCanonicalFromEntry(e),
        rawSessionName: e.canonicalSessionName,
      }));
    },
  };
}

/**
 * Resolve `role` on the bound rig, returning null for an evidenced no-match
 * or an unbound/vanished rig. Evidence-read failures propagate: they cannot
 * establish that no eligible agent exists and must not select a human.
 * Each exception item uses a fresh snapshot at its detection moment.
 */
export function tryResolveRoleByCapability(
  ctx: RoleResolutionContext | undefined,
  role: string,
  harness?: string,
): string | null {
  if (!ctx) return null;
  const candidates = ctx.candidatesForRig();
  if (!candidates) return null;
  return selectRoleSeat({ role, harness, candidates }).seat;
}

/**
 * The STRUCTURAL role-coverage probe (arch Q2 / guard B1): does ANY
 * seat on the bound rig declare `role`, at ANY lifecycle state?
 * Existence, not liveness — instantiate hard-fails only on ZERO
 * structural coverage (a typo'd/undeclared role), never on a
 * not-yet-running seat (factory rigs warm up; liveness is that step's
 * own projection-time concern).
 */
export function rigDeclaresRole(
  db: Database.Database,
  boundRig: string,
  role: string,
  boundPod?: string | null,
): boolean {
  const rigId = resolveWorkflowRigId(db, boundRig);
  if (!rigId) return false;
  const row = db
    .prepare(
      `SELECT COUNT(*) as c FROM nodes n
         LEFT JOIN pods p ON p.id = n.pod_id
        WHERE n.rig_id = ? AND n.role = ?
          AND (? IS NULL OR p.namespace = ?)`,
    )
    .get(rigId, role, boundPod ?? null, boundPod ?? null) as { c: number };
  return row.c > 0;
}

/**
 * OPR.0.4.6.FAC3 (FR-5): the structural MEMBER-EXISTS probe — does any
 * member of `rigName` derive the canonical coordinate `sessionRef`?
 *
 * Existence at ANY lifecycle state and ANY node kind (`rigDeclaresRole`'s
 * sibling discipline): a declared-but-not-yet-launched seat, or a
 * terminal member explicitly named as a preferred_target, is a
 * legitimate destination — liveness/kind is projection's business, not
 * this probe's. The compare is the DERIVED canonical coordinate
 * `{pod}-{member}@{rig}` via the same derivation tier-3 candidates use
 * (the FAC-1 Q5 one-string rule — a raw occupant-era session name never
 * participates). Sync SQL only; an unknown rig name returns false (the
 * caller's registered-rig skip runs first, so that case never reaches
 * an advisory here). MAY THROW on a partial-schema DB (the inventory
 * projection reads tables like `snapshots`) — the FR-5 sweep treats a
 * throw as cannot-vouch and skips (advisory-never-throw; VM-caught run-1).
 */
export function rigMemberExists(
  db: Database.Database,
  rigName: string,
  sessionRef: string,
): boolean {
  const rigId = resolveWorkflowRigId(db, rigName);
  if (!rigId) return false;
  return getNodeInventory(db, rigId).some(
    (e) => deriveCanonicalFromEntry(e) === sessionRef,
  );
}
