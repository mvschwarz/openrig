// A seat's current workflow packets on the whoami answer (workflow=1), for the post-compaction refocus: each packet on its
// instance's current frontier, with its step, objective, close command and the packet-bound guidance. Nothing is chosen.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type Database from "better-sqlite3";
import { stringify } from "yaml";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { SEAT_PACKET_LIMIT, type SeatWorkflowPackets } from "../src/domain/workflow-seat-packets.js";
import { queueRoutes } from "../src/routes/queue.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const spec = (contextRefs: string[] | null) => `workflow:
  id: guide-flow
  version: 1
${contextRefs ? `  context_refs:\n${contextRefs.map((ref) => `    - ${ref}`).join("\n")}\n` : ""}  entry:
    role: writer
  roles:
    writer:
      preferred_targets:
        - writer@lab
    reader:
      preferred_targets:
        - reader@lab
  steps:
    - id: draft
      actor_role: writer
      objective: Draft the guide from the agreed outline
      allowed_exits:
        - handoff
    - id: review
      actor_role: reader
      objective: Judge the draft against the original promise
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - done
`;

describe("a seat's current workflow packets on the whoami answer", () => {
  let db: Database.Database;
  let queueRepo: QueueRepository;
  let runtime: WorkflowRuntime;
  let root: string;
  let specPath: string;
  let withRuntime = true;

  const app = () => {
    const hono = new Hono();
    hono.use("*", async (c, next) => {
      c.set("queueRepo" as never, queueRepo as never);
      if (withRuntime) c.set("workflowRuntime" as never, runtime as never);
      await next();
    });
    hono.route("/api/queue", queueRoutes());
    return hono;
  };
  const whoami = async (session: string, query = "&workflow=1") =>
    (await (await app().request(`/api/queue/whoami?session=${encodeURIComponent(session)}${query}`)).json()) as {
      workflowPackets?: SeatWorkflowPackets;
    };
  const start = (objective = "ship the guide") => runtime.instantiate({ specPath, rootObjective: objective, createdBySession: "lead@lab" });
  const write = (file: string, value: unknown) => {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : stringify(value));
  };

  beforeEach(() => {
    withRuntime = true;
    db = createAllMigrationsTestDb();
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'lab')").run();
    queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    runtime = new WorkflowRuntime({ exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, eventBus: bus, queueRepo });
    root = mkdtempSync(join(tmpdir(), "seat-packets-"));
    // A project that selects an SDLC: one component owned by each seat, taught in a Markdown catalog.
    const catalog = join(root, "method.md");
    write(catalog, "# Method\n\n## Components\n\n### draft.write\n\nWrite from the outline. Keep the reader's question in view.\n\n### draft.judge\n\nJudge accuracy. Stop at the original promise.\n");
    write(join(root, "project.yaml"), { sdlc: { catalog: { address: `${catalog}#components` },
      components: [{ id: "draft.write", owner: "writer@lab" }, { id: "draft.judge", owner: "reader@lab" }] } });
    write(join(root, "SPEC.md"), "---\nintent: Publish one accurate guide.\n---\n");
    specPath = join(root, "flow.yaml");
    write(specPath, spec([join(root, "project.yaml")]));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("names the one current packet with its step, objective, close command and packet-bound guidance", async () => {
    const started = await start();
    const answer = (await whoami("writer@lab")).workflowPackets!;
    expect(answer).toMatchObject({ omitted: 0, rowsTruncated: false, unknowns: [] });
    expect(answer.packets).toEqual([expect.objectContaining({
      instanceId: started.instance.instanceId, packetId: started.entryQitemId, workflow: "guide-flow@1", queueState: "pending",
      instanceStatus: "active", stepId: "draft", actorRole: "writer", objective: "Draft the guide from the agreed outline",
      continuation: `rig workflow project --instance ${started.instance.instanceId} --current-packet ${started.entryQitemId} --exit <handoff|waiting|done|failed>`,
    })]);
    const guidance = answer.packets[0]!.guidance as { state: string; lines: string[]; expansionCommand: string };
    expect(guidance.state).toBe("selected");
    // The owner match teaches this seat's component, the same lines the packet's wait reminder appends.
    expect(guidance.lines.join("\n")).toContain("Write from the outline");
    expect(guidance.lines.join("\n")).toContain("Publish one accurate guide.");
    expect(guidance.lines).toEqual(runtime.guidance(started.instance.instanceId, { packetId: started.entryQitemId }).lines);
    expect(guidance.expansionCommand).toBe(`rig workflow guidance '${started.instance.instanceId}' --packet '${started.entryQitemId}' --full`);
  });

  it("lists every current packet a seat holds, without choosing one", async () => {
    const first = await start("first guide");
    const second = await start("second guide");
    const answer = (await whoami("writer@lab")).workflowPackets!;
    expect(answer.packets.map((packet) => packet.packetId).sort()).toEqual([first.entryQitemId, second.entryQitemId].sort());
    expect(answer.packets.every((packet) => packet.stepId === "draft" && packet.guidance.state === "selected")).toBe(true);
  });

  it("follows the frontier: after a handoff the packet is the next seat's, at its step", async () => {
    const started = await start();
    await runtime.project({ instanceId: started.instance.instanceId, currentPacketId: started.entryQitemId, exit: "handoff", actorSession: "writer@lab" });
    expect((await whoami("writer@lab")).workflowPackets).toMatchObject({ packets: [], unknowns: [] });
    const reader = (await whoami("reader@lab")).workflowPackets!;
    expect(reader.packets).toEqual([expect.objectContaining({ stepId: "review", actorRole: "reader", objective: "Judge the draft against the original promise" })]);
    expect((reader.packets[0]!.guidance as { lines: string[] }).lines.join("\n")).toContain("Stop at the original promise");
  });

  it("names a row whose instance it can't use, and leaves out a row that is not on its instance's frontier", async () => {
    const started = await start();
    const stray = await queueRepo.create({ sourceSession: "lead@lab", destinationSession: "writer@lab", body: "old note",
      tags: [`instance:${started.instance.instanceId}`], nudge: false });
    const orphan = await queueRepo.create({ sourceSession: "lead@lab", destinationSession: "writer@lab", body: "lost",
      tags: ["instance:wf-missing"], nudge: false });
    const answer = (await whoami("writer@lab")).workflowPackets!;
    expect(answer.packets.map((packet) => packet.packetId)).toEqual([started.entryQitemId]);
    expect(answer.packets.map((packet) => packet.packetId)).not.toContain(stray.qitemId);
    expect(answer.unknowns).toEqual([`${orphan.qitemId} names workflow instance wf-missing, which this daemon does not have`]);
  });

  it("says when no SDLC guidance is selected, and when the guidance can't be read", async () => {
    write(specPath, spec(null));
    const plain = await start();
    expect((await whoami("writer@lab")).workflowPackets!.packets[0]!.guidance.state).toBe("unselected");
    vi.spyOn(runtime, "guidance").mockImplementation(() => { throw new Error("catalog unreadable"); });
    expect((await whoami("writer@lab")).workflowPackets!.packets[0]!.guidance).toEqual({
      state: "unavailable", reason: "catalog unreadable",
      expansionCommand: `rig workflow guidance '${plain.instance.instanceId}' --packet '${plain.entryQitemId}'`,
    });
  });

  it("bounds the list and says how many more there are", async () => {
    for (let index = 0; index <= SEAT_PACKET_LIMIT; index++) await start(`guide ${index}`);
    const answer = (await whoami("writer@lab")).workflowPackets!;
    expect(answer.packets).toHaveLength(SEAT_PACKET_LIMIT);
    expect(answer.omitted).toBe(1);
  });

  it("leaves the default answer unchanged, and says so when the daemon has no workflow runtime", async () => {
    await start();
    expect(await whoami("writer@lab", "")).not.toHaveProperty("workflowPackets");
    expect(await whoami("writer@lab", "&held=1")).not.toHaveProperty("workflowPackets");
    withRuntime = false;
    expect((await whoami("writer@lab")).workflowPackets).toEqual({ packets: [], omitted: 0, rowsTruncated: false,
      unknowns: ["the workflow runtime is not available in this daemon"] });
  });
});
