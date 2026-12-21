// After a compaction the refocus opens with the seat's selected project install and its current workflow packets. The
// hook runs as a harness runs it (JSON on stdin), with a stub `rig` that answers with what the real readers produce:
// `rig context work-install --json` run in process against a fixture workspace, and the daemon's whoami route with
// workflow=1 against a fixture workflow. This shows the emitted context, not what a model does with it.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Command } from "commander";
import { Hono } from "hono";
import { stringify } from "yaml";
import { contextCommand } from "../../cli/src/commands/context.js";
import { migrate } from "../src/db/migrate.js";
import { ALL_MIGRATIONS } from "../src/db/all-migrations.js";
import { EventBus } from "../src/domain/event-bus.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { QueueRepository } from "../src/domain/queue-repository.js";
import { WorkflowRuntime } from "../src/domain/workflow-runtime.js";
import { queueRoutes } from "../src/routes/queue.js";
import { buildCompactCommand, buildPostCompactRestorePrompt, buildPostCompactTurnBoundaryPrompt } from "../src/domain/claude-compaction-enforcer.js";
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";

const PLUGIN = resolve(import.meta.dirname, "../assets/plugins/openrig-core");
const HOOK = join(PLUGIN, "hooks/scripts/refocus.cjs");
const SEAT = "writer@lab";
const HEADER = "POST-COMPACTION CONTEXT:";
// The hook's own bounds (refocus.cjs): install 1,500 bytes, workflow 3,000, plus the block's opening and closing lines.
const BLOCK_MAX_BYTES = 1_500 + 3_000 + 400;

let root: string;
const write = (file: string, value: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, typeof value === "string" ? value : stringify(value));
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "refocus-work-context-"));
  mkdirSync(join(root, "bin"));
  // A stub `rig`: logs each call, answers whoami and work-install with the fixture's real answers, `{}` otherwise.
  writeFileSync(join(root, "bin/rig"), `#!/bin/sh
printf '%s\\n' "$*" >> "$CALLS"
case "$1 $2" in
  "queue whoami") cat "$WHOAMI_FILE"; exit 0;;
  "context work-install") [ -f "$INSTALL_FILE" ] && cat "$INSTALL_FILE"; exit "\${INSTALL_STATUS:-0}";;
  "stream emit") exit 0;;
esac
printf '{}'
`);
  // The real trace reads held-work/candidate JSON from stdin. Drain it before exiting:
  // an early close races the hook's input write and makes spawnSync report EPIPE.
  writeFileSync(join(root, "bin/python"), "#!/bin/sh\ncat >/dev/null\nprintf 'TRACE OK'\n");
  chmodSync(join(root, "bin/rig"), 0o755);
  chmodSync(join(root, "bin/python"), 0o755);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

// --- the readers' real answers ---

/** A workspace catalog: `projects` ids, each with a project.yaml install; `rig` claims the first when set. */
function workspace(projects: string[], opts: { rigClaims?: string; contextFiles?: number; intent?: string; skills?: string[] } = {}) {
  const ws = join(root, "ws");
  write(join(ws, "workspace.yaml"), { schema: "openrig.workspace/v0alpha1", projects: projects.map((id, index) => ({
    id, root: id, ...(opts.rigClaims && index === 0 ? { rigs: [opts.rigClaims] } : {}) })) });
  for (const id of projects) {
    const context = Array.from({ length: opts.contextFiles ?? 2 }, (_, index) => `docs/ctx-${index}.md`);
    for (const file of context.slice(0, -1)) write(join(ws, id, file), `# ${file}\n`);
    write(join(ws, id, "SPEC.md"), `---\nintent: ${opts.intent ?? `Ship ${id} so its users can publish accurate guides.`}\n---\n# ${id}\n`);
    write(join(ws, id, "project.yaml"), { schema: "openrig.project/v0alpha1", kind: "project", id, install: {
      intent: "SPEC.md", context, ...(opts.skills ? { skills: opts.skills } : {}),
      worlds: [{ ref: `${id}/world`, profiles: { claude: "claude-restore", codex: "codex-restore" } }] } });
  }
  return ws;
}

