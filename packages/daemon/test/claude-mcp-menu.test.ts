// Supplied menu captures and modeled process/input execution; no native Claude approval input.
import { Hono } from "hono";
import { serve } from "@hono/node-server";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { TmuxAdapter } from "../src/adapters/tmux.js";
import { ClaudeCodeAdapter } from "../src/adapters/claude-code-adapter.js";
import { AgentActivityStore } from "../src/domain/agent-activity-store.js";
import { EventBus } from "../src/domain/event-bus.js";
import { assessNativeResumeProbe } from "../src/domain/native-resume-probe.js";
import { attachAgentActivity, getNodeInventory } from "../src/domain/node-inventory.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { SeatDeliveryGuard, resolveGuardTarget } from "../src/domain/seat-delivery-guard.js";
import { SessionRegistry } from "../src/domain/session-registry.js";
import { classifyPaneActivity, mapPaneState, probeSessionActivity, SessionTransport } from "../src/domain/session-transport.js";
import { SeatStructuralActivityService } from "../src/domain/seat-structural-activity-service.js";
import { transportRoutes } from "../src/routes/transport.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { CLAUDE_MCP_SERVER_PROMPT, CLAUDE_MCP_SERVER_PROMPT_MCP_JSON, CLAUDE_MCP_SERVER_PROMPT_NUMBERED, MINE_PROMPT_REASON } from "./fixtures/claude-mcp-server-prompt.js";

const oldMenu = `  2 new MCP servers found in .mcp.json
  Select any you wish to enable.

  MCP servers may execute code or access system resources. All tool calls
  require approval. Learn more in the MCP documentation.

  ❯ [✔] dummy1
    [✔] dummy2
 Space to select · Enter to confirm · Esc to reject all`;
const newMenu = oldMenu.replace("in .mcp.json", "in this project")
  .replace(" Space to select · Enter to confirm · Esc to reject all", "       Enable selected\n Space to select · Esc to reject all");
const rule = "─".repeat(60);
const composer = `Claude Code v2.1.303\n${rule}\n❯ \n${rule}\n  ⏵⏵ accept edits on (shift+tab to cycle)`;
const frames = [
  { id: "old-current-MCP", pane: oldMenu },
  { id: "2.1.303-current-MCP", pane: newMenu },
  { id: "genuine-composer", pane: composer },
  { id: "old-MCP-history-before-composer", pane: `${oldMenu}\n\n${composer}` },
  { id: "new-MCP-history-before-composer", pane: `${newMenu}\n\n${composer}` },
  { id: "ordinary-current-permission", pane: "Do you want to proceed?\n❯ 1. Yes\n  2. No\nEnter to select · ↑/↓ to navigate · Esc to cancel" },
  { id: "MCP-prose-before-composer", pane: `The project has new MCP servers. Select any you wish to enable.\n\n${composer}` },
  { id: "clipped-new-MCP", pane: newMenu.split("\n").slice(0, 3).join("\n") },
  { id: "current-checkbox-cursor-without-normal-composer", pane: "Choose\n❯ [✔] option\nSpace to select · Esc to reject all" },
  // The prompt for one new server (fixtures/claude-mcp-server-prompt.ts), and the same prompt answered with Claude's input box below it.
  { id: "2.1.316-single-MCP", pane: CLAUDE_MCP_SERVER_PROMPT },
  { id: "2.1.220-single-MCP", pane: CLAUDE_MCP_SERVER_PROMPT_NUMBERED },
  { id: "mcp.json-single-MCP", pane: CLAUDE_MCP_SERVER_PROMPT_MCP_JSON },
  { id: "single-MCP-history-before-composer", pane: `${CLAUDE_MCP_SERVER_PROMPT}\n\n${composer}` },
];
const singleServer: Record<string, string> = {
  "2.1.316-single-MCP": "New MCP server found in this project: mine",
  "2.1.220-single-MCP": "New MCP server found in this project: mine",
  "mcp.json-single-MCP": "New MCP server found in .mcp.json: mine",
};
const cleanup: Array<() => void | Promise<void>> = [];
const records: unknown[] = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); });
afterAll(() => {
  const dir = process.env.CHECKPOINT_OUTPUT;
  if (!dir) return;
  mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, "observations.json"), JSON.stringify(records, null, 2) + "\n");
});

