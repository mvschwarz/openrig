import type Database from "better-sqlite3";
import type { Context } from "hono";
import { resolveCurrentSessionAddress } from "../domain/session-registry.js";
import { isHumanSeatSessionRef } from "../domain/session-name.js";
import { fromLocalClient, resolveRecordedIdentity, resolveRecordedProvenance, type ActorWithDeferral, type RecordedProvenance } from "./require-sender-identity.js";
import { OCCUPANT_GENERATION_HEADER } from "./runtime-switch-custody.js";

/**
 * Label only the local, transport-derived writer. The generation names a
 * launch, so configuration changes and concurrent occupants cannot lend
 * their runtime to another writer. The current relay carries no equivalent
 * origin evidence.
 */
export function queueWriterRuntime(c: Context, actorSession: string, provenance: RecordedProvenance,
  db = c.get("db" as never) as Database.Database | undefined): string | undefined {
  if (provenance !== "transport:v1" || isHumanSeatSessionRef(actorSession)) return;
  const generation = c.req.header(OCCUPANT_GENERATION_HEADER);
  if (!generation || !/^[0-9A-Za-z-]{1,64}$/.test(generation) || !fromLocalClient(c)) return;
  if (!db) return;
  try {
    const seat = resolveCurrentSessionAddress(db, actorSession);
    if (!seat) return;
    const runtimes = db.prepare(`
      SELECT from_runtime AS runtime FROM seat_runtime_switches
      WHERE node_id = @nodeId AND predecessor_generation = @generation
      UNION
      SELECT to_runtime FROM seat_runtime_switches
      WHERE node_id = @nodeId AND successor_generation = @generation AND committed_at IS NOT NULL
      UNION
      SELECT o.runtime FROM occupant_tenures t
      JOIN applied_launch_observations o ON o.generation_uuid = t.generation_uuid
      WHERE t.node_id = @nodeId AND t.generation_uuid = @generation
        AND NOT EXISTS (SELECT 1 FROM applied_launch_observation_invalidations i WHERE i.generation_uuid = t.generation_uuid)
    `).all({ nodeId: seat.nodeId, generation }) as { runtime: string }[];
    return runtimes.length === 1 ? runtimes[0]?.runtime || undefined : undefined;
  } catch {
    // Missing launch evidence (including old stores) must never fail a write.
    return undefined;
  }
}

export function resolveQueueWriterIdentity(c: Context, identity: Extract<ActorWithDeferral, { ok: true }>) {
  const recorded = resolveRecordedIdentity(c, identity);
  return { ...recorded, writerRuntime: queueWriterRuntime(c, identity.session, recorded.identityProvenance) };
}

export function resolveQueueWriterProvenance(c: Context, identity: Extract<ActorWithDeferral, { ok: true }>) {
  const identityProvenance = resolveRecordedProvenance(c, identity);
  return { identityProvenance, writerRuntime: queueWriterRuntime(c, identity.session, identityProvenance) };
}
