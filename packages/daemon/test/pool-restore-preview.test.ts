// Whole-rig preview/apply and human CLI contract; native terminals/providers are fixture adapters.
import { describe, it, expect, vi } from "vitest";
import http from "node:http";
import { Command } from "commander";
import { mkdirSync, writeFileSync } from "node:fs";
import { createFullTestDb, createTestApp, mockNativeRuntime } from "./helpers/test-app.js";
import { SeatPoolSlotsRepository } from "../src/domain/seat-pool-slots.js";
import { TerminalAdapter } from "../src/adapters/terminal-adapter.js";
import { upCommand } from "../../cli/src/commands/up.js";
import { restoreCommand } from "../../cli/src/commands/restore.js";
import { DaemonClient } from "../../cli/src/client.js";
import { STATE_FILE, type LifecycleDeps } from "../../cli/src/daemon-lifecycle.js";

vi.mock("../src/domain/kernel-boot.js", async (original) => ({
  ...await original<typeof import("../src/domain/kernel-boot.js")>(),
  defaultProbeRuntimes: async () => ({ claudeCode: "ok", codex: "ok" }),
}));

function fixture(phase: "drained" | "live" | "adding" | "draining" | "removed" | "non-pool") {
  const db = createFullTestDb();
  const live = new Set<string>();
  const native = mockNativeRuntime(() => "terminal");
  native.tmux.hasSession = vi.fn(async name => live.has(name));
  native.tmux.createSession = vi.fn(async name => { live.add(name); return { ok: true }; });
  native.tmux.listSessions = vi.fn(async () => [...live].map(name => ({ name })));
  const setup = createTestApp(db, { ...native, adapters: { terminal: new TerminalAdapter() }, wireRuntimeAdapters: true });
  const rig = setup.rigRepo.createRig("pool-truth", "/tmp");
  const model = setup.rigRepo.addNode(rig.id, "worker", { runtime: "terminal", cwd: "/tmp", restorePolicy: "relaunch_fresh" });
  const agent = setup.rigRepo.addNode(rig.id, "worker-s1", { runtime: "terminal", cwd: "/tmp", restorePolicy: "relaunch_fresh" });
  for (const node of [model, agent]) {
    const session = setup.sessionRegistry.registerSession(node.id, node.logicalId + "@pool-truth");
    setup.sessionRegistry.updateStatus(session.id, "running");
    db.prepare("INSERT INTO node_startup_context (node_id, projection_entries_json, resolved_files_json, startup_actions_json, runtime) VALUES (?, ?, ?, ?, ?)")
      .run(node.id, "[]", "[]", "[]", "terminal");
  }
  setup.snapshotCapture.captureSnapshot(rig.id, "auto-pre-down");
  for (const session of setup.sessionRegistry.getSessionsForRig(rig.id)) setup.sessionRegistry.markIntentionallyStopped(session.id);
  if (phase !== "non-pool") {
    const slots = new SeatPoolSlotsRepository(db);
    const slot = slots.insert({ modelNodeId: model.id, nodeId: agent.id, slotNumber: 1,
      phase: phase === "removed" ? "drained" : phase, at: "2026-12-02T00:00:00Z" });
    if (phase === "removed") db.prepare("DELETE FROM seat_pool_slots WHERE slot_id = ?").run(slot.slotId);
  }
  return { ...setup, db, rig, model, agent };
}

async function request(app: ReturnType<typeof createTestApp>["app"], path: string, body?: object) {
  const response = await app.request(path, body ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : undefined);
  const data = await response.json() as any;
  expect(response.status, JSON.stringify(data)).toBe(200);
  return data;
}

function record(name: string, value: unknown) {
  if (!process.env.OPENRIG_POOL_TRUTH_EVIDENCE) return;
  mkdirSync(process.env.OPENRIG_POOL_TRUTH_EVIDENCE, { recursive: true });
  writeFileSync(process.env.OPENRIG_POOL_TRUTH_EVIDENCE + "/" + name + ".json", JSON.stringify(value, null, 2) + "\n");
}