describe("current Claude MCP menus through assessment, readiness and HTTP send", () => {
  it.each(frames)("$id", async frame => {
    const db = cloneAllMigrationsTestDb(); cleanup.push(() => db.close());
    db.exec(`INSERT INTO rigs(id,name) VALUES ('rig','test');
      INSERT INTO nodes(id,rig_id,logical_id,runtime) VALUES ('node','rig','worker','claude-code');
      INSERT INTO bindings(id,node_id,tmux_session,tmux_pane) VALUES ('binding','node','worker@test','%1');
      INSERT INTO sessions(id,node_id,session_name,status) VALUES ('session','node','worker@test','running');
      INSERT INTO occupant_tenures(id,node_id,generation_ordinal,generation_uuid,kind) VALUES ('generation','node',1,'g1','fresh');`);
    const guard = new SeatDeliveryGuard(db, name => resolveGuardTarget(db, name)); guard.recoverActivation();
    let staged = "", command = "claude";
    const effects: Array<{ kind: string; argv: string[]; text?: string }> = [];
    const tmux = new TmuxAdapter(async () => "", {
      writeFile: async (_path, text) => { staged = text; }, unlink: async () => {}, tmpName: () => "/fixture/input", bufferName: () => "input",
    }, async argv => {
      if (argv[1] === "paste-buffer") effects.push({ kind: "paste", argv: [...argv], text: staged });
      if (argv[1] === "send-keys") effects.push({ kind: "keys", argv: [...argv] });
      return "";
    });
    tmux.deliveryGuard = guard;
    vi.spyOn(tmux, "probeSession").mockResolvedValue({ state: "present" });
    vi.spyOn(tmux, "listPanes").mockResolvedValue([{ id: "%1" } as never]);
    vi.spyOn(tmux, "getPaneCommand").mockImplementation(async () => command);
    vi.spyOn(tmux, "getPanePid").mockResolvedValue(null);
    vi.spyOn(tmux, "capturePaneContent").mockResolvedValue(frame.pane);
    const fsError = () => { throw new Error("unexpected filesystem effect"); };
    const adapter = new ClaudeCodeAdapter({ tmux, fsOps: {
      exists: () => false, readFile: fsError, writeFile: fsError, mkdirp: fsError, copyFile: fsError,
    }, listProcesses: () => [], sleep: async () => {} });
    const binding = { id: "binding", nodeId: "node", tmuxSession: "worker@test", tmuxWindow: null, tmuxPane: "%1",
      cmuxWorkspace: null, cmuxSurface: null, updatedAt: "", cwd: "/fixture" };
    const assessments = [
      { paneCommand: "bash", verified: false }, { paneCommand: "bash", verified: true }, { paneCommand: "claude", verified: false },
    ].map(input => ({ ...input, result: assessNativeResumeProbe({ runtime: "claude-code", paneContent: frame.pane,
      paneCommand: input.paneCommand, ...(input.verified ? { claudeResumeIdentityVerified: true } : {}) }) }));
    const readiness: unknown[] = [];
    for (const paneCommand of ["bash", "claude"]) { command = paneCommand; readiness.push({ paneCommand, result: await adapter.checkReady(binding) }); }
    command = "claude";
    const now = new Date("2026-10-19T19:30:00Z");
    const eventBus = new EventBus(db), activity = new AgentActivityStore({ db, eventBus });
    const transport = new SessionTransport({ db, rigRepo: new RigRepository(db), sessionRegistry: new SessionRegistry(db), tmuxAdapter: tmux,
      eventBus, agentActivityStore: activity, now: () => now, sleep: async () => {} });
    const app = new Hono();
    app.use("*", async (c, next) => { c.set("sessionTransport" as never, transport); await next(); });
    app.route("/api/transport", transportRoutes());
    const server = serve({ fetch: app.fetch, port: 0, hostname: "127.0.0.1" }) as Server;
    cleanup.push(() => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close(error => error ? reject(error) : resolve()); }));
    await new Promise<void>(resolve => server.once("listening", resolve));
    const { port } = server.address() as AddressInfo;
    const sends: Array<{ hook: string; status: number; body: { ok: boolean; reason?: string }; effects: typeof effects }> = [];
    for (const hook of ["none", "running", "permission"] as const) {
      if (hook !== "none") activity.recordHookEvent({ runtime: "claude-code", sessionName: "worker@test",
        hookEvent: hook === "running" ? "UserPromptSubmit" : "Notification", ...(hook === "permission" ? { subtype: "permission_prompt" } : {}), occurredAt: now.toISOString() });
      effects.length = 0;
      const response = await fetch(`http://127.0.0.1:${port}/api/transport/send`, { method: "POST",
        headers: { "content-type": "application/json", "x-openrig-session": "sender@test" },
        body: JSON.stringify({ session: "worker@test", text: "ordinary status update" }) });
      const body = await response.json();
      sends.push({ hook, status: response.status, body, effects: structuredClone(effects) });
    }
    const classified = classifyPaneActivity(frame.pane, { runtime: "claude-code" });
    const structural = await new SeatStructuralActivityService(tmux).pollSeat("worker@test");
    // startup.ts's permission reader calls this seam with the seat's runtime, claude-code here. (It once passed codex for every seat.)
    const startupActivity = await probeSessionActivity({ sessionName: "worker@test", runtime: "claude-code", attachmentType: "tmux", tmuxAdapter: tmux, now });
    const startupPermission = startupActivity.state === "unknown" ? null
      : startupActivity.state === "needs_input" && ["permission_prompt", "selection_prompt"].includes(startupActivity.reason);
    const inventory = await attachAgentActivity(getNodeInventory(db, "rig"), { tmuxAdapter: tmux, captureFallback: true, now });
    records.push({ id: frame.id, pane: frame.pane, assessments, readiness, classifier: classified, structural, startupPermission,
      inventory: inventory.map(x => x.agentActivity), sends });
    const currentMcp = frame.id === "old-current-MCP" || frame.id === "2.1.303-current-MCP" || frame.id in singleServer;
    for (const { hook, status, body, effects } of sends) {
      const currentSelection = currentMcp || frame.id === "ordinary-current-permission";
      const blocked = hook === "permission" || ((hook === "none" || hook === "running") && currentSelection);
      expect(body.ok).toBe(!blocked);
      expect(status).toBe(blocked ? 409 : 200);
      expect(effects.map(x => x.kind)).toEqual(blocked ? [] : ["paste", "keys"]);
      if (blocked) expect(body).toMatchObject({ ok: false, reason: "target_needs_input" });
      else {
        expect(effects[0]?.text).toBe("ordinary status update");
        expect(effects[1]?.argv.at(-1)).toBe("Enter");
      }
    }
    const assessmentCodes: Record<string, string[]> = {
      "old-current-MCP": ["mcp_gate", "mcp_gate", "mcp_gate"],
      "2.1.303-current-MCP": ["mcp_gate", "mcp_gate", "mcp_gate"],
      "genuine-composer": ["active_runtime", "active_runtime", "active_runtime"],
      "old-MCP-history-before-composer": ["mcp_gate", "mcp_gate", "mcp_gate"], // Retained legacy probe limit.
      "new-MCP-history-before-composer": ["active_runtime", "active_runtime", "active_runtime"],
      "ordinary-current-permission": ["returned_to_shell", "verified_native_identity", "active_runtime"],
      "MCP-prose-before-composer": ["active_runtime", "active_runtime", "active_runtime"],
      "clipped-new-MCP": ["returned_to_shell", "returned_to_shell", "active_runtime"],
      "current-checkbox-cursor-without-normal-composer": ["returned_to_shell", "verified_native_identity", "active_runtime"],
      "2.1.316-single-MCP": ["mcp_gate", "mcp_gate", "mcp_gate"],
      "2.1.220-single-MCP": ["mcp_gate", "mcp_gate", "mcp_gate"],
      "mcp.json-single-MCP": ["mcp_gate", "mcp_gate", "mcp_gate"],
      "single-MCP-history-before-composer": ["active_runtime", "active_runtime", "active_runtime"],
    };
    expect(assessments.map(x => x.result.code)).toEqual(assessmentCodes[frame.id]);
    if (currentMcp) expect(assessments.map(x => x.result.status)).toEqual(["inconclusive", "inconclusive", "inconclusive"]);
    const ready = readiness as Array<{ result: { ready: boolean; code?: string } }>;
    expect(ready.map(x => x.result.ready)).toEqual(currentMcp || frame.id === "old-MCP-history-before-composer" ? [false, false]
      : ["ordinary-current-permission", "clipped-new-MCP", "current-checkbox-cursor-without-normal-composer"].includes(frame.id) ? [false, true] : [true, true]);
    if (currentMcp) expect(classified).toMatchObject({ state: "attention", reason: "selection_prompt" });
    // The prompt for one server is read as that prompt, whatever its version draws (numbers or not, the focus anywhere): it names
    // the server, for the person and the startup that waits on them, and never reads as ready, idle or a timeout.
    if (frame.id in singleServer) {
      expect(classified.evidence).toBe(singleServer[frame.id]);
      expect(assessments.map(x => x.result.detail)).toEqual([MINE_PROMPT_REASON, MINE_PROMPT_REASON, MINE_PROMPT_REASON]);
      expect(ready.map(x => x.result)).toEqual([
        { ready: false, code: "mcp_gate", reason: MINE_PROMPT_REASON }, { ready: false, code: "mcp_gate", reason: MINE_PROMPT_REASON }]);
      expect(inventory[0]?.agentActivity).toMatchObject({ state: "needs_input", reason: "selection_prompt" });
    }
    // The menu for several servers keeps its reason.
    if (frame.id === "old-current-MCP" || frame.id === "2.1.303-current-MCP") {
      expect(assessments.map(x => x.result.detail)).toEqual(Array(3).fill(
        "Claude is waiting for project MCP server approval before the session can become interactive."));
    }
    expect(structural).toMatchObject({ state: classified.state, reason: classified.reason });
    expect(inventory).toHaveLength(1);
    expect(inventory[0]?.agentActivity).toMatchObject({ state: mapPaneState(classified.state), reason: classified.reason });
    expect(startupPermission).toBe(currentMcp || frame.id === "ordinary-current-permission" ? true
      : ["clipped-new-MCP", "current-checkbox-cursor-without-normal-composer"].includes(frame.id) ? null : false);
  });
});

