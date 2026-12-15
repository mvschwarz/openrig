// A fake ACP v1 agent for tests: newline-delimited JSON-RPC on stdio, no model, no network.
// Each prompt picks its behaviour with a leading "scenario:<name> <arg>" line:
//   reply <text>   progress, then <text>, a usage_update, end_turn
//   permission     a tool_call, then session/request_permission; reports the outcome it received
//   slow           a chunk every 20 ms until cancelled (then stopReason cancelled) or 200 chunks
//   wait-file      waits for the given file before completing, for waiter interruption tests
//   empty          a zero usage_update and end_turn with no content (an upstream failure the agent didn't surface)
//   error          a JSON-RPC error carrying the original code, message and data
//   hang           never answers the prompt
// FAKE_ACP_LOAD=1 advertises loadSession. FAKE_ACP_COMPANION_PID_FILE starts a detached companion that outlives
// stdin close (like Hermes's gateway) and writes its pid there. FAKE_ACP_IGNORE_EOF=1 keeps the agent itself running
// after its stdin closes, with stdout still open. FAKE_ACP_MISSING=claude|codex answers a load of an unknown session the
// way that adapter does (-32002 with data.sessionId; -32603 with Codex's "no rollout found" text). FAKE_ACP_COST=1 adds
// a cost to the reply's usage_update, and FAKE_ACP_PROMPT_USAGE=1 a token usage to its prompt response.
import { spawn } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

type RpcId = number | string;
type AgentParams = {
  sessionId?: string;
  prompt?: Array<{ type: string; text?: string }>;
};
type PermissionAnswer = {
  result?: { outcome?: { outcome: "cancelled" | "selected"; optionId?: string } };
};
type RpcPacket = PermissionAnswer & { id?: RpcId; method?: string; params?: AgentParams };

const sessions = new Map<string | undefined, { cancelled: boolean }>();
const waiting = new Map<RpcId | undefined, (answer: PermissionAnswer) => void>();
let nextSession = 0;
let nextRequest = 1000;

const send = (packet: Record<string, unknown>) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...packet })}\n`);
const update = (sessionId: string | undefined, update: Record<string, unknown>) => send({ method: "session/update", params: { sessionId, update } });
const chunk = (sessionId: string | undefined, text: string) => update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
const ask = (method: string, params: Record<string, unknown>) => new Promise<PermissionAnswer>((resolve) => { const id = ++nextRequest; waiting.set(id, resolve); send({ id, method, params }); });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function prompt(id: RpcId | undefined, { sessionId, prompt }: AgentParams) {
  const session = sessions.get(sessionId);
  if (!session) return send({ id, error: { code: -32002, message: `Unknown session ${sessionId}` } });
  session.cancelled = false;
  const text = (prompt ?? []).filter((block) => block.type === "text").map((block) => block.text).join("\n");
  const [, name = "reply", arg = ""] = /^scenario:(\S+)\s*(.*)/.exec(text) ?? [];
  if (name === "hang") return;
  if (name === "error") return send({ id, error: { code: -32603, message: "Internal error", data: { details: "context length exceeded" } } });
  if (name === "empty") {
    update(sessionId, { sessionUpdate: "usage_update", used: 0, size: 1000 });
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (name === "slow") {
    for (let i = 0; i < 200; i++) {
      if (session.cancelled) return send({ id, result: { stopReason: "cancelled" } });
      chunk(sessionId, `step ${i} `);
      await sleep(20);
    }
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (name === "wait-file") {
    const deadline = Date.now() + 30_000;
    while (!existsSync(arg) && !session.cancelled && Date.now() < deadline) await sleep(20);
    if (!existsSync(arg) || session.cancelled) return send({ id, result: { stopReason: "cancelled" } });
    chunk(sessionId, "Released by the test");
    return send({ id, result: { stopReason: "end_turn" } });
  }
  if (name === "permission") {
    const toolCall = { toolCallId: `call-${sessionId}`, title: "Write notes.txt", kind: "edit", status: "pending", locations: [{ path: "/fixture/notes.txt" }] };
    update(sessionId, { sessionUpdate: "tool_call", ...toolCall });
    const answer = await ask("session/request_permission", {
      sessionId, toolCall,
      options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }, { optionId: "reject-once", name: "Reject", kind: "reject_once" }],
    });
    const outcome = answer?.result?.outcome;
    if (session.cancelled || outcome?.outcome === "cancelled") return send({ id, result: { stopReason: "cancelled" } });
    chunk(sessionId, outcome?.outcome === "selected" ? `permission ${outcome.optionId}` : `permission answer unreadable`);
    return send({ id, result: { stopReason: "end_turn" } });
  }
  chunk(sessionId, "working… ");
  chunk(sessionId, arg || "done");
  update(sessionId, { sessionUpdate: "usage_update", used: 120, size: 1000, ...(process.env.FAKE_ACP_COST === "1" ? { cost: { amount: 0.00199, currency: "USD" } } : {}) });
  const usage = process.env.FAKE_ACP_PROMPT_USAGE === "1" ? { usage: { totalTokens: 1500, inputTokens: 1200, outputTokens: 300 } } : {};
  return send({ id, result: { stopReason: "end_turn", ...usage } });
}

function handle(packet: RpcPacket) {
  const { id, method, params } = packet;
  if (method === undefined) { waiting.get(id)?.(packet); waiting.delete(id); return; }
  switch (method) {
    case "initialize": {
      const pidFile = process.env.FAKE_ACP_COMPANION_PID_FILE;
      if (pidFile) {
        const companion = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], { detached: true, stdio: "ignore" });
        companion.unref();
        writeFileSync(pidFile, String(companion.pid));
      }
      return send({ id, result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: process.env.FAKE_ACP_LOAD === "1" },
        agentInfo: { name: "fake-acp-agent", version: "0.0.1" },
      } });
    }
    case "session/new": {
      const sessionId = `fake-session-${++nextSession}`;
      sessions.set(sessionId, { cancelled: false });
      return send({ id, result: { sessionId } });
    }
    case "session/load":
      if (process.env.FAKE_ACP_LOAD !== "1") return send({ id, error: { code: -32601, message: "Method not found" } });
      if (process.env.FAKE_ACP_EXISTING_SESSION && params?.sessionId === process.env.FAKE_ACP_EXISTING_SESSION) {
        sessions.set(params?.sessionId, { cancelled: false });
      }
      if (sessions.has(params?.sessionId)) return send({ id, result: null });
      if (process.env.FAKE_ACP_MISSING === "claude") return send({ id, error: { code: -32002, message: "Resource not found", data: { sessionId: params?.sessionId } } });
      if (process.env.FAKE_ACP_MISSING === "codex") return send({ id, error: { code: -32603, message: "Internal error", data: { details: `no rollout found for thread id ${params?.sessionId}` } } });
      return send({ id, error: { code: -32002, message: `Unknown session ${params?.sessionId}` } });
    case "session/prompt":
      return void prompt(id, params ?? {});
    case "session/cancel": {
      const session = sessions.get(params?.sessionId);
      if (session) session.cancelled = true;
      return;
    }
    default:
      if (id !== undefined) send({ id, error: { code: -32601, message: "Method not found" } });
  }
}

if (process.env.FAKE_ACP_IGNORE_EOF === "1") setInterval(() => {}, 60_000);

createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim()) handle(JSON.parse(line));
});
