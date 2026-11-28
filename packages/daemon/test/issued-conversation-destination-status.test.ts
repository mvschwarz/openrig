// An address OpenRig issued to a person's own conversation (queue create --return-route auto) is right, and that
// conversation reads its queue. The destination status a create, handoff or send prints says so, in the resolver's words,
// instead of "No live seat by this name", which a seat once believed and stopped asking the person through the queue.
// The whole daemon in-process, with its real routes and SQLite; no tmux server.
import { describe, expect, it, vi } from "vitest";
import { createDaemon } from "../src/startup.js";
import { issuedConversationTeaching } from "../src/domain/gateway/destination-resolver.js";

describe("a person's issued conversation address in destination status", () => {
  it("reads as their conversation for a create, a direct send and the advisory itself; an unknown seat still warns", async () => {
    const daemon = await createDaemon({ cmuxFactory: async () => { throw Object.assign(new Error("no socket"), { code: "ENOENT" }); }, tmuxExec: async () => "" });
    const { app, deps } = daemon;
    const post = (path: string, body: Record<string, unknown>, sender?: string) => app.request(path, {
      method: "POST", headers: { "content-type": "application/json", ...(sender ? { "x-openrig-session": sender } : {}) },
      body: JSON.stringify(body),
    });
    try {
      // A locally known rig, as on the walk: an unmatched seat there gets the "No live seat" warning.
      deps.rigRepo.createRig("kernel");
      const goalRes = await post("/api/queue/create", { destinationSession: "operator-agent@kernel", body: "Goal: add word counts",
        summary: "the goal", nudge: false, returnRoute: "auto" });
      expect(goalRes.status).toBe(201);
      const issued = ((await goalRes.json()) as { returnRoute: string }).returnRoute;
      expect(issued).toMatch(/^conversation-[0-9a-f]{12}@kernel$/);

      // The operator asks the person through the queue, as its guidance says.
      const ask = await post("/api/queue/create", { destinationSession: issued, body: "Which starter should I launch?",
        summary: "a question", nudge: false }, "operator-agent@kernel");
      const asked = await ask.json() as { destinationSession: string; advisories?: Array<Record<string, unknown>> };
      expect(asked.destinationSession).toBe(issued);
      expect(asked.advisories).toEqual([{ code: "destination_status", status: "conversation", destinationSession: issued,
        availableDestinations: [], message: `${issuedConversationTeaching(issued)} A direct send can't reach a conversation; send work there as a queue item.` }]);
      expect(JSON.stringify(asked)).not.toContain("No live seat");

      // A direct send is recorded in the sender's outbox, not delivered, and says why with the same status. The recorded
      // success, not the 503 a failed record write gives, which also reads sent: false.
      const sent = await post("/api/transport/send", { session: issued, text: "hello" }, "operator-agent@kernel");
      expect(sent.status).toBe(200);
      const sendBody = await sent.json() as { outcome?: string; sent: boolean; persisted?: boolean; outboxIds?: string[];
        destinationStatus?: { status?: string; message?: string } };
      expect(sendBody).toMatchObject({ outcome: "recorded", sent: false, persisted: true });
      expect(sendBody.outboxIds).toHaveLength(1);
      expect(deps.outboxHandler.getById(sendBody.outboxIds![0]!)).toMatchObject({ senderSession: "operator-agent@kernel",
        destinationSession: issued, body: "hello", deliveryState: "failed" });
      expect(sendBody.destinationStatus).toMatchObject({ status: "conversation" });
      expect(sendBody.destinationStatus?.message).not.toContain("No live seat");

      // An unknown seat in the same rig still warns, unchanged.
      expect(deps.queueRepo.destinationAdvisory("nobody@kernel")).toMatchObject({ code: "unmatched_destination_seat", status: "missing" });
      expect(deps.queueRepo.destinationAdvisory("nobody@kernel")?.message).toContain("No live seat by this name: 'nobody@kernel'");
    } finally {
      vi.restoreAllMocks(); daemon.eventLoopMonitor.stop(); daemon.contextMonitor.stop();
      deps.seatActivityService?.stop(); daemon.db.close();
    }
  });
});