/** `rig context work-install --json` as the CLI prints it, run in process with the hook's arguments. */
async function workInstall(ws: string, args: string[] = []) {
  vi.stubEnv("OPENRIG_HOME", join(root, "home"));
  vi.stubEnv("OPENRIG_WORKSPACE_ROOT", ws);
  vi.stubEnv("OPENRIG_WORKSPACE_CATALOG_PATH", "");
  vi.stubEnv("OPENRIG_CONTEXT_ROOT", join(root, "context"));
  vi.stubEnv("OPENRIG_CONTEXT_SYSTEM_WORLD", "disabled");
  vi.stubEnv("OPENRIG_SESSION_NAME", SEAT);
  mkdirSync(join(root, "context"), { recursive: true });
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const saved = process.exitCode;
  process.exitCode = undefined;
  try {
    const command = new Command().exitOverride();
    command.addCommand(contextCommand());
    await command.parseAsync(["node", "rig", "context", "work-install", "--json", "--cwd", root, ...args]);
    const status = process.exitCode ?? 0;
    writeFileSync(join(root, "install.json"), log.mock.calls.map((call) => call.join(" ")).join("\n"));
    return { status, answer: JSON.parse(readFileSync(join(root, "install.json"), "utf8")) };
  } finally {
    process.exitCode = saved;
    log.mockRestore();
    error.mockRestore();
    vi.unstubAllEnvs();
  }
}

const flow = (contextRefs: string[] | null, evidenceRef?: string) => `workflow:
  id: guide-flow
  version: 1
${contextRefs ? `  context_refs:\n${contextRefs.map((ref) => `    - ${ref}`).join("\n")}\n` : ""}  entry:
    role: writer
  roles:
    writer:
      preferred_targets:
        - ${SEAT}
    reader:
      preferred_targets:
        - reader@lab
  steps:
    - id: draft
      actor_role: writer
      objective: Draft the guide from the agreed outline
${evidenceRef ? `      acceptance:\n        candidate: guide-draft-1\n        verdicts: [CLEAR]\n        evidence_ref: ${JSON.stringify(evidenceRef)}\n` : ""}      allowed_exits:
        - handoff
    - id: review
      actor_role: reader
      allowed_exits:
        - done
  invariants:
    allowed_exits:
      - handoff
      - done
`;

/** The daemon's whoami answer with workflow=1 for SEAT, after starting `instances` workflows. */
async function daemonWhoami(instances: number, opts: { guidance?: "selected" | "unselected"; teachingLines?: number; evidenceRef?: string; heldSummary?: string } = {}) {
  const db = createAllMigrationsTestDb();
  try {
    migrate(db, ALL_MIGRATIONS);
    const bus = new EventBus(db);
    db.prepare("INSERT INTO rigs (id, name) VALUES ('r-1', 'lab')").run();
    const queueRepo = new QueueRepository(db, bus, { validateRig: () => true });
    queueRepo.attachOutbox(new OutboxHandler(db));
    if (opts.heldSummary) await queueRepo.create({ sourceSession: "lead@lab", destinationSession: SEAT,
      body: "Continue the waiting work.", summary: opts.heldSummary });
    const runtime = new WorkflowRuntime({ exceptionDial: { hostDefault: () => null, humanFallbackSeat: "human@host" }, db, eventBus: bus, queueRepo });
    const method = join(root, "method");
    const teaching = Array.from({ length: opts.teachingLines ?? 1 }, (_, index) => `Write from the outline, step ${index}. Keep the reader's question in view.`).join("\n");
    write(join(method, "method.md"), `# Method\n\n## Components\n\n### draft.write\n\n${teaching}\n\n### draft.judge\n\nJudge accuracy. Stop at the original promise.\n`);
    write(join(method, "project.yaml"), { sdlc: { catalog: { address: `${join(method, "method.md")}#components` },
      components: [{ id: "draft.write", owner: SEAT }, { id: "draft.judge", owner: "reader@lab" }] } });
    write(join(method, "SPEC.md"), "---\nintent: Publish one accurate guide.\n---\n");
    write(join(method, "flow.yaml"), flow(opts.guidance === "unselected" ? null : [join(method, "project.yaml")], opts.evidenceRef));
    for (let index = 0; index < instances; index++) {
      await runtime.instantiate({ specPath: join(method, "flow.yaml"), rootObjective: `guide ${index}`, createdBySession: "lead@lab" });
    }
    const app = new Hono();
    app.use("*", async (c, next) => {
      c.set("queueRepo" as never, queueRepo as never);
      c.set("workflowRuntime" as never, runtime as never);
      await next();
    });
    app.route("/api/queue", queueRoutes());
    const answer = await (await app.request(`/api/queue/whoami?session=${encodeURIComponent(SEAT)}&held=1&workflow=1`)).json();
    writeFileSync(join(root, "whoami.json"), JSON.stringify(answer));
    return answer as { workflowPackets: { packets: Array<{ instanceId: string; packetId: string; continuation: string | null }> } };
  } finally {
    db.close();
  }
}

