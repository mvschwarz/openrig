import type Database from "better-sqlite3";
import { SessionRegistry } from "./session-registry.js";

export interface ContextSampleIdentity {
  sessionId?: string | null;
  sessionName?: string | null;
  occupantGeneration?: string | null;
}
export type ContextSampleOwnership = "current" | "foreign_generation" | "foreign_session" | "unknown";

/** A sample's writer, never its filename or arrival time, ties it to the live occupant.
 * A no-launch adoption keeps that writer. A current writer may change conversations with /clear. */
export function contextSampleOwnership(db: Database.Database, nodeId: string, sample: ContextSampleIdentity,
  expectedGeneration?: string | null, resolveGeneration?: (nodeId: string) => string | null): ContextSampleOwnership {
  try {
    const registry = new SessionRegistry(db);
    const registered = registry.currentOccupantTenure(nodeId)?.generationUuid ?? null;
    const live = resolveGeneration ? resolveGeneration(nodeId) : registered;
    if (expectedGeneration !== undefined && (!expectedGeneration || live !== expectedGeneration)) return "unknown";
    const session = db.prepare("SELECT session_name, resume_token, occupant_tenure_unknown FROM sessions WHERE node_id = ? ORDER BY rowid DESC LIMIT 1")
      .get(nodeId) as { session_name: string; resume_token: string | null; occupant_tenure_unknown: number | null } | undefined;
    if (!session || session.occupant_tenure_unknown === 1) return "unknown";
    if (sample.sessionName && sample.sessionName !== session.session_name) return "foreign_session";
    const recorded = sample.occupantGeneration?.trim();
    if (recorded) {
      if (!live) return "unknown";
      if (recorded === live || (registered === live && registry.isOccupantContinuedByAdoption(nodeId, recorded))) return "current";
      return "foreign_generation";
    }
    const current = session.resume_token?.trim();
    const nativeId = sample.sessionId?.trim();
    if (!current || !nativeId) return "unknown";
    return current === nativeId ? "current" : "foreign_session";
  } catch {
    return "unknown";
  }
}
