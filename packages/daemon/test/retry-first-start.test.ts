import { afterEach, describe, expect, it, vi } from "vitest";
import { createFullTestDb, createTestApp, mockTmuxAdapter } from "./helpers/test-app.js";
import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import fs from "node:fs";
import nodePath from "node:path";
import os from "node:os";
import { seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { seatLaunchAdditions } from "../src/domain/seat-launch-additions.js";
import { resolveAgentRef } from "../src/domain/agent-resolver.js";

const root = "/fixture/first-start";
const skillIds = ["development-team", "systematic-debugging", "test-driven-development", "verification-before-completion"];
const member = { id: "pi", agent_ref: "local:agent", profile: "default", runtime: "pi", model: "provider/model", cwd: root };
const closers: Array<() => void> = [];
afterEach(() => { for (const close of closers.splice(0)) close(); });

async function failedAdd(memberOverrides?: Record<string, unknown>) {
  const db = createFullTestDb();
  closers.push(() => db.close());
  const effectiveMember = { ...member, ...memberOverrides };
  const files: Record<string, string> = {
    [root]: "",
    [`${root}/agent/agent.yaml`]: `name: implementer\nversion: "1.0.0"\nresources:\n  skills:\n${skillIds.map(id => `    - id: ${id}\n      path: skills/${id}`).join("\n")}\nprofiles:\n  default:\n    uses:\n      skills: [${skillIds.join(", ")}]\nstartup:\n  files:\n    - path: role.md\n      required: true\n      delivery_hint: send_text\n`,
    [`${root}/agent/role.md`]: "Read the role and preserve the existing seat.",
    ...Object.fromEntries(skillIds.flatMap(id => [[`${root}/agent/skills/${id}`, ""], [`${root}/agent/skills/${id}/SKILL.md`, `# ${id}`]])),
  };
  let projectionBlocked = true;
  const adapter: RuntimeAdapter = {
    runtime: "pi",
    listInstalled: vi.fn(async () => []),
    project: vi.fn(async () => ({ projected: [], skipped: [], failed: projectionBlocked ? skillIds.map(effectiveId => ({ effectiveId, error: "EACCES: projection ancestor" })) : [] })),
    deliverStartup: vi.fn(async () => ({ delivered: 1, failed: [] })),
    checkReady: vi.fn(async () => ({ ready: true })),
    launchHarness: vi.fn(async () => ({ ok: true })),
  };
  const tmux = mockTmuxAdapter();
  const setup = createTestApp(db, {
    tmux, adapters: { pi: adapter },
    podInstantiatorFsOps: { exists: path => path in files, readFile: path => { if (!(path in files)) throw new Error(`Missing ${path}`); return files[path]!; } },
  });
  const rig = setup.rigRepo.createRig("first-start");
  const seeded = await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "dev", label: "Dev", members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }], edges: [] } });
  expect(seeded.ok).toBe(true);
  const added = await setup.podInstantiator.addMemberToPod(rig.id, "dev", effectiveMember, root);
  expect(added).toMatchObject({ ok: true, result: { node: { status: "failed", logicalId: "dev.pi" } } });
  const node = setup.rigRepo.getRig(rig.id)!.nodes.find(n => n.logicalId === "dev.pi")!;
  expect(db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(node.id)).toBeUndefined();
  expect(adapter.launchHarness).not.toHaveBeenCalled();
  const firstSession = setup.sessionRegistry.getSessionsForRig(rig.id).find(s => s.nodeId === node.id)!;
  const failure = db.prepare("SELECT * FROM events WHERE node_id = ? AND type = 'node.startup_failed'").get(node.id);
  expect(firstSession.resumeToken).toBeNull();
  setup.snapshotCapture.captureSnapshot(rig.id, "manual");
  const lifecycle = new SeatLifecycleService({ ...setup, db, tmuxAdapter: tmux });
  // Models the separately authorized normal shell exit; no real process exists.
  tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
  const clean = await lifecycle.cleanSeat({ seatRef: "dev-pi@first-start", reason: "Projection failed before native launch; shell has exited" });
  expect(clean.ok).toBe(true);
  projectionBlocked = false;
  const request = (retryMember: Record<string, unknown> = effectiveMember) => setup.app.request(`/api/rigs/${rig.id}/nodes/dev.pi/launch`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ retryStartupFrom: { member: retryMember, rigRoot: root } }),
  });
  return { ...setup, db, rig, node, adapter, tmux, files, firstSession, failure, request, effectiveMember };
}

