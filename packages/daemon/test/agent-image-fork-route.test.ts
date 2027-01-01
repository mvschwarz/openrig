import { SeatLifecycleService } from "../src/domain/seat-lifecycle-service.js";
import { EventBus } from "../src/domain/event-bus.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
// OPR.0.4.3.05 seat-forking closeout — the narrow daemon fork composer route
// (POST /api/agent-images/fork). Proves the three driver-note invariants:
//   1. resume-token discovery runs server-side (resume-token-discovery.ts).
//   2. the native resume id is kept DAEMON-LOCAL — never in the route response.
//   3. --keep-image pins the image AND the evidence guard protects it AFTER
//      pinning (pin-on-keep is a real, shipped protection mechanism).

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { Hono } from "hono";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type Database from "better-sqlite3";
import { ulid } from "ulid";
import { RigRepository } from "../src/domain/rig-repository.js";
import { AgentImageLibraryService } from "../src/domain/agent-images/agent-image-library-service.js";
import { AgentImageError } from "../src/domain/agent-images/agent-image-types.js";
import { evaluateProtection } from "../src/domain/agent-images/evidence-guard.js";
import { agentImagesRoutes } from "../src/routes/agent-images.js";
import { SnapshotCapturer } from "../src/domain/agent-images/snapshot-capturer.js";
import type { PodRigInstantiator, AddMemberOutcome } from "../src/domain/rigspec-instantiator.js";
import { prepareSeatLaunchAdditions, seatLaunchAdditions } from "../src/domain/seat-launch-additions.js";
import { seatSkillPaths } from "../src/domain/seat-skill-storage.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";


const NATIVE_SECRET = "NATIVE-RESUME-ID-MUST-STAY-DAEMON-LOCAL";

function writeImage(root: string, name: string, manifest: string): void {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "manifest.yaml"), manifest);
}

