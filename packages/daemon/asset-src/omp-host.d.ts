/** The subset of OMP's host API used by the shipped extensions. */
interface OmpMessage {
  role?: string;
  timestamp?: number;
  stopReason?: string;
  customType?: string;
  details?: { openrigRefocusId?: string };
}

interface OmpRefocusMessage {
  customType: string;
  content: string;
  display: boolean;
  details?: { openrigRefocusId: string };
}

interface OmpContext {
  cwd?: string;
  agent?: { kind?: string };
  model?: { provider: string; id: string };
  models?: { list?(): Array<{ provider: string; id: string }> };
  sessionManager?: {
    getSessionId?(): string | null;
    getSessionFile?(): string | null;
    getBranch?(): Array<{
      id?: string;
      type: string;
      message?: OmpMessage;
      customType?: string;
      details?: { openrigRefocusId?: string };
    }>;
  };
  getContextUsage?(): { percent: number; contextWindow?: number; tokens?: number } | null;
  ui?: {
    notify?(message: string, level: "warning"): void;
    getEditorText(): string;
    setEditorText(text: string): void;
    onTerminalInput?(listener: (data: string) => { consume: true } | { data: string } | void): () => void;
  };
}

interface OmpEvents {
  session_start: unknown;
  session_before_switch: unknown;
  session_before_branch: unknown;
  session_switch: unknown;
  session_branch: unknown;
  session_clear: unknown;
  session_compact: unknown;
  agent_start: unknown;
  turn_start: unknown;
  turn_end: unknown;
  tool_execution_start: { toolName?: string };
  tool_approval_requested: { toolCallId: string; sessionId?: string };
  tool_approval_resolved: { toolCallId: string; sessionId?: string };
  auto_compaction_start: unknown;
  auto_compaction_end: unknown;
  agent_end: { messages?: OmpMessage[]; willContinue?: boolean };
  session_shutdown: unknown;
  before_agent_start: { reason?: string; prompt?: string };
  message_end: { message?: OmpMessage };
}

interface OmpExtension {
  on<K extends keyof OmpEvents>(event: K, handler: (event: OmpEvents[K], ctx: OmpContext) => unknown): void;
  setLabel?(label: string): void;
  registerCommand?(name: string, command: {
    description: string;
    handler: (args: string, ctx: OmpContext) => Promise<void>;
  }): void;
  sendMessage(message: OmpRefocusMessage, options: { triggerTurn: boolean }): void;
}