describe("explicit first-start retry after projection failure", () => {
  it("#3253: a first-start retry whose limit can't be applied keeps the refusal's code (422 unsupported)", async () => {
    const f = await failedAdd({ process_limits: { tasks_max: 8 } });
    const problem = { kind: "unsupported" as const, reason: "this host can't make the seat scope", requested: { tasksMax: 8 } };
    f.tmux.createSession = vi.fn(async () => ({ ok: false as const, code: "process_limits_unsupported", message: "refused for its limit",
      retryable: false, processLimits: problem }));
    const res = await f.request({ ...f.effectiveMember });
    const body = await res.json();
    expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 422,
      body: { ok: false, code: "process_limits_unsupported", retryable: false, processLimits: problem } });
  });

  // A seat's saved effort choice (rig seat set-effort reaches a never-started seat) is what its first
  // start sends; without one, the authored value just resolved, exactly as before.
  it("a first start sends the seat's saved effort choice, and keeps the authored value apart", async () => {
    const f = await failedAdd({ effort: "medium" });
    f.rigRepo.setNodeEffortChoice(f.node.id, "high");
    const res = await f.request({ ...f.effectiveMember });
    expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
    expect(vi.mocked(f.adapter.launchHarness).mock.calls[0]![0]).toMatchObject({ effort: "high" });
    const node = f.rigRepo.getRig(f.rig.id)!.nodes.find(n => n.id === f.node.id)!;
    expect(node).toMatchObject({ effort: "medium", effortChoice: "high" });
  });

  // tmux would create dev-pi@first.start as dev-pi@first_start, so the retry would launch a seat
  // OpenRig could not reach. The preflight the retry shares refuses it before any launch.
  it("a first start in a rig whose name has a dot is refused before launch", async () => {
    const f = await failedAdd();
    f.db.prepare("UPDATE rigs SET name = ? WHERE id = ?").run("first.start", f.rig.id);
    const res = await f.request();
    expect(res.status).toBeGreaterThanOrEqual(400);
    const body = JSON.stringify(await res.json());
    expect(body).toContain("tmux 3.6 and earlier create it as");
    expect(body).toContain("dev-pi@first_start");
    expect(f.adapter.launchHarness).not.toHaveBeenCalled();
  });

  it("a first start without a saved choice sends the authored effort, as before", async () => {
    const f = await failedAdd({ effort: "medium" });
    const res = await f.request();
    expect(res.status).toBe(201);
    expect(vi.mocked(f.adapter.launchHarness).mock.calls[0]![0]).toMatchObject({ effort: "medium" });
  });

  it("the materialized-seat launch (launchBinding, used by the kernel first start) sends the saved choice too", async () => {
    const f = await failedAdd({ effort: "medium" });
    f.rigRepo.setNodeEffortChoice(f.node.id, "low");
    const pod = { id: "dev", label: "Dev", members: [{ id: "pi", agentRef: "local:agent", profile: "default", runtime: "pi", model: "provider/model", cwd: root, effort: "medium" }], edges: [] };
    const rigSpec = { version: "0.2", name: "first-start", pods: [pod], edges: [] };
    const result = await f.podInstantiator.launchBinding({ rigId: f.rig.id, rigSpec: rigSpec as never, rigRoot: root, pod: pod as never, member: pod.members[0] as never, qualifiedId: "dev.pi", nodeId: f.node.id });
    expect(result.status, JSON.stringify(result)).toBe("launched");
    expect(vi.mocked(f.adapter.launchHarness).mock.calls.at(-1)![0]).toMatchObject({ effort: "low" });
  });

  it("reprojects and delivers required startup on the same node without touching its sibling or history", async () => {
    const f = await failedAdd();
    const before = f.rigRepo.getRig(f.rig.id)!;
    const sibling = before.nodes.find(n => n.logicalId === "dev.sibling")!;
    const siblingSessions = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === sibling.id);
    const res = await f.request();
    const body = await res.json();
    expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, nodeId: f.node.id, status: "launched" } });
    const after = f.rigRepo.getRig(f.rig.id)!;
    expect(after.nodes.map(n => n.id)).toEqual(before.nodes.map(n => n.id));
    expect(after.nodes.find(n => n.id === sibling.id)).toEqual(sibling);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === sibling.id)).toEqual(siblingSessions);
    expect(f.db.prepare("SELECT * FROM events WHERE node_id = ? AND type = 'node.startup_failed'").get(f.node.id)).toEqual(f.failure);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).find(s => s.id === f.firstSession.id)?.startupStatus).toBe("failed");
    expect(f.adapter.launchHarness).toHaveBeenCalledTimes(1);
    expect(vi.mocked(f.adapter.launchHarness).mock.calls[0]![1]?.resumeToken).toBeUndefined();
    const projected = vi.mocked(f.adapter.project).mock.calls.at(-1)![0].entries;
    expect(projected.filter(e => e.category === "skill").map(e => e.effectiveId).sort()).toEqual([...skillIds].sort());
    expect(vi.mocked(f.adapter.project).mock.invocationCallOrder.at(-1)!).toBeLessThan(vi.mocked(f.adapter.launchHarness).mock.invocationCallOrder[0]!);
    const context = f.db.prepare("SELECT * FROM node_startup_context WHERE node_id = ?").get(f.node.id) as { projection_entries_json: string; resolved_files_json: string };
    expect(JSON.parse(context.projection_entries_json).filter((e: { category: string }) => e.category === "skill")).toHaveLength(4);
    expect(JSON.parse(context.resolved_files_json)).toEqual(expect.arrayContaining([expect.objectContaining({ path: expect.stringContaining("role.md"), required: true, deliveryHint: "send_text" })]));
    expect(f.adapter.deliverStartup).toHaveBeenCalled();
    expect(vi.mocked(f.adapter.deliverStartup).mock.calls.flatMap(call => call[0])).toEqual(expect.arrayContaining([
      expect.objectContaining({ absolutePath: `${root}/agent/role.md`, required: true, deliveryHint: "send_text" }),
    ]));
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === f.node.id).every(s => s.resumeToken === null)).toBe(true);
    expect(f.tmux.killSession).not.toHaveBeenCalled();
    // Ready occupants can never be reclassified as a failed first start.
    expect((await f.request()).status).toBe(409);
    expect(f.adapter.launchHarness).toHaveBeenCalledTimes(1);
  });

  it("reprojects and delivers required startup on the same node when member declares effort", async () => {
    const f = await failedAdd({ effort: "high" });
    const before = f.rigRepo.getRig(f.rig.id)!;
    const nodeBefore = before.nodes.find(n => n.id === f.node.id)!;
    expect(nodeBefore.effort).toBe("high");

    const res = await f.request();
    const body = await res.json();
    expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: 201, body: { ok: true, nodeId: f.node.id, status: "launched" } });
    const after = f.rigRepo.getRig(f.rig.id)!;
    const nodeAfter = after.nodes.find(n => n.id === f.node.id)!;
    expect(nodeAfter.effort).toBe("high");
    expect(f.adapter.launchHarness).toHaveBeenCalledTimes(1);
    expect(f.adapter.deliverStartup).toHaveBeenCalled();
  });

  it.each(["present", "unknown"])("refuses %s liveness without effects", async state => {
    const f = await failedAdd();
    vi.mocked(f.tmux.probeSession).mockResolvedValue(state === "present" ? { state: "present" } : { state: "transport_unavailable", cause: "transport failure" });
    const changes = f.db.prepare("SELECT total_changes() AS n").get();
    expect((await f.request()).status).toBe(409);
    expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(f.adapter.launchHarness).not.toHaveBeenCalled();
    expect(f.adapter.project).toHaveBeenCalledTimes(1);
  });

  it("refuses a seat change during asynchronous liveness checks", async () => {
    const f = await failedAdd();
    vi.mocked(f.tmux.probeSession).mockImplementation(async () => {
      f.db.prepare("UPDATE nodes SET model = 'other/model' WHERE id = ?").run(f.node.id);
      return { state: "absent" };
    });
    const res = await f.request();
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ message: "Seat changed during recovery checks; inspect it before retrying." });
    expect(f.adapter.launchHarness).not.toHaveBeenCalled();
    expect(f.adapter.project).toHaveBeenCalledTimes(1);
  });

  it.each(["resume", "native", "late-failure", "changed-spec", "changed-member", "changed-effort", "overrides"])("refuses %s without projection or launch", async control => {
    const f = await failedAdd();
    if (control === "resume") f.sessionRegistry.updateResumeToken(f.firstSession.id, "pi", "native-id");
    if (control === "native") f.db.prepare("UPDATE occupant_tenures SET native_session_id_at_boot = 'native-id' WHERE node_id = ?").run(f.node.id);
    if (control === "late-failure") f.db.prepare("UPDATE events SET payload = ? WHERE node_id = ? AND type = 'node.startup_failed'").run(JSON.stringify({ type: "node.startup_failed", nodeId: f.node.id, sessionId: f.firstSession.id, error: "Harness launch failed" }), f.node.id);
    if (control === "changed-spec") f.files[`${root}/agent/agent.yaml`] += "\n# changed\n";
    const changes = f.db.prepare("SELECT total_changes() AS n").get();
    const res = await f.request(
      control === "changed-member" ? { ...member, model: "different/model" } :
      control === "changed-effort" ? { ...member, effort: "high" } :
      control === "overrides" ? { ...member, startup: { files: [] } } : member
    );
    expect(res.status).toBe(409);
    expect(f.db.prepare("SELECT total_changes() AS n").get()).toEqual(changes);
    expect(f.adapter.launchHarness).not.toHaveBeenCalled();
    expect(f.adapter.project).toHaveBeenCalledTimes(1);
  });
});