describe("agent-images fork composer route (OPR.0.4.3.05)", () => {
  let tmp: string;
  let libRoot: string;
  let specRoot: string;
  let db: Database.Database;
  let rigRepo: RigRepository;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "fork-route-"));
    libRoot = join(tmp, "lib");
    specRoot = join(tmp, "specs");
    mkdirSync(libRoot, { recursive: true });
    mkdirSync(specRoot, { recursive: true });
    db = createAllMigrationsTestDb();
    rigRepo = new RigRepository(db);
  });

  afterEach(() => {
    try { db.close(); } catch { /* ignore */ }
    rmSync(tmp, { recursive: true, force: true });
  });

  /** Seed a claude-code source seat with a native resume id. */
  function seedClaudeSource(sessionName: string, resumeToken: string | null): void {
    const rig = rigRepo.createRig("src-rig");
    const node = rigRepo.addNode(rig.id, "dev.impl", {
      runtime: "claude-code",
      cwd: "/Users/op/code/openrig",
      agentRef: "local:agents/impl",
      profile: "default",
    });
    const sessionId = ulid();
    db.prepare(
      `INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'live', ?)`,
    ).run(sessionId, node.id, sessionName, new Date().toISOString());
    if (resumeToken) {
      db.prepare(`UPDATE sessions SET resume_token = ?, resume_type = 'claude_id' WHERE id = ?`).run(resumeToken, sessionId);
    }
  }

  function seedTerminalSource(sessionName: string): void {
    const rig = rigRepo.createRig("term-rig");
    const node = rigRepo.addNode(rig.id, "ops.term", { runtime: "terminal", cwd: "/tmp" });
    db.prepare(
      `INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'live', ?)`,
    ).run(ulid(), node.id, sessionName, new Date().toISOString());
  }

  function buildApp(opts: {
    addMember: (rigId: string, pod: string, member: Record<string, unknown>, rigRoot: string, o?: unknown) => Promise<AddMemberOutcome>;
    lib?: AgentImageLibraryService;
    capturer?: SnapshotCapturer;
  }): Hono {
    const app = new Hono();
    const podInstantiator = { addMemberToPod: vi.fn(opts.addMember) } as unknown as PodRigInstantiator;
    app.use("*", async (c, next) => {
      c.set("db" as never, db);
      c.set("podInstantiator" as never, podInstantiator);
      if (opts.lib) c.set("agentImageLibrary" as never, opts.lib);
      if (opts.capturer) c.set("snapshotCapturer" as never, opts.capturer);
      await next();
    });
    // Expose the spy for assertions.
    (app as unknown as { _addMember: unknown })._addMember = podInstantiator.addMemberToPod;
    app.route("/api/agent-images", agentImagesRoutes({ specRoots: () => [specRoot] }));
    return app;
  }

  async function post(app: Hono, body: unknown) {
    return app.request("/api/agent-images/fork", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  it("default fork → add_member(mode:fork, native_id); native id NEVER in response (driver note 2)", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn(async () => ({
      ok: true as const,
      result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.forked", nodeId: "n2", status: "launched", sessionName: "forked@dst" } },
    } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember });

    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(201);
    const raw = await res.text();
    // Native id kept daemon-local — must not leak in the response body.
    expect(raw).not.toContain(NATIVE_SECRET);
    const body = JSON.parse(raw);
    expect(body.ok).toBe(true);

    // The composed member fragment carried mode:fork + the discovered native id.
    expect(addMember).toHaveBeenCalledTimes(1);
    const [rigId, pod, member] = addMember.mock.calls[0]!;
    expect(rigId).toBe("dst-rig");
    expect(pod).toBe("dev");
    expect((member as Record<string, unknown>).runtime).toBe("claude-code");
    expect((member as Record<string, unknown>).agent_ref).toBe("local:agents/impl");
    expect((member as Record<string, unknown>).session_source).toEqual({
      mode: "fork",
      ref: { kind: "native_id", value: NATIVE_SECRET },
    });
  });

  it.each([true, false, undefined])("forks the source prompt-refusal choice %s as an independent saved value", async choice => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting=? WHERE id=?").run(choice === undefined ? null : choice ? 1 : 0, source.id);
    const target = rigRepo.createRig("target");
    let childId = "";
    const addMember = vi.fn(async (_rig: string, _pod: string, member: Record<string, unknown>) => {
      childId = rigRepo.addNode(target.id, "dev.forked", { runtime: "claude-code", claudeDenyInsteadOfPrompting: member.claude_deny_instead_of_prompting as boolean | undefined }).id;
      return { ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.forked", nodeId: childId, status: "launched" } } } as unknown as AddMemberOutcome;
    });
    const res = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: target.id, pod: "dev", member: "forked" });
    expect(res.status).toBe(201);
    const fragment = addMember.mock.calls[0]![2];
    if (choice === undefined) expect(fragment).not.toHaveProperty("claude_deny_instead_of_prompting");
    else expect(fragment.claude_deny_instead_of_prompting).toBe(choice);
    expect((db.prepare("SELECT claude_deny_instead_of_prompting v FROM nodes WHERE id=?").get(childId) as {v:number|null}).v).toBe(choice === undefined ? null : choice ? 1 : 0);
    db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting=NULL WHERE id=?").run(source.id);
    expect((db.prepare("SELECT claude_deny_instead_of_prompting v FROM nodes WHERE id=?").get(childId) as {v:number|null}).v).toBe(choice === undefined ? null : choice ? 1 : 0);
  });

  it("forks with inherit and a visible warning when the source prompt-refusal choice is unreadable", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    db.pragma("ignore_check_constraints=ON");
    db.prepare("UPDATE nodes SET claude_deny_instead_of_prompting=2 WHERE id=?").run(source.id);
    const addMember = vi.fn(async () => ({ ok: true, result: { podId: "p1", podNamespace: "dev",
      node: { logicalId: "dev.forked", nodeId: "child", status: "launched" }, warnings: ["Existing launch warning"] } }) as AddMemberOutcome);
    const capture = vi.fn(() => ({ imageId: "fixture-image" }));
    const pin = vi.fn();
    const app = buildApp({ addMember, capturer: { capture } as unknown as SnapshotCapturer,
      lib: { pin } as unknown as AgentImageLibraryService });
    for (const keepImage of [false, true]) {
      const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage });
      expect(res.status).toBe(201);
      const response = await res.json();
      expect(response).toMatchObject({ ok: true, result: { warnings: ["Existing launch warning",
        expect.stringMatching(/denyInsteadOfPrompting.*inherit/)] } });
      expect(JSON.stringify(response)).not.toContain(NATIVE_SECRET);
    }
    expect(addMember).toHaveBeenCalledTimes(2);
    for (const call of addMember.mock.calls) expect((call as unknown[])[2]).not.toHaveProperty("claude_deny_instead_of_prompting");
    expect(capture).toHaveBeenCalledTimes(1); expect(pin).toHaveBeenCalledWith("fixture-image");
    expect((db.prepare("SELECT claude_deny_instead_of_prompting v FROM nodes WHERE id=?").get(source.id) as { v: number }).v).toBe(2);
  });

  it("names malformed source rules before a fork or image effect", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    db.prepare("UPDATE nodes SET claude_permissions_json='broken' WHERE id=?").run(source.id);
    const addMember = vi.fn();
    const response = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child" });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: "permission_rules_unavailable", message: expect.stringContaining("Repair the rules") });
    expect(addMember).not.toHaveBeenCalled();
  });

  it("forks the source's current auto mode block, and forks without an unreadable one, naming it", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    const block = { environment: ["$defaults", "Source control: github.com/acme"], classifyAllShell: true };
    db.prepare("UPDATE nodes SET claude_auto_mode_json=? WHERE id=?").run(JSON.stringify(block), source.id);
    const denied = ["claude.ai Gmail", "github"];
    db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json=? WHERE id=?").run(JSON.stringify(denied), source.id);
    const addMember = vi.fn(async () => ({ ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.child", nodeId: "child", status: "launched" } } }) as AddMemberOutcome);
    const response = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child" });
    expect(response.status).toBe(201);
    expect((addMember.mock.calls[0] as unknown[])[2]).toMatchObject({ claude_auto_mode: block, claude_denied_mcp_servers: denied });
    db.prepare("UPDATE nodes SET claude_auto_mode_json='broken' WHERE id=?").run(source.id);
    const broken = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child2" });
    expect(broken.status).toBe(201);
    expect(await broken.json()).toMatchObject({ ok: true, claudeAutoModeNote: expect.stringMatching(/left out of the fork.*--clear-auto-mode/) });
    expect((addMember.mock.calls[1] as unknown[])[2]).not.toHaveProperty("claude_auto_mode");
    expect((addMember.mock.calls[1] as unknown[])[2]).toMatchObject({ claude_denied_mcp_servers: denied });
    db.prepare("UPDATE nodes SET claude_denied_mcp_servers_json='broken' WHERE id=?").run(source.id);
    const noList = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child3" });
    expect(noList.status).toBe(201);
    expect(await noList.json()).toMatchObject({ ok: true, claudeDeniedMcpServersNote: expect.stringMatching(/left out of the fork.*--clear-denied-mcp-servers/) });
    expect((addMember.mock.calls[2] as unknown[])[2]).not.toHaveProperty("claude_denied_mcp_servers");
    db.prepare("UPDATE nodes SET runtime='codex' WHERE id=?").run(source.id);
    db.prepare("UPDATE sessions SET resume_type='codex_id' WHERE node_id=?").run(source.id);
    const codex = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child4" });
    expect(codex.status).toBe(201);
    expect(await codex.json()).not.toHaveProperty("claudeDeniedMcpServersNote");
  });

  it("#3871: forks the source's Remote Control choice, and sends none when the source has none", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    const addMember = vi.fn(async () => ({ ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.child", nodeId: "child", status: "launched" } } }) as AddMemberOutcome);
    expect((await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child" })).status).toBe(201);
    expect((addMember.mock.calls[0] as unknown[])[2]).not.toHaveProperty("claude_remote_control");
    rigRepo.setNodeClaudeRemoteControl(source.id, false);
    expect((await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child2" })).status).toBe(201);
    expect((addMember.mock.calls[1] as unknown[])[2]).toMatchObject({ claude_remote_control: false });
  });

  it("forks a Codex source's current envelope as an independent copy, and names an unreadable one", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    db.prepare("UPDATE nodes SET runtime = 'codex' WHERE id = ?").run(source.id);
    db.prepare("UPDATE sessions SET resume_type = 'codex_id' WHERE node_id = ?").run(source.id);
    const envelope = { sandbox: "read-only", approval: "on-request" };
    db.prepare("UPDATE nodes SET codex_permissions_json = 'broken' WHERE id = ?").run(source.id);
    const refused = vi.fn();
    const blocked = await post(buildApp({ addMember: refused }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "child" });
    expect(blocked.status).toBe(409);
    expect(await blocked.json()).toMatchObject({ error: "permission_envelope_unavailable" });
    expect(refused).not.toHaveBeenCalled();

    db.prepare("UPDATE nodes SET codex_permissions_json = ? WHERE id = ?").run(JSON.stringify(envelope), source.id);
    const destination = rigRepo.createRig("copy");
    let childId: string | undefined;
    const addMember = vi.fn(async (_rig: string, _pod: string, member: Record<string, unknown>) => {
      const child = rigRepo.addNode(destination.id, "dev.child", { runtime: "codex", cwd: source.cwd!,
        codexPermissions: member.codex_permissions as never });
      childId = child.id;
      return { ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.child", nodeId: child.id, status: "launched" } } } as AddMemberOutcome;
    });
    const response = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: destination.id, pod: "dev", member: "child" });
    expect(response.status).toBe(201);
    expect(addMember.mock.calls[0]![2].codex_permissions).toEqual(envelope);
    db.prepare("UPDATE nodes SET codex_permissions_json = NULL WHERE id = ?").run(source.id);
    expect(JSON.parse((db.prepare("SELECT codex_permissions_json v FROM nodes WHERE id = ?").get(childId) as { v: string }).v)).toEqual(envelope);
  });

  it("forks the source's current recorded rules as an independent copy", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const source = rigRepo.getRig(rigRepo.findRigsByName("src-rig")[0]!.id)!.nodes[0]!;
    const rules = { allow: ["Bash(node source-lane.mjs *)"], deny: ["Read(./private/**)"] };
    const writer = new SeatLifecycleService({ db, rigRepo, sessionRegistry: new SessionRegistry(db), eventBus: new EventBus(db), tmuxAdapter: {} as never });
    const update = { seatRef: "dev-impl@src-rig", rules, actor: "operator@src-rig", reason: "Select source rules before fork" };
    expect(await writer.setPermissions(update)).toMatchObject({ ok: true });
    const destination = rigRepo.createRig("copy");
    let childId: string | undefined;
    const addMember = vi.fn(async (_rig: string, _pod: string, member: Record<string, unknown>) => {
      const child = rigRepo.addNode(destination.id, "dev.child", { runtime: "claude-code", cwd: source.cwd!,
        claudePermissions: member.claude_permissions as typeof rules });
      childId = child.id;
      return { ok: true, result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.child", nodeId: child.id, status: "launched" } } } as AddMemberOutcome;
    });
    const response = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: destination.id, pod: "dev", member: "child" });
    expect(response.status).toBe(201);
    expect(addMember.mock.calls[0]![2].claude_permissions).toEqual(rules);
    expect(await writer.setPermissions({ ...update, rules: { allow: [], deny: [] } })).toMatchObject({ ok: true });
    expect(JSON.parse((db.prepare("SELECT claude_permissions_json v FROM nodes WHERE id=?").get(childId) as { v: string }).v)).toEqual(rules);
  });

  it("a fork's additions are copied only by add_member into a validated seat: a refused fork writes nothing, a partial carry says so (OPR.0.7.0.9)", async () => {
    const saved = process.env["OPENRIG_HOME"];
    try {
      process.env["OPENRIG_HOME"] = join(tmp, "home");
      seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
      writeFileSync(join(tmp, "prompt.md"), "Source prompt.\n");
      writeFileSync(join(tmp, "own.md"), "The existing seat's own prompt.\n");
      const source = seatSkillPaths({ rigId: rigRepo.findRigsByName("src-rig")[0]!.id, logicalId: "dev.impl", runtime: "claude-code" });
      expect(prepareSeatLaunchAdditions(source, { appendSystemPromptFile: join(tmp, "prompt.md") }).ok).toBe(true);
      const existing = seatSkillPaths({ rigId: "dst-rig", logicalId: "dev.a_b", runtime: "claude-code" });
      expect(prepareSeatLaunchAdditions(existing, { appendSystemPromptFile: join(tmp, "own.md") }).ok).toBe(true);
      const before = readFileSync(join(existing.root, "launch-additions.json"), "utf8");
      const refused = vi.fn(async () => ({ ok: false, code: "preflight_failed", errors: ["dev.a/b: member name contains \"/\""], warnings: [] } as AddMemberOutcome));
      const res = await post(buildApp({ addMember: refused }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "a/b" });
      expect(res.status).toBe(400);
      expect(readFileSync(seatLaunchAdditions(existing)!.appendSystemPromptFile!, "utf8")).toBe("The existing seat's own prompt.\n");
      expect(readFileSync(join(existing.root, "launch-additions.json"), "utf8")).toBe(before);
      expect(refused.mock.calls[0]![4]).toEqual({ launchAdditionsFrom: source });
      const omitted = "seat_launch_addition_refused: the agent \"reviewer\" needs the seat's generated plugin";
      const partial = vi.fn(async () => ({ ok: true, result: { podId: "p1", podNamespace: "dev", edges: [],
        node: { logicalId: "dev.forked", nodeId: "n2", status: "launched", sessionName: "forked@dst" },
        launchAdditions: { status: "partial", kept: true, omitted: [omitted] } } } as AddMemberOutcome));
      const ok = await post(buildApp({ addMember: partial }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
      const json = await ok.json() as Record<string, unknown> & { result: Record<string, unknown> };
      expect(json).toMatchObject({ launchAdditions: "partial", launchAdditionsNote: expect.stringContaining(omitted) });
      expect(json.result.launchAdditions).toBeUndefined();
    } finally {
      if (saved === undefined) delete process.env["OPENRIG_HOME"]; else process.env["OPENRIG_HOME"] = saved;
    }
  });

  it("unknown source session → 404 session_not_found", async () => {
    const app = buildApp({ addMember: vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome)) });
    const res = await post(app, { sourceSession: "nope@nope", rigId: "r", pod: "p", member: "m" });
    expect(res.status).toBe(404);
    expect((await res.json() as { error: string }).error).toBe("session_not_found");
  });

  it("terminal-runtime source → honest reject (400 runtime_unsupported)", async () => {
    seedTerminalSource("ops-term@term-rig");
    const addMember = vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "ops-term@term-rig", rigId: "r", pod: "p", member: "m" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("runtime_unsupported");
    expect(addMember).not.toHaveBeenCalled();
  });

  it("source with NO derivable resume token → honest 409, no fabrication, no launch", async () => {
    seedClaudeSource("dev-impl@src-rig", null); // no resume_token, no context_usage
    const addMember = vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "r", pod: "p", member: "m" });
    expect(res.status).toBe(409);
    const body = await res.json() as { error: string; message: string };
    expect(body.error).toBe("resume_token_unavailable");
    expect(body.message).toMatch(/fabricated/i);
    expect(addMember).not.toHaveBeenCalled();
  });

  it("member_conflict from add_member → surfaced honestly as 409", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn(async () => ({
      ok: false as const, code: "member_conflict" as const, message: 'Member "dev.forked" already exists',
    }));
    const app = buildApp({ addMember: addMember as never });
    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "r", pod: "dev", member: "forked" });
    expect(res.status).toBe(409);
    expect((await res.json() as { code: string }).code).toBe("member_conflict");
  });

  it("--keep-image → durable image is created, PINNED, and evidence-guard-protected AFTER pinning (driver note 3)", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const lib = new AgentImageLibraryService({ roots: [{ path: libRoot, sourceType: "user_file" }] });
    // capturer stub installs a real image dir (as the real capturer would) so
    // the route's lib.pin + a subsequent evaluateProtection operate on a real entry.
    const capturer = {
      capture: vi.fn((o: { name: string; version?: string }) => {
        writeImage(libRoot, o.name, `\nname: ${o.name}\nversion: ${o.version ?? "1"}\nruntime: claude-code\nsource_seat: dev-impl@src-rig\nsource_session_id: ${NATIVE_SECRET}\nsource_resume_token: ${NATIVE_SECRET}\nfiles: []\n`);
        lib.scan();
        return { imageId: `agent-image:${o.name}:${o.version ?? "1"}`, imagePath: join(libRoot, o.name), manifest: {} };
      }),
    } as unknown as SnapshotCapturer;

    const addMember = vi.fn(async () => ({
      ok: true as const,
      result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.forked", nodeId: "n2", status: "launched", sessionName: "forked@dst" } },
    } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember, lib, capturer });

    const res = await post(app, { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", keepImage: true, imageName: "kept" });
    expect(res.status).toBe(201);
    const raw = await res.text();
    expect(raw).not.toContain(NATIVE_SECRET); // still daemon-local
    const body = JSON.parse(raw) as { image: { id: string; name: string; pinned: boolean } };
    expect(body.image).toEqual({ id: "agent-image:kept:1", name: "kept", version: "1", pinned: true });

    // The image is pinned in the live library...
    expect(lib.get("agent-image:kept:1")!.pinned).toBe(true);
    // ...and — asserted AFTER pinning — the evidence guard now protects it.
    const protections = evaluateProtection({ images: lib.list(), specRoots: [specRoot] });
    const kept = protections.find((p) => p.imageId === "agent-image:kept:1")!;
    expect(kept.protected).toBe(true);
    expect(kept.reasons).toContain("pinned");

    // Launch went through mode:agent_image (not a raw native id).
    const [, , member] = addMember.mock.calls[0]!;
    expect((member as Record<string, unknown>).session_source).toEqual({
      mode: "agent_image", ref: { kind: "image_name", value: "kept", version: "1" },
    });
  });

  it.each<[AgentImageError["code"], number]>([
    ["manifest_invalid", 400],
    ["manifest_parse_error", 400],
    ["runtime_mismatch", 400],
    ["image_not_found", 404],
    ["manifest_missing", 404],
    ["image_referenced", 409],
    ["image_pinned", 409],
    ["stats_write_failed", 500],
  ])("--keep-image maps AgentImageError(%s) to HTTP %d without launching", async (code, expectedStatus) => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const lib = new AgentImageLibraryService({ roots: [{ path: libRoot, sourceType: "user_file" }] });
    const capturer = {
      capture: vi.fn(() => {
        throw new AgentImageError(code, `simulated ${code}`, { reason: code });
      }),
    } as unknown as SnapshotCapturer;
    const addMember = vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember, lib, capturer });

    const res = await post(app, {
      sourceSession: "dev-impl@src-rig",
      rigId: "dst-rig",
      pod: "dev",
      member: "forked",
      keepImage: true,
      imageName: "kept",
    });
    expect(res.status).toBe(expectedStatus);
    const raw = await res.text();
    expect(raw).not.toContain(NATIVE_SECRET);
    expect(JSON.parse(raw)).toEqual({
      error: code,
      message: `simulated ${code}`,
      details: { reason: code },
    });
    expect(addMember).not.toHaveBeenCalled();
  });

  it("--keep-image returns 400 manifest_invalid through real SnapshotCapturer for an invalid imageName without launching", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const lib = new AgentImageLibraryService({ roots: [{ path: libRoot, sourceType: "user_file" }] });
    const capturer = new SnapshotCapturer({
      db,
      rigRepo,
      sessionRegistry: new SessionRegistry(db),
      agentImageLibrary: lib,
      targetRoot: libRoot,
    });
    const addMember = vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember, lib, capturer });

    const res = await post(app, {
      sourceSession: "dev-impl@src-rig",
      rigId: "dst-rig",
      pod: "dev",
      member: "forked",
      keepImage: true,
      imageName: "../escaped",
    });
    expect(res.status).toBe(400);
    const raw = await res.text();
    expect(raw).not.toContain(NATIVE_SECRET);
    expect(JSON.parse(raw)).toMatchObject({
      error: "manifest_invalid",
      details: { name: "../escaped", root: libRoot },
    });
    expect(addMember).not.toHaveBeenCalled();
    expect(existsSync(join(tmp, "escaped"))).toBe(false);
  });

  it("--keep-image returns 500 fork_snapshot_failed for unexpected non-AgentImageError errors", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const lib = new AgentImageLibraryService({ roots: [{ path: libRoot, sourceType: "user_file" }] });
    const capturer = {
      capture: vi.fn(() => {
        throw new Error("disk full");
      }),
    } as unknown as SnapshotCapturer;
    const addMember = vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome));
    const app = buildApp({ addMember, lib, capturer });

    const res = await post(app, {
      sourceSession: "dev-impl@src-rig",
      rigId: "dst-rig",
      pod: "dev",
      member: "forked",
      keepImage: true,
      imageName: "kept",
    });
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "fork_snapshot_failed", message: "disk full" });
    expect(addMember).not.toHaveBeenCalled();
  });

  // 0.8.7: a seat whose rig uses a local agent ref (local:agents/impl) is resolved from the rig's own recorded spec folder,
  // the root its recorded launch recipe holds (as a seat's own launch from that recipe resolves it), not the daemon's
  // working folder. --rig-root stays an explicit override.
  function recordRecipe(rigRoot: string): void {
    const nodeId = (db.prepare("SELECT id FROM nodes WHERE logical_id = 'dev.impl'").get() as { id: string }).id;
    db.prepare("UPDATE nodes SET launch_recipe_json = ? WHERE id = ?").run(JSON.stringify({ version: 1, rigRoot,
      rigSpec: { version: "0.2", name: "src-rig", pods: [{ id: "dev", label: "dev",
        members: [{ id: "impl", agentRef: "local:agents/impl", profile: "default", runtime: "claude-code", cwd: "." }] }] } }), nodeId);
  }
  const launched = () => vi.fn(async () => ({ ok: true as const,
    result: { podId: "p1", podNamespace: "dev", node: { logicalId: "dev.forked", nodeId: "n2", status: "launched", sessionName: "forked@dst" } } } as unknown as AddMemberOutcome));

  it("resolves the source seat's agent ref from its rig's recorded spec folder when no --rig-root is given", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    recordRecipe("/work/specs/src-rig");
    const addMember = launched();
    const res = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(201);
    expect(addMember.mock.calls[0]![3]).toBe("/work/specs/src-rig");
  });

  it("an explicit --rig-root still wins over the recorded spec folder", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    recordRecipe("/work/specs/src-rig");
    const addMember = launched();
    await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked", rigRoot: "/elsewhere" });
    expect(addMember.mock.calls[0]![3]).toBe("/elsewhere");
  });

  it("without a readable recorded spec folder, a refused agent ref says to pass --rig-root", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn(async () => ({ ok: false, code: "preflight_failed",
      errors: ["dev.forked: agent_ref resolution failed: No agent.yaml found at ./agents/impl/agent.yaml"], warnings: [] } as unknown as AddMemberOutcome));
    const res = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(400);
    expect(addMember.mock.calls[0]![3]).toBe(".");
    const body = await res.json() as { errors: string[]; hint?: string };
    expect(body.errors.join("; ")).toContain("pass --rig-root <the rig's spec folder>");
    expect(body.hint).toContain("--rig-root");
  });

  // A refusal that quotes a path (a working folder) can contain the phrase; only the member's own agent-ref failure counts.
  it("a working-folder refusal whose path contains the agent-ref phrase gets no --rig-root hint", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const refusal = "cwd '/tmp/agent_ref resolution failed: x' does not exist for node 'dev.forked'";
    const addMember = vi.fn(async () => ({ ok: false, code: "preflight_failed", errors: [refusal], warnings: [] } as unknown as AddMemberOutcome));
    const res = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    const body = await res.json() as { errors: string[]; hint?: string };
    expect(body.errors).toEqual([refusal]);
    expect(body.hint).toBeUndefined();
  });

  it("a refusal that isn't the local agent ref's gets no --rig-root hint", async () => {
    seedClaudeSource("dev-impl@src-rig", NATIVE_SECRET);
    const addMember = vi.fn(async () => ({ ok: false, code: "preflight_failed",
      errors: ["dev.forked: cwd /nowhere does not exist"], warnings: [] } as unknown as AddMemberOutcome));
    const res = await post(buildApp({ addMember }), { sourceSession: "dev-impl@src-rig", rigId: "dst-rig", pod: "dev", member: "forked" });
    expect(res.status).toBe(400);
    const body = await res.json() as { errors: string[]; hint?: string };
    expect(body.errors).toEqual(["dev.forked: cwd /nowhere does not exist"]);
    expect(body.hint).toBeUndefined();
  });

  it("missing required fields → 400", async () => {
    const app = buildApp({ addMember: vi.fn(async () => ({ ok: true } as unknown as AddMemberOutcome)) });
    const res = await post(app, { sourceSession: "x@y" });
    expect(res.status).toBe(400);
    expect((await res.json() as { error: string }).error).toBe("missing_required_fields");
  });
});
