// #5231: dropping OpenRig's record of its own paste when a compaction retires it. A cleanup that couldn't resolve the
// seat holds until the seat resolves again, in the transport and in the delivery guard: the retired paste is dropped
// before any later send, follow-up or sweep can use it, and a newer paste keeps its claim.
import { afterEach, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";

const cleanup: Array<() => void> = [];
afterEach(() => { vi.restoreAllMocks(); for (const fn of cleanup.splice(0).reverse()) fn(); });
const seat = "writer@demo";

function fixture() {
  const db = createFullTestDb(); cleanup.push(() => db.close());
  const rigs = new RigRepository(db), sessions = new SessionRegistry(db);
  const node = rigs.addNode(rigs.createRig("demo").id, "writer", { runtime: "claude-code" });
  const session = sessions.registerSession(node.id, seat); sessions.updateStatus(session.id, "running");
  sessions.updateBinding(node.id, { tmuxSession: seat, tmuxPane: "%1" });
  let clock = 1_000_000;
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  let guardResolves = true;
  const guard = new SeatDeliveryGuard(db, () => guardResolves ? { nodeId: node.id, session: seat, pane: "%1", occupant: "gen" } : null);
  const transport = new SessionTransport({ db, rigRepo: rigs, sessionRegistry: sessions, tmuxAdapter: { deliveryGuard: guard } as never, now: () => new Date(clock) });
  const t = transport as unknown as { getSessionMeta: (name: string) => { nodeId: string | null }; ownLeftovers: Map<string, { text: string; pastedAt: number }> };
  const g = guard as unknown as { leftovers: Map<string, { text: string; pastedAt?: number }> };
  const realMeta = t.getSessionMeta;
  const paste = (text: string) => {
    t.ownLeftovers.set(node.id, { occupant: "gen", text, pastedAt: clock } as never);
    g.leftovers.set(node.id, { target: { nodeId: node.id, session: seat, pane: "%1", occupant: "gen" }, humanEpoch: 0, text, collapsedPaste: null, pastedAt: clock } as never);
  };
  const lookups = (ok: boolean) => {
    guardResolves = ok;
    t.getSessionMeta = ok ? realMeta : () => { throw new Error("database is locked"); };
  };
  return { node, transport, t, g, guard, paste, lookups, advance: (ms: number) => { clock += ms; } };
}

it("a cleanup that can't resolve the seat drops the retired paste as soon as the seat resolves again, before anything can use it", () => {
  const f = fixture();
  f.paste("retired notice");
  f.lookups(false);
  expect(f.transport.forgetOwnLeftover(seat)).toBe(false);
  // The lookups recover before the enforcer's next poll. The next read of the seat, by any send, drops the record first.
  f.lookups(true);
  f.advance(1_000);
  expect(f.t.getSessionMeta(seat).nodeId).toBe(f.node.id);
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  // The delivery guard does the same the next time it resolves the seat, before a follow-up or a paste check.
  expect(f.guard.maybeTarget(seat)?.nodeId).toBe(f.node.id);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
});

it("a newer paste recorded before the delayed cleanup completes keeps its claim, in the transport and in the guard", () => {
  const f = fixture();
  f.paste("retired notice");
  f.lookups(false);
  expect(f.transport.forgetOwnLeftover(seat)).toBe(false);
  f.advance(5_000);
  f.lookups(true);
  f.paste("a newer delivery's own paste");
  // The enforcer's retry on its next poll, and every later read of the seat: the newer paste stays OpenRig's.
  expect(f.transport.forgetOwnLeftover(seat)).toBe(true);
  expect(f.t.ownLeftovers.get(f.node.id)?.text).toBe("a newer delivery's own paste");
  f.guard.maybeTarget(seat);
  expect(f.g.leftovers.get(f.node.id)?.text).toBe("a newer delivery's own paste");
});

it("a cleanup that resolves at once drops the paste, as before", () => {
  const f = fixture();
  f.paste("retired notice");
  expect(f.transport.forgetOwnLeftover(seat)).toBe(true);
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
});