describe("pooled restore truth", () => {
  it("kept-down restore demand retains pool facts after snapshot selection throws", async () => {
    const f = fixture("drained");
    try {
      f.db.prepare("DELETE FROM node_startup_context WHERE node_id=?").run(f.agent.id);
      vi.spyOn(f.snapshotRepo, "selectRestoreUsable").mockImplementation(() => { throw new Error("snapshot selection read failed"); });
      const result = await request(f.app, "/api/restore-check?rig=pool-truth&noQueue=true&noHooks=true");
      expect(result.verdict).toBe("unknown");
      expect(result.recovery).toMatchObject({ status: "unknown", actions: [] });
      expect(result.checks.filter((entry: any) => entry.check.startsWith("seat.worker-s1@pool-truth.")))
        .toEqual(expect.arrayContaining([expect.objectContaining({ check: "seat.worker-s1@pool-truth.startup-context", status: "yellow" })]));
    } finally { vi.restoreAllMocks(); f.db.close(); }
  });

  it.each(["drained", "live", "adding", "draining", "removed", "non-pool"] as const)("all whole-rig consumers agree with apply: %s", async phase => {
    for (const fresh of [false, true]) {
      const f = fixture(phase);
      try {
        const before = f.db.prepare("SELECT count(*) AS n FROM events").get();
        const options = fresh ? { freshLogicalIds: ["worker-s1"] } : {};
        const views = [
          await request(f.app, "/api/up", { sourceRef: "pool-truth", plan: true, ...options }),
          await request(f.app, "/api/rigs/" + f.rig.id + "/up", { plan: true, ...options }),
          await request(f.app, "/api/rigs/" + f.rig.id + "/launch-plan", options),
          await request(f.app, "/api/rigs/" + f.rig.id + "/status"),
          await request(f.app, "/api/startup/" + f.rig.id),
        ];
        expect(f.db.prepare("SELECT count(*) AS n FROM events").get()).toEqual(before);
        const applied = await request(f.app, "/api/up", { sourceRef: "pool-truth", ...options });
        record(phase + "-" + fresh, { views, applied });
        const kept = phase === "drained";
        expect(applied.keptDown ?? []).toEqual(kept ? [{ nodeId: f.agent.id, logicalId: "worker-s1", reason: "drained pool agent, not started" }] : []);
        expect(applied.nodes.some((node: any) => node.logicalId === "worker-s1")).toBe(!kept);
        for (const view of views) {
          const forecast = (view.nodes ?? view.perSeat ?? view.seats).find((node: any) => node.logicalId === "worker-s1");
          expect(forecast.intendedAction).toBe(kept ? "kept-down" : "fresh-primed");
          expect(forecast.freshRequired).toBe(false);
          if (kept) expect(forecast.reason).toContain("drained pool agent");
        }
      } finally { f.db.close(); }
    }
  });

  it("mixed-rig human up and restore status name the kept-down agent", async () => {
    const f = fixture("drained");
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = Buffer.concat(chunks);
      const response = await f.app.request("http://fixture" + req.url, {
        method: req.method, headers: req.headers as Record<string, string>,
        ...(body.length ? { body } : {}),
      });
      res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const lifecycleDeps = {
      exists: (path: string) => path === STATE_FILE,
      readFile: (path: string) => path === STATE_FILE ? JSON.stringify({ pid: process.pid, port, db: "fixture.sqlite", startedAt: new Date().toISOString() }) : null,
      isProcessAlive: () => true, fetch: async () => ({ ok: true }),
    } as unknown as LifecycleDeps;
    const deps = { lifecycleDeps, clientFactory: () => new DaemonClient("http://127.0.0.1:" + port) };
    const output: string[] = []; const previous = process.exitCode;
    const log = vi.spyOn(console, "log").mockImplementation((...args) => output.push(args.join(" ")));
    const warn = vi.spyOn(console, "warn").mockImplementation((...args) => output.push(args.join(" ")));
    const error = vi.spyOn(console, "error").mockImplementation((...args) => output.push(args.join(" ")));
    try {
      process.exitCode = undefined;
      await new Command().addCommand(upCommand(deps)).parseAsync(["node", "rig", "up", "pool-truth", "--existing"]);
      const up = output.join("\n"); output.length = 0;
      const event = f.db.prepare("SELECT seq FROM events WHERE type = 'restore.started' ORDER BY seq DESC LIMIT 1").get() as { seq: number };
      await new Command().addCommand(restoreCommand(deps)).parseAsync(["node", "rig", "restore", "status", String(event.seq), "--rig", f.rig.id]);
      const status = output.join("\n");
      const receipt = await request(f.app, "/api/rigs/" + f.rig.id + "/restore/status/" + event.seq);
      record("human-journey", { up, status, receipt });
      expect(receipt.unresolvedIntendedSeats).toEqual([]);
      expect(up).toContain("worker-s1: kept down — drained pool agent, not started");
      expect(status).toContain("worker-s1: kept down — drained pool agent, not started");
      expect(up).not.toContain("worker-s1: awaiting-decision");
      expect(status).toContain("unresolved: 0");
    } finally {
      log.mockRestore(); warn.mockRestore(); error.mockRestore(); process.exitCode = previous;
      await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
      f.db.close();
    }
  });
});


