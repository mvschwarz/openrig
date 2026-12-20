import { describe, expect, it } from "vitest";
import { noticeStudioMoved, STUDIO_LOCAL_ADDRESS_LINE, STUDIO_MOVED_SUMMARY, studioAddressIsLocal, studioMovedLine } from "../src/domain/operator-guidance-notice.js";
import { EventBus } from "../src/domain/event-bus.js";
import { QueueRepository, type QueueNudgeTransport } from "../src/domain/queue-repository.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

// The exact marker strings are Studio's contract, so the tests spell them out rather than import them.
const STUDIO_MOVED_TAG = "openrig-notice:studio-moved";
const GUIDANCE_CHANGED_TAG = "openrig-notice:guidance-changed";

// When Studio comes up on a different address because its saved one was taken, never move it silently.
// `rig daemon start` prints the line (Studio's notice), and the operator says it to the person once.
describe("Studio moved to another address", () => {
  const line = "Studio has moved to http://127.0.0.1:25000: its old address was taken by something else on this computer. Use the new address from now on.";

  it("is said in these words", () => {
    expect(studioMovedLine("http://127.0.0.1:25000/")).toBe(line);
    expect(studioMovedLine("http://127.0.0.1:25000")).toBe(line);
  });

  it("tells the kernel's operator once, as a row from OpenRig with the queue's durable wake", async () => {
    const rows: Array<Record<string, unknown>> = [];
    const outcome = await noticeStudioMoved({ url: "http://127.0.0.1:25000/", operatorExists: true,
      create: async row => { rows.push(row); return { qitemId: "q-1" }; } });
    expect(outcome).toBe("sent");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ destinationSession: "operator-agent@kernel", summary: STUDIO_MOVED_SUMMARY, wakeTrigger: "openrig" });
    expect(rows[0]!.tags).toEqual([STUDIO_MOVED_TAG]);
    expect(rows[0]!.body).toContain(`"${line}"`);
    expect(rows[0]!.body).toContain("once");
    // The new address is this computer's own: someone reaching Studio from elsewhere couldn't open it.
    expect(rows[0]!.body).toContain(`"${line}" ${STUDIO_LOCAL_ADDRESS_LINE}`);
    expect(rows[0]!.body).toContain("rig ui open --json");
    expect(rows[0]!.body).toContain("never pick the first address by order");
  });

  it("knows a local Studio address from a sign-in door's", () => {
    for (const url of ["http://127.0.0.1:25000/", "http://localhost:25000", "http://[::1]:25000"]) expect(studioAddressIsLocal(url)).toBe(true);
    for (const url of ["https://studio.example.com", "http://100.64.0.7:25000", "not a url"]) expect(studioAddressIsLocal(url)).toBe(false);
  });

  // Studio's Work and Home tell OpenRig's own notices from a person's finished work by a stable tag, which
  // survives a change to the notice's words. The row keeps its recipient and the queue's one durable wake, as before.
  it("stores its own marker with the row, and still reaches the operator by the queue's wake, as index.ts wires it", async () => {
    const db = createAllMigrationsTestDb();
    const sent: Array<{ session: string; text: string }> = [];
    const transport: QueueNudgeTransport = { async send(session: string, text: string) { sent.push({ session, text }); return { ok: true, verified: true }; } };
    const repo = new QueueRepository(db, new EventBus(db), { validateRig: () => true });
    repo.attachOutbox(new OutboxHandler(db));
    try {
      expect(await noticeStudioMoved({ url: "http://127.0.0.1:25000/", operatorExists: true,
        create: (row) => repo.create(row) })).toBe("sent");
      const row = repo.list({ limit: 10 }).find((item) => item.destinationSession === "operator-agent@kernel")!;
      expect(row.sourceSession).toBe("daemon@kernel");
      expect(row.summary).toBe(STUDIO_MOVED_SUMMARY);
      expect(row.tags).toEqual([STUDIO_MOVED_TAG]);
      expect(row.tags).not.toContain(GUIDANCE_CHANGED_TAG);
      repo.attachTransport(transport);
      await repo.drainPendingWakeIntents();
      expect(sent).toHaveLength(1);
      expect(sent[0]!.session).toBe("operator-agent@kernel");
      expect(sent[0]!.text).toContain(STUDIO_MOVED_SUMMARY);
      expect(sent[0]!.text).toContain(row.qitemId);
    } finally { db.close(); }
  });

  it("creates nothing without a kernel operator, and a failed create never throws", async () => {
    const rows: unknown[] = [];
    expect(await noticeStudioMoved({ url: "http://127.0.0.1:25000/", operatorExists: false,
      create: async row => { rows.push(row); return { qitemId: "q-1" }; } })).toBe("skipped");
    expect(rows).toHaveLength(0);
    expect(await noticeStudioMoved({ url: "http://127.0.0.1:25000/", operatorExists: true,
      create: async () => { throw new Error("queue unavailable"); } })).toBe("failed");
  });
});