// The menu stays current when selection moves, but prose/partial structures do not acquire a veto.
describe("MCP menu structure and history boundaries", () => {
  const variants = [
    ["old unchecked", oldMenu.replaceAll("[✔]", "[ ]"), true],
    ["new unchecked", newMenu.replaceAll("[✔]", "[ ]"), true],
    ["second checkbox", newMenu.replace("❯ [✔] dummy1", "  [✔] dummy1").replace("[✔] dummy2", "❯ [ ] dummy2"), true],
    ["enable action", newMenu.replace("❯ [✔] dummy1", "  [✔] dummy1").replace("Enable selected", "❯ Enable selected"), true],
    ["CRLF and trailing blanks", newMenu.replaceAll("\n", "\r\n") + "\r\n ", true],
    ["single server", newMenu.replace("2 new", "1 new").replace("    [✔] dummy2\n", ""), true],
    ["wrong heading", newMenu.replace("new MCP servers", "new plugins"), false],
    ["missing instruction", newMenu.replace("Select any you wish to enable.", ""), false],
    ["missing warning", newMenu.replace("MCP servers may execute code or access system resources. All tool calls\n  require approval. Learn more in the MCP documentation.", ""), false],
    ["no checkbox items", newMenu.replace(/.*\[✔\].*\n/g, ""), false],
    ["unknown footer", newMenu.replace("Space to select · Esc to reject all", "Enter to continue"), false],
    ["no footer", newMenu.split("\n").slice(0, -1).join("\n"), false],
    ["menu followed by composer", newMenu + "\n" + composer, false],
    ["menu followed by composer draft", newMenu + "\n" + composer.replace("❯ ", "❯ a draft"), false],
  ] as const;
  it.each(variants)("%s", (_name, pane, current) => {
    const classification = classifyPaneActivity(pane, { runtime: "claude-code" });
    const noRuntime = classifyPaneActivity(pane); // Full inventory's structural poller omits a runtime.
    expect(classification.reason === "selection_prompt").toBe(current);
    expect(noRuntime.reason === "selection_prompt").toBe(current);
    const assessment = assessNativeResumeProbe({ runtime: "claude-code", paneCommand: "claude", paneContent: pane, claudeResumeIdentityVerified: true });
    expect(assessment.status).toBe(current ? "inconclusive" : "resumed");
    if (current) expect(assessment.code).toBe("mcp_gate");
  });
});