describe("a Claude seat's first-start retry (OPR.0.7.0.9)", () => {
  it("keeps the launch additions its first start recorded, though the retried member carries only retained fields", async () => {
    const realRoot = fs.mkdtempSync(nodePath.join(os.tmpdir(), "retry-additions-"));
    const saved = process.env["OPENRIG_HOME"];
    try {
      process.env["OPENRIG_HOME"] = nodePath.join(realRoot, "home");
      const write = (rel: string, text: string) => { const p = nodePath.join(realRoot, rel); fs.mkdirSync(nodePath.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
      write("agent/agent.yaml", `name: implementer\nversion: "1.0.0"\nresources:\n  skills:\n    - id: review\n      path: skills/review\nprofiles:\n  default:\n    uses:\n      skills: [review]\n`);
      write("agent/skills/review/SKILL.md", "# review");
      write("claude/house.md", "House rules.\n");
      const db = createFullTestDb();
      closers.push(() => db.close());
      let projectionBlocked = true;
      const adapter: RuntimeAdapter = {
        runtime: "claude-code",
        listInstalled: vi.fn(async () => []),
        project: vi.fn(async () => ({ projected: [], skipped: [], failed: projectionBlocked ? [{ effectiveId: "review", error: "EACCES: projection ancestor" }] : [] })),
        deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
        checkReady: vi.fn(async () => ({ ready: true })),
        launchHarness: vi.fn(async () => ({ ok: true })),
      };
      const tmux = mockTmuxAdapter();
      const setup = createTestApp(db, { tmux, adapters: { "claude-code": adapter },
        podInstantiatorFsOps: { exists: fs.existsSync, readFile: (p: string) => fs.readFileSync(p, "utf8") } });
      const rig = setup.rigRepo.createRig("first-start");
      await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "dev", label: "Dev", members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: realRoot }], edges: [] } });
      const retained = { id: "impl", agent_ref: "local:agent", profile: "default", runtime: "claude-code", cwd: realRoot };
      const added = await setup.podInstantiator.addMemberToPod(rig.id, "dev", { ...retained, append_system_prompt_file: "claude/house.md" }, realRoot);
      expect(added, JSON.stringify(added)).toMatchObject({ ok: true, result: { node: { status: "failed" } } });
      const seat = seatSkillPaths({ rigId: rig.id, logicalId: "dev.impl", runtime: "claude-code" });
      expect(seatLaunchAdditions(seat)?.appendSystemPromptFile).toBeTruthy();
      tmux.probeSession = vi.fn(async () => ({ state: "absent" as const }));
      const lifecycle = new SeatLifecycleService({ ...setup, db, tmuxAdapter: tmux });
      expect((await lifecycle.cleanSeat({ seatRef: "dev-impl@first-start", reason: "Projection failed before native launch; shell has exited" })).ok).toBe(true);
      projectionBlocked = false;
      const res = await setup.app.request(`/api/rigs/${rig.id}/nodes/dev.impl/launch`, { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ retryStartupFrom: { member: retained, rigRoot: realRoot } }) });
      expect(res.status, JSON.stringify(await res.clone().json())).toBe(201);
      // The retried seat still launches with its own prompt file.
      expect(fs.readFileSync(seatLaunchAdditions(seat)!.appendSystemPromptFile!, "utf8")).toBe("House rules.\n");
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
      fs.rmSync(realRoot, { recursive: true, force: true });
    }
  });
});

