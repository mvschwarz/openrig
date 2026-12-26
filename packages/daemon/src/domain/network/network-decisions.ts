// A network's decisions in this machine's stream. A person who says a decision in their chat ("keep the refund window at 30 days") has it
// recorded on their network as theirs, with who and when. This keeps a copy of each one in the stream, where the decisions skill, the
// digests and Studio's Decisions read decisions: a stream item tagged `decision` whose id is the decision's own id, so a copy is written
// once however many passes or seats read it. The record keeps its network (scope.network, source.network), so a machine on two networks
// never mixes them.
import type { StreamEmitInput } from "../stream-store.js";
import type { NetworkBinding } from "./network-bindings.js";
import type { HubDecision, HubSession } from "./hub-client.js";

/** The stream as this needs it: the idempotent emit (the same streamItemId answers the row already there). */
export interface DecisionStream { emit(input: StreamEmitInput): unknown }

const PAGE = 200;
// The most pages one pass reads (10,000 decisions); the next pass goes on from the cursor.
const MAX_PAGES = 50;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
// The last decision's time each network was read up to, per stream: a daemon's first pass reads them all, which is safe (each write is
// idempotent), and the next reads only newer ones.
const cursors = new WeakMap<DecisionStream, Map<string, string>>();

const text = (v: unknown) => (typeof v === "string" ? v : null);
/** The record as this machine keeps it: only the fields a network decision has. The network's record is the one thing that crosses
 *  into the machine here, so nothing in it may point at the machine's own records, rows, seats or people: no `replaces` (it would mark
 *  a local decision changed), no source row, asker, path or asked-in area (they'd list it on local work or widen its reach), and who
 *  decided keeps their network seat only (a bare id could read as a local person). The chat that wrote it down (askedBy) is kept as
 *  `source.agent`, attribution no reader takes for an asker. */
export function networkRecord(d: HubDecision, networkId: string): Record<string, unknown> {
  const by = (d.decidedBy ?? {}) as { name?: unknown; entityId?: unknown };
  const source = (d.source ?? {}) as { via?: unknown; app?: unknown };
  const entityId = text(by.entityId);
  return {
    schema: d.schema, id: d.id, title: d.title, decision: d.decision, reason: text(d.reason), kind: d.kind,
    decidedBy: { name: text(by.name), ...(entityId && entityId.includes("@") ? { entityId } : {}) },
    // The chat that wrote it down stays as attribution in `source`, where no reader takes it for an asker.
    at: d.at, scope: { network: networkId }, source: { network: networkId, via: text(source.via), app: text(source.app), ...(text(d.askedBy) ? { agent: d.askedBy } : {}) },
    words: text(d.words),
    ...(text(d.until) ? { until: d.until } : {}),
  };
}

/** Copy the network's decisions recorded since the last read into the stream. -> how many it read (written or already there). */
export async function syncNetworkDecisions(stream: DecisionStream, binding: Pick<NetworkBinding, "networkId" | "localSession">,
  hub: Pick<HubSession, "decisions">, live: () => boolean = () => true, log?: (line: string) => void): Promise<number> {
  const networkId = binding.networkId;
  if (!networkId || !hub.decisions) return 0;
  let byNetwork = cursors.get(stream);
  if (!byNetwork) cursors.set(stream, byNetwork = new Map());
  let read = 0;
  for (let since = byNetwork.get(networkId) ?? "", pages = 0; live(); pages++) {
    if (pages === MAX_PAGES) { log?.(`network decisions from ${networkId}: ${MAX_PAGES} pages read this pass; the rest come next pass`); break; }
    const page: HubDecision[] = await hub.decisions(since || undefined);
    for (const decision of page) {
      // A record that names another network isn't this one's to keep (a hub answers only its own; this holds that).
      const scoped = (decision.scope as { network?: unknown } | undefined)?.network;
      if (scoped !== undefined && scoped !== networkId) {
        log?.(`network decision ${decision.id} names another network (${String(scoped)}), not ${networkId}, so it wasn't copied`);
        continue;
      }
      const body = JSON.stringify(networkRecord(decision, networkId));
      const kept = stream.emit({
        streamItemId: decision.id,
        sourceSession: binding.localSession,
        body,
        format: "json",
        hintType: "decision",
        hintTags: ["decision", `network:${networkId}`],
      });
      // The stream keeps the first item with an id. A decision id is unique within its network, so another network's decision from the
      // same minute with the same title could have it already: said, never silently taken as this one.
      const keptBody = (kept as { body?: unknown } | null)?.body;
      if (typeof keptBody === "string" && keptBody !== body) {
        log?.(`network decision ${decision.id} from ${networkId} wasn't copied: the stream already has a different item with that id`);
      }
      read++;
    }
    // The cursor moves only to a later ISO time. A full page that doesn't move it (a hub that ignores since, or answers from the start)
    // would read the same page forever: stop, and say so once.
    const last = page.length ? page[page.length - 1]!.at : "";
    const moved = ISO.test(last) && last > since;
    if (moved) byNetwork.set(networkId, since = last);
    if (page.length < PAGE) break;
    if (!moved) { log?.(`network decisions from ${networkId}: the hub's page didn't move past ${since || "the start"}, so reading stopped this pass`); break; }
  }
  return read;
}
