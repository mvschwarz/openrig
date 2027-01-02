import { it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createFullTestDb, createTestApp } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";

it("current startup selection uses the native terminal builder without resolving an agent spec", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "terminal-selection-")), db = createFullTestDb();
  try {
    fs.writeFileSync(path.join(root, "notes.md"), "terminal startup");
    const repo = new RigRepository(db), rig = repo.createRig("terminal-selection");
    const node = repo.addNode(rig.id, "dev.impl", { runtime: "terminal", cwd: root });
    const recipe = { version: 1, rigRoot: root, rigSpec: { version: "0.2", name: rig.name, pods: [{ id: "dev", label: "Dev", members: [
      { id: "impl", agentRef: "builtin:terminal", runtime: "terminal", profile: "default", cwd: ".", startup: {
        files: [{ path: "notes.md", deliveryHint: "send_text", required: true, appliesOn: ["fresh_start"] }],
        actions: [{ type: "send_text", value: "terminal action", phase: "after_ready", appliesOn: ["fresh_start"], idempotent: true }],
      } },
    ] }] } };
    db.prepare("UPDATE nodes SET launch_recipe_json=? WHERE id=?").run(JSON.stringify(recipe), node.id);
    const { podInstantiator } = createTestApp(db, { podInstantiatorFsOps: { exists: fs.existsSync, readFile: p => fs.readFileSync(p, "utf8") } });
    const out = await podInstantiator.seatStartupSelection(rig.id, node.id);
    expect(out).toMatchObject({ ok: true, files: expect.arrayContaining([expect.objectContaining({ path: "notes.md", absolutePath: path.join(root, "notes.md") })]),
      guidance: [], actions: [expect.objectContaining({ value: "terminal action" })] });
  } finally { db.close(); fs.rmSync(root, { recursive: true, force: true }); }
});
