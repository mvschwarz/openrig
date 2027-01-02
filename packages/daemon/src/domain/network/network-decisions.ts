// A network's decisions in this machine's stream. A person who says a decision in their chat ("keep the refund window at 30 days") has it
// recorded on their network as theirs, with who and when. This keeps a copy of each one in the stream, where the decisions skill, the
// digests and Studio's Decisions read decisions: a stream item tagged `decision` whose id is the decision's own id, so a copy is written
// once however many passes or seats read it. The record keeps its network (scope.network, source.network), so a machine on two networks
// never mixes them.
import { createHash } from "node:crypto";
import { STREAM_BODY_CAP_BYTES, type StreamEmitInput } from "../stream-store.js";
import type { NetworkBinding } from "./network-bindings.js";
import { DECISION_LIMITS, hubDecision, type HubDecision, type HubSession } from "./hub-client.js";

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
    // Trimmed, as Studio keeps them, so shortening never leaves trailing spaces inside the words.
    words: text(d.words)?.trim() ?? null,
    ...(text(d.until) ? { until: d.until } : {}),
  };
}

/** The id a network's decision is kept under when another item already holds its own id: a decision id is unique within its network
 *  only, so another network's decision (or a local record) can have it. -> <id>-n<8 hex of the network id>, still a decision id. */
export function networkDecisionId(id: string, networkId: string): string {
  return `${id}-n${createHash("sha256").update(networkId).digest("hex").slice(0, 8)}`;
}

// The mark that ends shortened words (the same as elsewhere a text is cut for its room), counted inside the fit.
const SHORTENED = " \u2026";

/** The record's body, within what the stream keeps whole (STREAM_BODY_CAP_BYTES): a longer body is cut, no longer JSON, and the stream
 *  keeps the first item with an id, so it would never be written again. Only the person's words are shortened, by whole characters, and
 *  they then end with a visible mark, so no reader shows them as whole; everything a reader needs (schema, id, title, decision, at, scope)
 *  stays. Null when even that doesn't fit. */
function bodyWithin(rec: Record<string, unknown>): { body: string; shortened: boolean } | null {
  const body = JSON.stringify(rec);
  if (Buffer.byteLength(body) <= STREAM_BODY_CAP_BYTES) return { body, shortened: false };
  const words = Array.from(typeof rec.words === "string" ? rec.words : "");
  if (!words.length) return null;
  const withWords = (n: number) => JSON.stringify({ ...rec, words: words.slice(0, n).join("") + SHORTENED });
  // Within the stream's bytes, and within Studio's count of the words (trimmed, in characters as JavaScript counts them): a character
  // cut can be one byte in the words and six in the JSON, so bytes alone can leave words one over.
  const fits = (n: number) => Buffer.byteLength(withWords(n)) <= STREAM_BODY_CAP_BYTES && (words.slice(0, n).join("") + SHORTENED).trim().length <= DECISION_LIMITS.words;
  let lo = 0, hi = words.length - 1;
  // The most whole characters of the words that fit with the mark.
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid; else hi = mid - 1;
  }
  return fits(lo) ? { body: withWords(lo), shortened: true } : null;
}

/** Whether a kept item's body is this network's own copy of this decision (an earlier OpenRig's, or one a person archived): that
 *  decision already read, never a reason to copy it again under the network's id. */
function ownCopy(kept: unknown, decisionId: string, networkId: string): boolean {
  if (typeof kept !== "string") return false;
  let j: { id?: unknown; scope?: { network?: unknown }; source?: { network?: unknown; decision?: unknown } } | null;
  try { j = JSON.parse(kept); } catch { return false; }
  return !!j && (j.scope?.network === networkId || j.source?.network === networkId) && (j.id === decisionId || j.source?.decision === decisionId);
}