describe("pool preflight status parity",()=>{
  it("status carries a real failed pool-read warning with the ordinary forecast",async()=>{
    const f=fixture("non-pool");
    try {
      const before=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      f.db.exec("DROP TABLE seat_pool_slots");
      const status=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      expect(status.perSeat).toEqual(before.perSeat);
      expect(status.warnings?.some((s:string)=>s.includes("seat pool read failed") && s.includes("ordinary seats"))).toBe(true);
    } finally {f.db.close();}
  });

  function missingStartup(f:ReturnType<typeof fixture>,nodeIds:string[]) {
    const snapshot=f.snapshotRepo.getLatestSnapshot(f.rig.id)!;
    for (const nodeId of nodeIds) {
      const missing=[{path:"role.md",ownerRoot:"/tmp",absolutePath:`/tmp/openrig-pool-preflight-missing-${nodeId}/role.md`,required:true}];
      snapshot.data.nodeStartupContext![nodeId]!.resolvedStartupFiles=missing;
      f.db.prepare("UPDATE node_startup_context SET resolved_files_json=? WHERE node_id=?").run(JSON.stringify(missing),nodeId);
    }
    f.db.prepare("UPDATE snapshots SET data=? WHERE id=?").run(JSON.stringify(snapshot.data),snapshot.id);
  }

  it.each(["drained","live","non-pool"] as const)("status and apply agree about a seat startup blocker: %s",async phase=>{
    const f=fixture(phase);
    try {
      const clean=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      expect(clean.status).not.toBe("blocked");
      missingStartup(f,[f.agent.id]);
      const status=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      const check=await request(f.app,"/api/restore-check?rig=pool-truth&noQueue=true&noHooks=true");
      const preflight=check.checks.find((c:any)=>c.check.endsWith(".restore-preconditions"));
      expect(preflight.status).toBe(phase==="drained"?"yellow":"red");
      expect(status.status==="blocked").toBe(phase!=="drained");
      if(phase==="drained") {
        expect(status.perSeat.find((n:any)=>n.logicalId==="worker-s1").intendedAction).toBe("kept-down");
        expect(preflight.evidence).toContain("restore keeps worker-s1 down");
        const applied=await request(f.app,"/api/up",{sourceRef:"pool-truth"});
        expect(applied.rigResult).toBe("fully_restored");
        expect(applied.keptDown).toEqual([{nodeId:f.agent.id,logicalId:"worker-s1",reason:"drained pool agent, not started"}]);
        expect(applied.warnings.some((s:string)=>s.includes("required_startup_file_missing"))).toBe(true);
      }
    } finally {f.db.close();}
  });

  it("a drained seat never hides another seat's startup blocker",async()=>{
    const f=fixture("drained");
    try {
      missingStartup(f,[f.model.id,f.agent.id]);
      const status=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      const check=await request(f.app,"/api/restore-check?rig=pool-truth&noQueue=true&noHooks=true");
      const preflight=check.checks.find((c:any)=>c.check.endsWith(".restore-preconditions"));
      expect(status.status).toBe("blocked");
      expect(preflight.status).toBe("red");
      expect(preflight.evidence).toContain("Required startup file is missing for worker:");
    } finally {f.db.close();}
  });

  function currentState(f:ReturnType<typeof fixture>,kind:"missing"|"old") {
    if(kind==="missing") f.db.prepare("DELETE FROM snapshots WHERE rig_id=?").run(f.rig.id);
    // Current-state rehydrate needs persisted, non-exited work after volatile terminal loss.
    for(const row of f.sessionRegistry.getSessionsForRig(f.rig.id).filter(row=>row.nodeId===f.model.id)) f.sessionRegistry.markSuperseded(row.id);
    const current=f.sessionRegistry.registerSession(f.model.id,"worker@pool-truth");
    f.sessionRegistry.updateStatus(current.id,"running");
  }

  it.each(["missing","old"] as const)("current-state rehydrate keeps drained startup-file errors as caveats: %s snapshot",async kind=>{
    const f=fixture("drained");
    try {
      missingStartup(f,[f.agent.id]);currentState(f,kind);
      const status=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      const check=await request(f.app,"/api/restore-check?rig=pool-truth&noQueue=true&noHooks=true");
      const preflight=check.checks.find((c:any)=>c.check.endsWith(".restore-preconditions"));
      expect(preflight.status).toBe("yellow");
      expect(preflight.evidence).toContain("restore inputs not inspected");
      expect(preflight.evidence).toContain("does not validate that future snapshot");
      expect(status.status).not.toBe("blocked");
      const applied=await request(f.app,"/api/up",{sourceRef:"pool-truth"});
      expect(applied.rigResult).toBe("fully_restored");
      expect(applied.keptDown).toEqual([{nodeId:f.agent.id,logicalId:"worker-s1",reason:"drained pool agent, not started"}]);
    }finally{f.db.close();}
  });

  it.each(["missing","old"] as const)("current-state rehydrate preserves non-pool startup errors: %s snapshot",async kind=>{
    const f=fixture("non-pool");
    try{missingStartup(f,[f.agent.id]);currentState(f,kind);expect((await request(f.app,`/api/rigs/${f.rig.id}/status`)).status).toBe("blocked");}
    finally{f.db.close();}
  });

  it.each(["missing","old"] as const)("current-state rehydrate preserves another seat's errors: %s snapshot",async kind=>{
    const f=fixture("drained");
    try{missingStartup(f,[f.model.id,f.agent.id]);currentState(f,kind);expect((await request(f.app,`/api/rigs/${f.rig.id}/status`)).status).toBe("blocked");}
    finally{f.db.close();}
  });

  it.each(["missing","old"] as const)("current-state failed pool read stays ordinary and names its warning: %s snapshot",async kind=>{
    const f=fixture("drained");
    try{
      missingStartup(f,[f.agent.id]);currentState(f,kind);f.db.exec("DROP TABLE seat_pool_slots");
      const status=await request(f.app,`/api/rigs/${f.rig.id}/status`);
      const check=await request(f.app,"/api/restore-check?rig=pool-truth&noQueue=true&noHooks=true");
      const preflight=check.checks.find((c:any)=>c.check.endsWith(".restore-preconditions"));
      expect(status.status).toBe("blocked");
      expect(status.warnings.some((s:string)=>s.includes("seat pool read failed"))).toBe(true);
      expect(preflight.evidence).toContain("seat pool read failed");
    }finally{f.db.close();}
  });

  it.each(["missing","old"] as const)("current-state rehydrate keeps a genuine eligibility error: %s snapshot",async kind=>{
    const f=fixture("drained");
    try{
      currentState(f,kind);
      f.db.prepare("DELETE FROM node_startup_context WHERE node_id=?").run(f.model.id);
      f.db.prepare("UPDATE nodes SET runtime='claude-code' WHERE id=?").run(f.model.id);
      const check=await request(f.app,"/api/restore-check?rig=pool-truth&noQueue=true&noHooks=true");
      const preflight=check.checks.find((c:any)=>c.check.endsWith(".restore-preconditions"));
      expect(preflight.status).toBe("red");
      expect(preflight.evidence).toContain("current-state rehydrate is not eligible");
    }finally{f.db.close();}
  });

});
