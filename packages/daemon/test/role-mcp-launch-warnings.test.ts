import { expect, it, vi } from "vitest";
import { createFullTestDb } from "./helpers/test-app.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { PodRepository } from "../src/domain/pod-repository.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { EventBus } from "../src/domain/event-bus.js";
import { NodeLauncher } from "../src/domain/node-launcher.js";
import { StartupOrchestrator } from "../src/domain/startup-orchestrator.js";
import { PodRigInstantiator } from "../src/domain/rigspec-instantiator.js";
import type { RuntimeAdapter } from "../src/domain/runtime-adapter.js";
import type { TmuxAdapter } from "../src/adapters/tmux.js";

it("a successful Pi launch reports the selected role MCP declaration it omitted", async () => {
  const db = createFullTestDb();
  try {
    const rigRepo = new RigRepository(db), sessionRegistry = new SessionRegistry(db), eventBus = new EventBus(db);
    const tmux = {
      createSession: async () => ({ ok: true }), killSession: async () => ({ ok: true }),
      sendText: async () => ({ ok: true }), sendKeys: async () => ({ ok: true }),
      hasSession: async () => true, listSessions: async () => [], listWindows: async () => [],
      listPanes: async () => [{ id: "%1", index: 0, cwd: "/project", width: 80, height: 24, active: true }],
      getPanePid: async () => 4242, getPaneCommand: async () => "pi",
    } as unknown as TmuxAdapter;
    const adapter: RuntimeAdapter = {
      runtime: "pi", listInstalled: async () => [],
      project: vi.fn(async () => ({ projected: [], skipped: [], failed: [] })),
      deliverStartup: async () => ({ delivered: 0, failed: [] }), checkReady: async () => ({ ready: true }),
      launchHarness: async () => ({ ok: true }),
    };
    const root = "/project/role-mcp-rig";
    const agent = `name: impl
version: "1.0.0"
resources:
  runtime_resources:
    - id: tools
      runtime: '*'
      type: mcp_servers
      path: tools.json
profiles:
  default:
    uses:
      runtime_resources: [tools]
`;
    const files: Record<string, string> = { [root + "/agents/impl/agent.yaml"]: agent };
    const inst = new PodRigInstantiator({
      db, rigRepo, podRepo: new PodRepository(db), sessionRegistry, eventBus, tmuxAdapter: tmux,
      nodeLauncher: new NodeLauncher({ db, rigRepo, sessionRegistry, eventBus, tmuxAdapter: tmux }),
      startupOrchestrator: new StartupOrchestrator({ db, sessionRegistry, eventBus, tmuxAdapter: tmux, sleep: async () => {} }),
      adapters: { pi: adapter },
      fsOps: { exists: file => file in files, readFile: file => { if (!(file in files)) throw new Error("fixture file absent"); return files[file]!; } },
    });
    const result = await inst.instantiate(`version: "0.2"
name: role-warning
pods:
  - id: dev
    label: Dev
    members:
      - id: impl
        agent_ref: local:agents/impl
        profile: default
        runtime: pi
        cwd: /project
    edges: []
edges: []
`, root);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, result: { nodes: [{ status: "launched" }] } });
    if (!result.ok) return;
    expect(result.result.warnings?.join(" ")).toContain("role MCP declarations are not supported by pi; no role servers configured.");
    expect(adapter.project).toHaveBeenCalledWith(expect.objectContaining({ entries: [] }), expect.anything());
  } finally { db.close(); }
});