/** Copy the network's decisions recorded since the last read into the stream. -> how many it read (written or already there). */
export async function syncNetworkDecisions(stream: DecisionStream, binding: Pick<NetworkBinding, "networkId" | "localSession">,
  hub: Pick<HubSession, "decisions">, live: () => boolean = () => true, log?: (line: string) => void): Promise<number> {
  const networkId = binding.networkId;
  if (!networkId || !hub.decisions) return 0;
  let byNetwork = cursors.get(stream);
  if (!byNetwork) cursors.set(stream, byNetwork = new Map());
  const read = new Set<string>();
  const emit = (id: string, body: string) => (stream.emit({
    streamItemId: id, sourceSession: binding.localSession, body, format: "json", hintType: "decision", hintTags: ["decision", `network:${networkId}`],
  }) as { body?: unknown } | null)?.body;
  for (let since = byNetwork.get(networkId) ?? "", pages = 0; live(); pages++) {
    if (pages === MAX_PAGES) { log?.(`network decisions from ${networkId}: ${MAX_PAGES} pages read this pass; the rest come next pass`); break; }
    const page: unknown[] = await hub.decisions(since || undefined);
    // The binding may have ended, moved or changed its credential while the page was read: nothing from it is written, and the cursor
    // stays, as the connector's work intake does after its own remote read.
    if (!live()) break;
    for (const entry of page) {
      // Only what reads as a decision by Studio's record check; the rest is left out (the page still counts for paging, below).
      const decision = hubDecision(entry);
      if (!decision) continue;
      // A record that names another network isn't this one's to keep (a hub answers only its own; this holds that).
      const scoped = (decision.scope as { network?: unknown } | undefined)?.network;
      if (scoped !== undefined && scoped !== networkId) {
        log?.(`network decision ${decision.id} names another network (${String(scoped)}), not ${networkId}, so it wasn't copied`);
        continue;
      }
      const fit = bodyWithin(networkRecord(decision, networkId));
      if (fit === null) { log?.(`network decision ${decision.id} from ${networkId} wasn't copied: it's longer than the stream keeps whole`); continue; }
      if (fit.shortened) log?.(`network decision ${decision.id} from ${networkId}: the person's words were shortened to fit the stream`);
      // The stream keeps the first item with an id. A decision id is unique within its network only, so another network's decision (or a
      // local record) may hold it already: this one is then kept under its network's own id, where it's found again on every pass. This
      // network's own copy under the id (an earlier OpenRig's, or archived) is the decision already read.
      const kept = emit(decision.id, fit.body);
      if (kept !== fit.body && !ownCopy(kept, decision.id, networkId)) {
        const own = networkDecisionId(decision.id, networkId);
        const rec = networkRecord(decision, networkId);
        const ownFit = bodyWithin({ ...rec, id: own, source: { ...(rec.source as object), decision: decision.id } });
        if (ownFit === null) {
          log?.(`network decision ${decision.id} from ${networkId} wasn't copied: the stream already has a different item with its id, and the copy under this network's id is longer than the stream keeps whole`);
          continue;
        }
        const keptOwn = emit(own, ownFit.body);
        if (keptOwn !== ownFit.body && !ownCopy(keptOwn, decision.id, networkId)) {
          log?.(`network decision ${decision.id} from ${networkId} wasn't copied: the stream already has different items with its id and its network's id`);
          continue;
        }
      }
      read.add(decision.id);
    }
    // The cursor follows what the hub sent, taken or not, and moves only to a later ISO time. On a full page it stops short of the last
    // time, at the latest earlier one, so a decision sharing the last time on the next page is read too (each copy is idempotent).
    const times = page.map((e) => (e as { at?: unknown } | null)?.at).filter((t): t is string => typeof t === "string" && ISO.test(t));
    const last = times.at(-1) ?? "";
    const before = page.length >= PAGE ? times.filter((t) => t < last).at(-1) : undefined;
    const next = before && before > since ? before : last;
    const moved = ISO.test(next) && next > since;
    if (moved) byNetwork.set(networkId, since = next);
    if (page.length < PAGE) break;
    if (!moved) { log?.(`network decisions from ${networkId}: the hub's page didn't move past ${since || "the start"}, so reading stopped this pass`); break; }
  }
  return read.size;
}