// --- the hook as the harness runs it ---

function hook(runtime: "claude" | "codex", event: string, prompt = "next", env: NodeJS.ProcessEnv = {}) {
  const transcript = join(root, "transcript.jsonl");
  if (!existsSync(transcript)) writeFileSync(transcript, "");
  const result = spawnSync(process.execPath, [HOOK, "--runtime", runtime], {
    input: JSON.stringify({ hook_event_name: event, session_id: "occupant", transcript_path: transcript, prompt }),
    encoding: "utf8", timeout: 20_000,
    env: {
      PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, OPENRIG_HOME: join(root, "home"), OPENRIG_SESSION_NAME: SEAT,
      OPENRIG_SEAT_PROJECT_DIR: root, OPENRIG_REFOCUS_TREES: "both", OPENRIG_TOPOLOGY_ROOT: root, OPENRIG_WORKSPACE_ROOT: root,
      PYTHON: join(root, "bin/python"), CALLS: join(root, "calls"), WHOAMI_FILE: join(root, "whoami.json"),
      INSTALL_FILE: join(root, "install.json"), ...env,
    },
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string : "";
}
const afterCompaction = (runtime: "claude" | "codex" = "claude", env: NodeJS.ProcessEnv = {}) => {
  expect(hook(runtime, "PostCompact", "", env)).toBe("");
  return hook(runtime, "UserPromptSubmit", "next", env);
};
const calls = () => existsSync(join(root, "calls")) ? readFileSync(join(root, "calls"), "utf8").trim().split("\n") : [];
/** The work-context block: from its opening line up to the blank line that ends it. */
const block = (text: string) => {
  const start = text.indexOf(HEADER);
  if (start < 0) return "";
  const end = text.indexOf("\n\n", start);
  return text.slice(start, end < 0 ? undefined : end);
};

describe("post-compaction work context", () => {
  it("a selected project with one workflow packet: the install summary and the packet's step and guidance, read once each", async () => {
    // Two catalog projects: this rig's catalog entry selects alpha.
    const ws = workspace(["alpha", "beta"], { rigClaims: "lab", skills: ["guide-writing"] });
    const install = await workInstall(ws);
    expect(install.answer.position).toMatchObject({ projectId: "alpha", selectedBy: "rig" });
    const whoami = await daemonWhoami(1);
    const [packet] = whoami.workflowPackets.packets;

    const text = afterCompaction();
    const summary = block(text);
    expect(text.indexOf(HEADER)).toBeLessThan(text.indexOf("TRACE OK"));
    expect(summary).toContain(`Project install: alpha at ${install.answer.position.projectRoot} (selected by this rig's catalog entry).`);
    expect(summary).toContain("Intent (SPEC.md): Ship alpha so its users can publish accurate guides.");
    expect(summary).toContain("Context files: docs/ctx-0.md; absent: docs/ctx-1.md");
    expect(summary).toContain("Project skills: guide-writing");
    expect(summary).toContain("World alpha/world (project): rig context profile alpha/world --situation post-compaction --runtime claude --profile claude-restore");
    expect(summary).toContain("The full install, every file's text: rig context work-install --project alpha --deliver");
    expect(summary).toContain(`Workflow packet: guide-flow@1 instance ${packet!.instanceId}, packet ${packet!.packetId} (pending), step draft (writer).`);
    expect(summary).toContain("Objective: Draft the guide from the agreed outline");
    expect(summary).toContain(`Close it with: rig workflow project --instance ${packet!.instanceId} --current-packet ${packet!.packetId} --exit <handoff|waiting|done|failed>`);
    expect(summary).toContain("Workflow method: Selected teaching preview draft.write (owner match");
    expect(summary).toContain("Write from the outline, step 0.");
    expect(summary).not.toContain("Guidance cut here");
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
    // One whoami serves the trace, the role and the packets; one work-install from the seat's launch folder.
    expect(calls().filter((call) => call.startsWith("queue whoami"))).toEqual(["queue whoami --json --held-work --workflow-packets"]);
    expect(calls().filter((call) => call.startsWith("context "))).toEqual([`context work-install --json --cwd ${root}`]);
  });

  it("several projects and nothing selects one: names them with the command for each, and chooses none", async () => {
    const ws = workspace(["alpha", "beta"]);
    const install = await workInstall(ws);
    expect(install.status).toBe(1);
    expect(install.answer.error).toMatchObject({ code: "project_required", candidates: ["alpha", "beta"] });
    await daemonWhoami(1);
    const summary = block(afterCompaction());
    expect(summary).toContain("Project install: not selected. multiple projects are declared; select one with --project. This summary doesn't choose one");
    expect(summary).toContain("  rig context work-install --project alpha\n  rig context work-install --project beta");
    expect(summary).not.toMatch(/Project install: (alpha|beta) at/);
    expect(summary).not.toContain("Intent (");
  });

  it("two current packets: both listed with their steps and guidance commands, no guidance expanded and none chosen", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab" }));
    const whoami = await daemonWhoami(2);
    const summary = block(afterCompaction("codex"));
    expect(summary).toContain("Workflow packets: you hold 2 current packets. This summary doesn't choose between them");
    for (const packet of whoami.workflowPackets.packets) {
      expect(summary).toContain(`instance ${packet.instanceId}, packet ${packet.packetId} (pending), step draft (writer). Objective: Draft the guide from the agreed outline`);
      expect(summary).toContain(`Guidance: rig workflow guidance '${packet.instanceId}' --packet '${packet.packetId}' --full`);
    }
    expect(summary).not.toContain("Workflow method:");
    expect(summary).not.toContain("Close it with:");
    // Codex gets its own runtime's profile.
    expect(summary).toContain("--runtime codex --profile codex-restore");
  });

  it("no project and no workflow packet: one plain line", async () => {
    const ws = join(root, "bare");
    mkdirSync(ws);
    const install = await workInstall(ws);
    expect(install.answer.position).toMatchObject({ projectId: null, selectedBy: "workspace" });
    write(join(root, "whoami.json"), JSON.stringify({ currentWork: null, currentWorkBasis: "none", workflowPackets: { packets: [], omitted: 0, rowsTruncated: false, unknowns: [] } }));
    const text = afterCompaction();
    const summary = block(text);
    expect(summary.split("\n")).toHaveLength(1);
    expect(summary).toBe(`${HEADER} no project is selected (no catalog entry or project.yaml in ${install.answer.position.workspaceRoot}), and this seat holds no current workflow packet; \`rig context work-install\` lists the System World to re-enter.`);
    expect(text).toContain("TRACE OK");
  });

  it("missing or unavailable guidance is said plainly, and the refocus is still delivered and not retried", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab" }));
    await daemonWhoami(1, { guidance: "unselected" });
    expect(block(afterCompaction())).toMatch(/Guidance: no SDLC guidance is selected for this workflow \(rig workflow guidance \S+ --packet \S+ --full\)\./);

    // The guidance reader failed in the daemon.
    const whoami = JSON.parse(readFileSync(join(root, "whoami.json"), "utf8"));
    whoami.workflowPackets.packets[0].guidance = { state: "unavailable", reason: "catalog unreadable", expansionCommand: "rig workflow guidance wf-1 --packet q-1" };
    writeFileSync(join(root, "whoami.json"), JSON.stringify(whoami));
    expect(block(afterCompaction())).toContain("Guidance: unavailable (catalog unreadable). Retry: rig workflow guidance wf-1 --packet q-1");

    // An older daemon that doesn't answer workflow=1, and a work-install that fails outright.
    delete whoami.workflowPackets;
    writeFileSync(join(root, "whoami.json"), JSON.stringify(whoami));
    rmSync(join(root, "install.json"));
    const text = afterCompaction("claude", { INSTALL_STATUS: "1" });
    const summary = block(text);
    expect(summary).toContain("Project install: unknown (rig context work-install exited 1 with no JSON answer). Run `rig context work-install` to see it.");
    expect(summary).toContain("Workflow packets: unknown (the daemon's answer carried no workflow packets; it may predate them).");
    expect(summary).not.toContain("no current workflow packet");
    expect(text).toContain("TRACE OK");
    const state = JSON.parse(readFileSync(join(root, "home/refocus", `${SEAT}__occupant.json`), "utf8"));
    expect(state.pendingOn, state.pendingFailure).toBeUndefined();
    expect(state.pendingFailure).toBeUndefined();
  });

  it("the trace fixture consumes held-work stdin before exiting, even when the evidence exceeds a pipe buffer", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab" }));
    await daemonWhoami(0, { heldSummary: "Waiting work ".repeat(32_768) });
    const answer = JSON.parse(readFileSync(join(root, "whoami.json"), "utf8"));
    expect(Buffer.byteLength(JSON.stringify(answer.heldAndPendingWork))).toBeGreaterThan(256 * 1024);
    const text = afterCompaction();
    expect(text).toContain("TRACE OK");
    expect(text).not.toContain("TRACE GAP");
    const state = JSON.parse(readFileSync(join(root, "home/refocus", `${SEAT}__occupant.json`), "utf8"));
    expect(state.pendingOn, state.pendingFailure).toBeUndefined();
    expect(state.pendingFailure).toBeUndefined();
    expect(hook("claude", "UserPromptSubmit")).toBe("");
  });

  it("keeps each part within its byte bound and says where the rest is", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab", contextFiles: 40, intent: "x".repeat(2_000),
      skills: Array.from({ length: 30 }, (_, index) => `skill-${index}`) }));
    const whoami = await daemonWhoami(1, { teachingLines: 30 });
    const [packet] = whoami.workflowPackets.packets;
    for (const runtime of ["claude", "codex"] as const) {
      const text = afterCompaction(runtime);
      const summary = block(text);
      expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
      expect(summary).toMatch(/Intent \(SPEC\.md\): x{300,399}…/);
      expect(summary).toContain("and 31 more (rig context work-install --project alpha)");
      expect(summary).toContain("and 18 more (rig context work-install --project alpha)");
      expect(summary).toContain(`[Guidance cut here: `);
      expect(summary).toContain(`Read them all before acting: rig workflow guidance '${packet!.instanceId}' --packet '${packet!.packetId}' --full]`);
      expect(summary).toContain("If a project, world, profile or packet is missing or ambiguous");
      // Codex keeps its 2,500-token output: the summary at the front survives the shortening.
      if (runtime === "codex") expect(Buffer.byteLength(text)).toBeLessThanOrEqual(10_000);
    }
  });

  it("prints an acceptance-gated close command whole, never cut, or says where it is when it is too long to show", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab" }));
    // A long quoted evidence path makes the close command run past 400 characters; it is still printed exactly.
    const long = `proof/review receipts/${"release-candidate-evidence/".repeat(14)}accepted review.md`;
    const [gated] = (await daemonWhoami(1, { evidenceRef: long })).workflowPackets.packets;
    expect(gated!.continuation!.length).toBeGreaterThan(400);
    expect(gated!.continuation).toContain(`--acceptance-evidence-ref '${long}'`);
    const close = block(afterCompaction()).split("\n").filter((line) => line.includes("Close"));
    expect(close).toEqual([`  Close it with: ${gated!.continuation}`]);

    // Past the command's own bound (1,500 bytes) the line names the omission and the command that prints it whole.
    const huge = `proof/${"evidence-folder-with-a-long-name/".repeat(48)}review.md`;
    const [tooLong] = (await daemonWhoami(1, { evidenceRef: huge })).workflowPackets.packets;
    expect(Buffer.byteLength(tooLong!.continuation!)).toBeGreaterThan(1_500);
    const summary = block(afterCompaction());
    expect(summary.split("\n").filter((line) => line.includes("Close"))).toEqual([
      `  Close command: too long to show here (${Buffer.byteLength(tooLong!.continuation!)} bytes). \`rig workflow show ${tooLong!.instanceId}\` prints it whole as packet ${tooLong!.packetId}'s action.`,
    ]);
    expect(summary).not.toContain("--acceptance-evidence-ref");
    expect(Buffer.byteLength(summary)).toBeLessThanOrEqual(BLOCK_MAX_BYTES);
  });

  it("only after a compaction: an on-demand refocus carries no work context and asks for nothing more", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab" }));
    await daemonWhoami(1);
    const text = hook("claude", "UserPromptSubmit", "next", { OPENRIG_REFOCUS_NOW: "1" });
    expect(text).toContain("REFOCUS (on demand)");
    expect(text).not.toContain(HEADER);
    expect(calls()).toEqual(["queue whoami --json --held-work"]);
  });

  it("arrives with the managed restore request, not with the turn boundary before it", async () => {
    await workInstall(workspace(["alpha"], { rigClaims: "lab" }));
    await daemonWhoami(1);
    writeFileSync(join(root, "transcript.jsonl"), JSON.stringify({ sessionId: "occupant", cwd: root, message: { role: "user", content: "Continue." } }) + "\n");
    const prepare = spawnSync(process.execPath, [join(PLUGIN, "skills/claude-compaction-restore/scripts/precompact-hook.mjs")], {
      input: JSON.stringify({ hook_event_name: "PreCompact", trigger: "manual", session_id: "occupant", transcript_path: join(root, "transcript.jsonl"),
        custom_instructions: buildCompactCommand("").slice("/compact ".length) }),
      env: { ...process.env, PATH: `${join(root, "bin")}:${process.env.PATH}`, HOME: root, OPENRIG_HOME: join(root, "home"), OPENRIG_SESSION_NAME: SEAT,
        CLAUDE_CONFIG_DIR: join(root, ".claude"), CALLS: join(root, "calls"),
        OPENRIG_COMPACTION_OUT_ROOT: join(root, "packets"), RIGGED_HOME: undefined },
      encoding: "utf8", timeout: 15_000,
    });
    expect(prepare.status, prepare.stderr).toBe(0);
    expect(hook("claude", "PostCompact", "")).toBe("");
    expect(hook("claude", "UserPromptSubmit", buildPostCompactTurnBoundaryPrompt())).toBe("");
    const restore = buildPostCompactRestorePrompt({ sessionName: SEAT, openrigHome: join(root, "home") });
    expect(restore).toContain("That delivery opens with a short summary of your selected project's install and your current workflow packet");
    const text = hook("claude", "UserPromptSubmit", restore);
    expect(text).toContain("REFOCUS (just compacted");
    expect(block(text)).toContain("Project install: alpha at");
    expect(block(text)).toContain("Workflow packet: guide-flow@1");
  });
});