describe("a first start whose selection the planner refuses (#4352)", () => {
  it("is refused with its reason before any terminal exists, again on the kernel's first-start launch, and launches once the selection is fixed", async () => {
    const db = createFullTestDb();
    closers.push(() => db.close());
    // The planner refuses an absolute path after `openrig-home:`.
    const refused = `name: implementer\nversion: "1.0.0"\nresources:\n  plugins:\n    - id: bad\n      source: { kind: local, path: "openrig-home:/abs/plugin" }\nprofiles:\n  default:\n    uses:\n      plugins: [bad]\n`;
    const fixed = `name: implementer\nversion: "1.0.0"\nprofiles:\n  default:\n    uses: {}\n`;
    const files: Record<string, string> = { [root]: "", [`${root}/agent/agent.yaml`]: refused };
    const adapter: RuntimeAdapter = {
      runtime: "pi",
      listInstalled: vi.fn(async () => []),
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: vi.fn(async () => ({ delivered: 0, failed: [] })),
      checkReady: vi.fn(async () => ({ ready: true })),
      launchHarness: vi.fn(async () => ({ ok: true })),
    };
    const tmux = mockTmuxAdapter();
    const setup = createTestApp(db, { tmux, adapters: { pi: adapter },
      podInstantiatorFsOps: { exists: path => path in files, readFile: path => { if (!(path in files)) throw new Error(`Missing ${path}`); return files[path]!; } } });
    const rig = setup.rigRepo.createRig("first-start");
    expect((await setup.rigExpansionService.expand({ rigId: rig.id, pod: { id: "dev", label: "Dev", members: [{ id: "sibling", agentRef: "builtin:terminal", profile: "none", runtime: "terminal", cwd: root }], edges: [] } })).ok).toBe(true);
    const terminals = () => vi.mocked(tmux.createSession).mock.calls.length;
    const before = terminals();

    const added = await setup.podInstantiator.addMemberToPod(rig.id, "dev", member, root);
    expect(added, JSON.stringify(added)).toMatchObject({ ok: true, result: { node: { status: "failed", logicalId: "dev.pi" } } });
    const node = setup.rigRepo.getRig(rig.id)!.nodes.find(n => n.logicalId === "dev.pi")!;
    expect(terminals()).toBe(before);
    expect(setup.sessionRegistry.getSessionsForRig(rig.id).filter(s => s.nodeId === node.id)).toEqual([]);

    // The kernel's first start of the same seat (launchBinding) goes through the same launch and is refused the same way.
    const pod = { id: "dev", label: "Dev", members: [{ id: "pi", agentRef: "local:agent", profile: "default", runtime: "pi", model: "provider/model", cwd: root }], edges: [] };
    const rigSpec = { version: "0.2", name: "first-start", pods: [pod], edges: [] };
    const start = () => setup.podInstantiator.launchBinding({ rigId: rig.id, rigSpec: rigSpec as never, rigRoot: root, pod: pod as never, member: pod.members[0] as never, qualifiedId: "dev.pi", nodeId: node.id });
    const again = await start();
    expect(again.status, JSON.stringify(again)).toBe("failed");
    expect(JSON.stringify(again)).toContain("openrig-home: requires a relative path");
    expect(terminals()).toBe(before);
    expect(adapter.launchHarness).not.toHaveBeenCalled();

    files[`${root}/agent/agent.yaml`] = fixed;
    const launched = await start();
    expect(launched.status, JSON.stringify(launched)).toBe("launched");
    expect(adapter.launchHarness).toHaveBeenCalledTimes(1);
    expect(terminals()).toBe(before + 1);
  });

  // The retry API admits a failed first start an older build recorded (exited, failed startup, no startup context, a projection-failure
  // event, a spec hash that still matches). Nothing in its eligibility checks plans the selection, so such a record can reach the
  // same early refusal; it must come back refused, with no terminal, no launch, and the sibling and the history untouched.
  it("an admissible legacy failed first start whose selection the planner refuses is refused through the retry API with its reason, before any terminal", async () => {
    const f = await failedAdd();
    const agentFile = `${root}/agent/agent.yaml`;
    f.files[agentFile] = f.files[agentFile]!
      .replace("resources:\n  skills:\n", `resources:\n  plugins:\n    - id: bad\n      source: { kind: local, path: "openrig-home:/abs/plugin" }\n  skills:\n`)
      .replace("uses:\n      skills: [", "uses:\n      plugins: [bad]\n      skills: [");
    expect(f.files[agentFile]).toContain("openrig-home:/abs/plugin");
    // The retained identity: the seat's recorded spec hash is that of the spec now on disk, so the retry reaches the launch.
    const resolved = resolveAgentRef("local:agent", root, { exists: path => path in f.files, readFile: path => f.files[path]! });
    if (!resolved.ok) throw new Error(JSON.stringify(resolved));
    f.db.prepare("UPDATE nodes SET resolved_spec_hash = ? WHERE id = ?").run(resolved.resolved.hash, f.node.id);

    const terminals = () => vi.mocked(f.tmux.createSession).mock.calls.length;
    const before = terminals();
    const sibling = f.rigRepo.getRig(f.rig.id)!.nodes.find(n => n.logicalId === "dev.sibling")!;
    const siblingSessions = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === sibling.id);
    const sessionsBefore = f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === f.node.id);
    const failures = f.db.prepare("SELECT * FROM events WHERE node_id = ? AND type = 'node.startup_failed'").all(f.node.id);

    const res = await f.request();
    const body = await res.json();
    expect({ status: res.status, body }, JSON.stringify(body)).toMatchObject({ status: expect.any(Number), body: { ok: false } });
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(body)).toContain("openrig-home: requires a relative path");
    expect(terminals()).toBe(before);
    expect(f.adapter.launchHarness).not.toHaveBeenCalled();
    expect(f.adapter.project).toHaveBeenCalledTimes(1);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === f.node.id)).toEqual(sessionsBefore);
    expect(f.sessionRegistry.getSessionsForRig(f.rig.id).filter(s => s.nodeId === sibling.id)).toEqual(siblingSessions);
    expect(f.db.prepare("SELECT * FROM events WHERE node_id = ? AND type = 'node.startup_failed'").all(f.node.id)).toEqual(failures);
    expect(f.db.prepare("SELECT 1 FROM node_startup_context WHERE node_id = ?").get(f.node.id)).toBeUndefined();
  });
});
