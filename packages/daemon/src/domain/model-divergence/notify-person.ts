// The model-divergence monitor's person channel: one alert row to the default person per occurrence, as a health finding the
// person must hear about is (health-diagnosis.ts). The row's id comes from the occurrence, so a repeat, or a restart that sees the
// same occurrence, finds the row it made instead of making a second. When it can't tell who the person is, or can't write the
// row, it says why, and the monitor records that as the channel's failure: the observation is kept, and nobody is told the person
// heard.
import type { LoadResult } from "../gateway/human-registry.js";
import { resolveDefaultPerson } from "../gateway/participants.js";
import type { QueueRepository } from "../queue-repository.js";

export type PersonNotice = { ok: true; target: string; qitemId: string } | { ok: false; target: string | null; error: string };

export function personNotifier(deps: {
  loadRegistry: () => LoadResult;
  queue: Pick<QueueRepository, "getById" | "create">;
  /** The default person among the registered ones (participants.ts's rule). Replaceable in tests. */
  defaultPerson?: typeof resolveDefaultPerson;
}): (message: string, occurrenceId: string) => Promise<PersonNotice> {
  const pick = deps.defaultPerson ?? resolveDefaultPerson;
  return async (message, occurrenceId) => {
    let target: string | null = null;
    const qitemId = `qitem-model-divergence-${occurrenceId.slice(0, 32)}`;
    try {
      // The occurrence's row, once made, went to the person it names, whoever the default person is now (a restart after the
      // row committed may meet another): that's who was told.
      const existing = deps.queue.getById(qitemId);
      if (existing) return { ok: true, target: existing.destinationSession, qitemId: existing.qitemId };
      const registry = deps.loadRegistry();
      if (!registry.ok) return { ok: false, target: null, error: registry.noHumans ? "no person is registered" : `the person registry can't be read: ${registry.error}` };
      const chosen = pick(registry.entities);
      if (!chosen.person) return { ok: false, target: null, error: chosen.reason };
      target = chosen.person.address;
      const row = await deps.queue.create({
        qitemId, sourceSession: "model-monitor@system", destinationSession: target, wakeTrigger: "openrig",
        humanAlert: true, body: message, summary: "A seat is running a model other than the one it's pinned to", tags: ["model-divergence"],
      });
      return { ok: true, target, qitemId: row.qitemId };
    } catch (err) {
      return { ok: false, target, error: err instanceof Error ? err.message : String(err) };
    }
  };
}
