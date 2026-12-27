// #5231: dropping OpenRig's record of its own paste when a compaction retires it. A cleanup that couldn't resolve the
// seat holds until the seat resolves again, in the transport and in the delivery guard: the retired paste is dropped
// before any later send, follow-up or sweep can use it, and a newer paste keeps its claim.
import { afterEach, expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { SessionTransport } from "../src/domain/session-transport.js";
import { SeatDeliveryGuard } from "../src/domain/seat-delivery-guard.js";
import { ClaudeCompactionEnforcer } from "../src/domain/claude-compaction-enforcer.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
  /** Only the transport's lookup, as when the seat's record reads again while the guard's target still doesn't. */
  const transportLookup = (ok: boolean) => { t.getSessionMeta = ok ? realMeta : () => { throw new Error("database is locked"); }; };
  return { node, transport, t, g, guard, paste, lookups, transportLookup, advance: (ms: number) => { clock += ms; } };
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

/** The enforcer as the cleanup's caller, over this transport: its own cleanup step (the one its poll retries, at the start
 *  of maybeAutoCompact) and its record of cleanups still owed. */
function caller(transport: SessionTransport) {
  const home = mkdtempSync(join(tmpdir(), "leftover-cleanup-")); cleanup.push(() => rmSync(home, { recursive: true, force: true }));
  const settings = { resolveClaudeCompactionPolicy: () => ({ enabled: false, thresholdPercent: 80, preparationRoot: "", preCompactInstruction: "", compactInstruction: "", messageInline: "", messageFilePath: "", postRestoreAuditInstruction: "" }) };
  const e = new ClaudeCompactionEnforcer(settings as never, transport, { openrigHome: home, daemonInstance: "cleanup-test" });
  const inner = e as unknown as { forgetLeftover: (session: string) => void; unforgottenLeftovers: Set<string> };
  vi.spyOn(console, "warn").mockImplementation(() => {});
  return { forget: () => inner.forgetLeftover(seat), owed: () => inner.unforgottenLeftovers.has(seat) };
}

it("a cleanup applied by a recovered lookup, then a newer paste, then the caller's retry: the newer paste keeps its claim in both stores, and the caller's cleanup ends", () => {
  const f = fixture();
  const c = caller(f.transport);
  f.paste("retired notice");
  // 1. The cleanup can't resolve the seat: nothing is dropped yet, and the caller keeps it to retry.
  f.lookups(false);
  c.forget();
  expect(c.owed()).toBe(true);
  expect(f.t.ownLeftovers.get(f.node.id)?.text).toBe("retired notice");
  expect(f.g.leftovers.get(f.node.id)?.text).toBe("retired notice");
  // 2. The lookups recover, and another operation's lookups (a send's seat read, the guard's target) apply the drop.
  f.lookups(true);
  f.advance(1_000);
  expect(f.t.getSessionMeta(seat).nodeId).toBe(f.node.id);
  expect(f.guard.maybeTarget(seat)?.nodeId).toBe(f.node.id);
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
  expect(c.owed()).toBe(true);
  // 3. A later delivery records its own paste, unsubmitted.
  f.advance(1_000);
  f.paste("a newer delivery's own paste");
  // 4. The caller's retry (its next poll): the same cleanup, with its original bound. The newer paste stays OpenRig's.
  f.advance(1_000);
  c.forget();
  const state = () => ({ transportStore: f.t.ownLeftovers.get(f.node.id)?.text ?? null, guardStore: f.g.leftovers.get(f.node.id)?.text ?? null,
    callerStillOwesCleanup: c.owed() });
  expect(state()).toEqual({ transportStore: "a newer delivery's own paste", guardStore: "a newer delivery's own paste", callerStillOwesCleanup: false });
  // Later reads of the seat leave it alone too.
  f.t.getSessionMeta(seat); f.guard.maybeTarget(seat);
  expect(f.t.ownLeftovers.get(f.node.id)?.text).toBe("a newer delivery's own paste");
  expect(f.g.leftovers.get(f.node.id)?.text).toBe("a newer delivery's own paste");
});

it("the same interleaving when only the guard's lookup applied the drop before the retry", () => {
  const f = fixture();
  const c = caller(f.transport);
  f.paste("retired notice");
  f.lookups(false);
  c.forget();
  f.lookups(true);
  f.advance(1_000);
  f.guard.maybeTarget(seat);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
  // The transport's store still holds the retired paste: no transport lookup ran yet.
  expect(f.t.ownLeftovers.get(f.node.id)?.text).toBe("retired notice");
  f.advance(1_000);
  f.paste("a newer delivery's own paste");
  c.forget();
  expect(c.owed()).toBe(false);
  expect(f.t.ownLeftovers.get(f.node.id)?.text).toBe("a newer delivery's own paste");
  expect(f.g.leftovers.get(f.node.id)?.text).toBe("a newer delivery's own paste");
});

it("a second, separate cleanup after the first has ended uses its own bound", () => {
  const f = fixture();
  const c = caller(f.transport);
  f.paste("first notice");
  c.forget();
  expect(c.owed()).toBe(false);
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  f.advance(5_000);
  f.paste("second notice");
  f.advance(1_000);
  c.forget();
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
});

it("the split state: the transport's lookup recovers first; the guard's record stays until the guard resolves, then goes", () => {
  const f = fixture();
  const c = caller(f.transport);
  f.paste("retired notice");
  f.lookups(false);
  c.forget();
  // Only the transport's lookup recovers.
  f.transportLookup(true);
  f.advance(1_000);
  c.forget();
  expect(c.owed()).toBe(false);
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  expect(f.g.leftovers.get(f.node.id)?.text).toBe("retired notice");
  f.lookups(true);
  f.guard.maybeTarget(seat);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
});

it("a second cleanup while the first's guard part still waits for the seat uses its own, later cutoff", () => {
  const f = fixture();
  const c = caller(f.transport);
  f.paste("first notice");
  f.lookups(false);
  c.forget();
  // The transport recovers and ends the first cleanup; the guard still can't resolve the seat.
  f.transportLookup(true);
  f.advance(1_000);
  c.forget();
  expect(c.owed()).toBe(false);
  // A later notice is pasted and retired in turn, while the guard still can't resolve the seat.
  f.advance(5_000);
  f.paste("second notice");
  f.advance(1_000);
  c.forget();
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  // The guard resolves: the second notice, pasted after the first cleanup's cutoff, goes too.
  f.lookups(true);
  f.guard.maybeTarget(seat);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
});

it("a paste recorded in the same millisecond as the cleanup counts as before it: the cutoff includes its own millisecond", () => {
  const f = fixture();
  const c = caller(f.transport);
  f.paste("retired notice");
  f.lookups(false);
  c.forget();
  // No time passes: a paste in the cleanup's own millisecond.
  f.paste("a paste in the same millisecond");
  f.lookups(true);
  c.forget();
  expect(f.t.ownLeftovers.has(f.node.id)).toBe(false);
  expect(f.g.leftovers.has(f.node.id)).toBe(false);
});
