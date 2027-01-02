import { it, expect } from "vitest";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";

it.each(["launch-plan", "up"])("rig API %s previews current fresh selection without writing saved inputs", async route => {
  const db = createFullTestDb();
  try {
    const { app, rigRepo, snapshotCapture, sessionRegistry, podInstantiator } = createTestApp(db);
    const rig = rigRepo.createRig("selection-plan");
    const node = rigRepo.addNode(rig.id, "dev", { runtime: "codex", role: "worker", cwd: "/tmp" });
    const session = sessionRegistry.registerSession(node.id, "dev@selection-plan");
    sessionRegistry.updateStatus(session.id, "exited");
    const file = (path: string) => ({ path, absolutePath: `/${path}`, ownerRoot: "/", deliveryHint: "send_text" as const, required: true, appliesOn: ["fresh_start" as const] });
    db.prepare("INSERT INTO node_startup_context(node_id,projection_entries_json,resolved_files_json,startup_actions_json,runtime) VALUES(?,?,?,?,?)")
      .run(node.id, "[]", JSON.stringify([file("old.md")]), "[]", "codex");
    snapshotCapture.captureSnapshot(rig.id, "plan fixture");
    podInstantiator.seatStartupSelection = async () => ({ ok: true, files: [file("new.md")], guidance: [], actions: [] });
    const before = db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(node.id);
    const response = await app.request(`/api/rigs/${rig.id}/${route}`, { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ plan: true, freshLogicalIds: ["dev"] }) });
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    expect(body.nodes[0].startupSelection).toMatchObject({ added: ["/new.md"], removed: ["/old.md"] });
    expect(db.prepare("SELECT * FROM node_startup_context WHERE node_id=?").get(node.id)).toEqual(before);
  } finally { db.close(); }
});