// The prompt for one new server: its heading, the three choices with one focused, and only its footer below them. The
// footer's words aren't matched (they are Claude's key hints), so these vary it; prose, a part of the prompt or a prompt
// Claude has moved on from does not acquire a veto.
describe("the prompt for one new MCP server: structure and history boundaries", () => {
  const single = CLAUDE_MCP_SERVER_PROMPT;
  const noFooter = single.split("\n").slice(0, -2).join("\n");
  const reasonFor = (server: string) =>
    `Claude is asking whether to use the project's MCP server "${server}"; answer in the seat's terminal. OpenRig doesn't answer it for you.`;
  const variants: Array<[string, string, boolean, string | null]> = [
    ["2.1.316: no numbers, the last choice focused", single, true, reasonFor("mine")],
    ["the focus moved to the first choice", single.replace("    Use this MCP server", "  ❯ Use this MCP server")
      .replace("  ❯ Continue without", "    Continue without"), true, reasonFor("mine")],
    ["2.1.220: numbered", CLAUDE_MCP_SERVER_PROMPT_NUMBERED, true, reasonFor("mine")],
    ["the .mcp.json heading, the older order and footer", CLAUDE_MCP_SERVER_PROMPT_MCP_JSON, true, reasonFor("mine")],
    ["a plugin's server", single.replace(": mine", ": docs (from plugin tools)"), true, reasonFor("docs (from plugin tools)")],
    ["the name wrapped under the heading", single.replace(" this project: mine", " this project:\n  a-very-long-server-name"), true,
      "Claude is waiting for project MCP server approval before the session can become interactive."],
    ["another footer", single.replace("  Enter to confirm · Esc to reject", "  ↑/↓ to navigate · Enter to select · Esc to cancel"), true, reasonFor("mine")],
    ["no footer drawn yet", single.split("\n").slice(0, -2).join("\n"), true, reasonFor("mine")],
    ["Ctrl-C pressed once", single.replace("  Enter to confirm · Esc to reject", "  Press Ctrl-C again to exit"), true, reasonFor("mine")],
    ["OpenRig's divider with the seat's name below", `${single}\n───────── worker@test ─`, true, reasonFor("mine")],
    ["CRLF and trailing blanks", single.replaceAll("\n", "\r\n") + "\r\n ", true, reasonFor("mine")],
    ["another heading", single.replace("New MCP server found", "New plugin found"), false, null],
    ["a choice missing", single.replace("    Use this and all future MCP servers in this project\n", ""), false, null],
    ["no choice focused", single.replace("  ❯ Continue without", "    Continue without"), false, null],
    ["two choices focused", single.replace("    Use this MCP server", "  ❯ Use this MCP server"), false, null],
    ["the heading alone, still drawing", single.split("\n").slice(0, 2).join("\n"), false, null],
    ["the choices without their heading", single.replace("  New MCP server found in this project: mine", "  Pick one"), false, null],
    ["followed by Claude's input box", `${single}\n${composer}`, false, null],
    ["followed by a draft in Claude's input box", `${single}\n${composer.replace("❯ ", "❯ a draft")}`, false, null],
    ["followed by a shell prompt after Claude exited", `${single}\nuser@host:~/project$`, false, null],
    // With no footer drawn, a shell prompt is the only row below the choices once Claude has exited.
    ["no footer, then a shell prompt after Claude exited", `${noFooter}\nuser@host:~/project$`, false, null],
    ["no footer, then a root shell prompt", `${noFooter}\nroot@box:/srv# `, false, null],
    ["no footer, then a zsh prompt", `${noFooter}\nuser@host project % `, false, null],
    ["prose about the prompt above Claude's input box",
      `● Claude asked: New MCP server found in this project: mine. I chose Continue without using this MCP server.\n\n${composer}`, false, null],
  ];
  it.each(variants)("%s", (_name, pane, current, reason) => {
    const classification = classifyPaneActivity(pane, { runtime: "claude-code" });
    const noRuntime = classifyPaneActivity(pane); // Full inventory's structural poller omits a runtime.
    expect(classification.reason === "selection_prompt").toBe(current);
    expect(noRuntime.reason === "selection_prompt").toBe(current);
    for (const paneCommand of ["claude", "bash"]) {
      const assessment = assessNativeResumeProbe({ runtime: "claude-code", paneCommand, paneContent: pane, claudeResumeIdentityVerified: true });
      if (current) expect(assessment).toEqual({ status: "inconclusive", code: "mcp_gate", detail: reason });
      else expect(assessment.code).not.toBe("mcp_gate");
    }
  });

  it("a Codex or Pi pane that prints the prompt is that agent's output, not Claude's prompt", () => {
    for (const runtime of ["codex", "pi"]) expect(classifyPaneActivity(single, { runtime }).reason).not.toBe("selection_prompt");
    expect(classifyPaneActivity(single, { runtime: "claude-code" }).reason).toBe("selection_prompt");
  });

  it("an OMP seat's or a community harness's pane that prints the prompt is its output too, so a send isn't held by it", () => {
    for (const runtime of ["omp", "omp-tui", "a-community-harness"]) {
      expect(classifyPaneActivity(single, { runtime }).reason).not.toBe("selection_prompt");
      expect(classifyPaneActivity(single, { runtime, currentClaudeDialogueOnly: true }).reason).not.toBe("selection_prompt");
    }
    // A plain terminal may be running Claude itself, so its prompt there is still read as one.
    expect(classifyPaneActivity(single, { runtime: "terminal" }).reason).toBe("selection_prompt");
  });

  it("the structural poller, which reads most seats without their runtime, reads the prompt only on a Claude seat", async () => {
    const poller = new SeatStructuralActivityService({ capturePaneContent: async () => single } as never);
    expect(await poller.pollSeat("worker@test", null, "claude-code")).toMatchObject({ state: "attention", reason: "selection_prompt" });
    for (const runtime of ["codex", "pi", "omp", "omp-tui"]) expect((await poller.pollSeat("worker@test", null, runtime))?.reason).not.toBe("selection_prompt");
    expect((await poller.pollSeat("worker@test", null, "a-community-harness", "a-community-harness"))?.reason).not.toBe("selection_prompt");
  });
});
