// OpenRig seat extension for Oh My Pi (OMP).

import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";

/** The sidecar and post contract this file speaks. The daemon refuses nothing on it; it is recorded for diagnosis. */
export const SEAT_PROTOCOL = 1;
/** How long an idle report holds without a newer one (the daemon expires it after two missed beats). */
export const IDLE_LIVENESS_SECONDS = 180;
/** How long one working beat counts (the daemon clamps it to 5-60 s). */
export const WORK_LIVENESS_SECONDS = 30;
const WORK_BEAT_MS = 10_000;
const IDENTITY_RETRY_MS = 30_000;
const POST_TIMEOUT_MS = 2_000;
const MAX_QUEUED_POSTS = 256;
const TURN_RESULT_RETRY_MS = 30_000;
const MAX_RETAINED_TURN_RESULTS = 16;

interface ActivityEndpoint { baseUrl: string; token: string }

interface ReportBase {
  sessionName: string;
  nodeId: string | null;
  generation: string | null;
  runtime: "omp-tui";
}

interface ActivityFields { turnId?: string; livenessSeconds?: number }
type TurnMarker = "retry" | "stop" | "error" | "aborted" | "length";
type Report = ReportBase & (
  | (ActivityFields & { eventFamily?: undefined; sequence: number; hookEvent: string; subtype: string; occurredAt: string })
  | { eventFamily: "session_identity"; sessionId: string; sessionFile: string }
  | { eventFamily: "turn_result"; turnMarker: TurnMarker; sequence: number; reporterId: string; occurredAt: string; turnEntryId?: string }
);

interface PostReply { tokenPersisted?: boolean }
type PostReport = (body: Report) => Promise<PostReply | null>;

interface InputReceipt { sequence: number; requestId: string; sha256: string; stagedSha256?: string }
interface InputRequest { launchId: string; id: string; expiresAt: number; sha256: string }
interface StatePatch { ready?: boolean; inputReceipt?: InputReceipt; exited?: { code: number; at: string } }

interface ReporterOptions<Timer> {
  seat: NonNullable<ReturnType<typeof readSeatConfig>>;
  now?: () => string;
  post?: PostReport;
  writeFile?: (file: string, content: string) => void;
  fileExists?: (file: string) => boolean;
  pid?: number;
  schedule?: (fn: () => void, ms: number) => Timer;
  cancel?: (timer: NonNullable<Timer>) => void;
}

function isTurnMarker(marker: string | null): marker is TurnMarker {
  return marker !== null && ["retry", "stop", "error", "aborted", "length"].includes(marker);
}

const trimmed = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : null);

/** Wrap a bare IPv6 literal in brackets so it is a valid URL host. */
function hostForUrl(host: string) {
  const value = host.trim();
  if (value.startsWith("[") && value.endsWith("]")) return value;
  return value.includes(":") ? `[${value}]` : value;
}

/** What OpenRig told this process about its seat. Null when this OMP isn't a managed seat. */
export function readSeatConfig(env: NodeJS.ProcessEnv) {
  const sessionName = trimmed(env.OPENRIG_SESSION_NAME);
  const statePath = trimmed(env.OPENRIG_OMP_SEAT_STATE);
  if (!sessionName || !statePath) return null;
  return {
    sessionName,
    statePath,
    launchId: trimmed(env.OPENRIG_OMP_LAUNCH_ID),
    nodeId: trimmed(env.OPENRIG_NODE_ID),
    generation: trimmed(env.OPENRIG_OCCUPANT_GENERATION),
    contextSidecarPath: trimmed(env.OPENRIG_OMP_CONTEXT_SIDECAR),
  };
}

/** The daemon's activity endpoint: the launch environment first, then the instance's endpoint file. */
export function resolveActivityEndpoint(env: NodeJS.ProcessEnv, readFile = (file: string) => fs.readFileSync(file, "utf8")): ActivityEndpoint | null {
  let baseUrl = trimmed(env.OPENRIG_URL);
  let token = trimmed(env.OPENRIG_ACTIVITY_HOOK_TOKEN);
  const port = trimmed(env.OPENRIG_PORT);
  if (!baseUrl && port) baseUrl = `http://${hostForUrl(trimmed(env.OPENRIG_HOST) ?? "127.0.0.1")}:${port}`;
  if (!baseUrl || !token) {
    const home = trimmed(env.OPENRIG_HOME);
    if (home) {
      try {
        const parsed = JSON.parse(readFile(path.join(home, "activity-endpoint.json")));
        if (!baseUrl && typeof parsed.baseUrl === "string") baseUrl = parsed.baseUrl;
        if (!token && typeof parsed.token === "string") token = parsed.token;
      } catch {
        // Absent or malformed: activity posts are skipped; the sidecar still serves launch and readiness.
      }
    }
  }
  return baseUrl && token ? { baseUrl, token } : null;
}

/** Replace a file's content so a reader never sees a partial write. */
function writeFileAtomic(file: string, content: string) {
  const temporary = `${file}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(temporary, content, { mode: 0o600 });
  fs.renameSync(temporary, file);
}

/** How the turn's last assistant message ended, as OMP reports it. */
function stopReasonOf(messages: OmpMessage[] | undefined) {
  if (!Array.isArray(messages)) return null;
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index];
    if (message && message.role === "assistant") return typeof message.stopReason === "string" ? message.stopReason : null;
  }
  return null;
}

/** The persisted entry id of the run's ending assistant message, read from OMP's session branch at agent_end. That
 *  entry id is the one a usage entry for the same message carries, so the live report names a real turn identity
 *  even though the live clock and the entry's own timestamp differ. Matching on the ending message's timestamp
 *  keeps an older turn's entry from being attached when this run persisted no assistant message (a process error). */
function endingAssistantEntryId(ctx: OmpContext, messages: OmpMessage[] | undefined) {
  try {
    const ending = Array.isArray(messages) ? [...messages].reverse().find((m) => m && m.role === "assistant") : null;
    if (!ending) return null;
    const branch = ctx?.sessionManager?.getBranch?.();
    if (!Array.isArray(branch)) return null;
    for (let index = branch.length - 1; index >= 0; index--) {
      const entry = branch[index];
      if (!entry || entry.type !== "message" || !entry.message || entry.message.role !== "assistant") continue;
      if (entry.message.timestamp !== ending.timestamp) continue;
      return typeof entry.id === "string" && entry.id ? entry.id : null;
    }
  } catch {
    // A branch that can't be read is no evidence of an identity; the report keeps the clock it always had.
  }
  return null;
}
/**
 * The seat's reporter: OMP's lifecycle events in, sidecar writes and daemon posts out. Everything it touches
 * outside the process is injected, so a test can drive it without OMP, a daemon or a clock.
 */
export function createSeatReporter<Timer = NodeJS.Timeout>(options: ReporterOptions<Timer>) {
  const { seat } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const post: PostReport = options.post ?? (async () => null);
  const writeFile = options.writeFile ?? writeFileAtomic;
  const fileExists = options.fileExists ?? ((file) => fs.existsSync(file));
  const schedule = options.schedule ?? ((fn: () => void, ms: number) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  });
  const cancel = options.cancel as ((timer: NonNullable<Timer> | NodeJS.Timeout) => void) | undefined
    ?? ((timer) => clearInterval(timer as NodeJS.Timeout));
  const pid = options.pid ?? process.pid;

  let sequence = 0;
  let turnResultSequence = 0;
  const turnResultReporterId = randomUUID();
  let turn = 0;
  let turnOpen = false;
  /** Held from an approval request or a failed turn until the agent moves again: no idle report is sent while set. */
  let attention: "permission_prompt" | "runtime_error" | null = null;
  const pendingApprovals = new Set<string>();
  let session: { file: string | null; id: string | null } = { file: null, id: null };
  let auth = "unknown";
  let model: string | null = null;
  let identityPersisted = false;
  let identityInFlight = false;
  let sessionVersion = 0;
  let inputReceipt: InputReceipt | null = null;
  let inputSequence = 0;
  let inputAvailable = false;
  let latestContext: OmpContext | null = null;
  let exited = false;
  let workTimer: Timer | NodeJS.Timeout | null = null;
  let idleTimer: Timer | NodeJS.Timeout | null = null;
  let identityTimer: Timer | NodeJS.Timeout | null = null;

  // One post at a time, in the order the events happened: the daemon orders by time then sequence, and a beat
  // still in flight when a turn starts must not land after the turn's first post. A post that THROWS
  // is a transient failure (network error, timeout, 5xx); a post that resolves to null is a coded
  // 4xx refusal — the daemon received and rejected the report, and that answer is final.
  let queued = 0;
  let tail = Promise.resolve();
  // Turn results a transient failure dropped are retained here and retried on a timer: the report
  //  is the only live record of a failed turn, and the identity retry never resends it. The retry
  //  posts the SAME body — the daemon dedups a reporter's reports by their sequence, so a resend
  // after a timeout that actually landed counts once. Limits: at most MAX_RETAINED_TURN_RESULTS
  //  reports are retained (the OLDEST is dropped when the cap is hit — the daemon still reconciles
  //  those turns from Pi's usage entries, the durable second source), and on exit the backlog is
  //  dropped with the process for the same reason.
  const turnResultBacklog: Report[] = [];
  const transientlyFailed = new WeakSet<Report>();
  let turnResultRetryTimer: Timer | NodeJS.Timeout | null = null;
  const ensureTurnResultRetry = () => {
    if (turnResultBacklog.length === 0) { turnResultRetryTimer = stopTimer(turnResultRetryTimer); return; }
    if (turnResultRetryTimer === null && !exited) turnResultRetryTimer = schedule(retryRetainedTurnResults, TURN_RESULT_RETRY_MS);
  };
  const retryRetainedTurnResults = () => {
    if (exited) return;
    for (const body of [...turnResultBacklog]) {
      void enqueue(body).then(() => {
        // A retry that resolves (delivered, or refused with a coded 4xx) leaves the backlog; one that
        //  throws again stays for the next tick.
        if (!transientlyFailed.has(body)) {
          const index = turnResultBacklog.indexOf(body);
          if (index >= 0) turnResultBacklog.splice(index, 1);
          ensureTurnResultRetry();
        }
      });
    }
  };
  const retainTurnResult = (body: Report) => {
    if (!body || body.eventFamily !== "turn_result") return;
    if (turnResultBacklog.includes(body)) return;
    if (turnResultBacklog.length >= MAX_RETAINED_TURN_RESULTS) turnResultBacklog.shift();
    turnResultBacklog.push(body);
    ensureTurnResultRetry();
  };
  const enqueue = (body: Report) => {
    if (queued >= MAX_QUEUED_POSTS) return Promise.resolve(null);
    queued++;
    // The transient mark is per ATTEMPT: set when this post threw, cleared when one resolved, so the
    //  retry driver can tell a still-failing report (keep it) from a delivered or refused one (drop it).
    const result = tail.then(() => post(body)).then(
      (reply) => { transientlyFailed.delete(body); return reply; },
      () => { transientlyFailed.add(body); retainTurnResult(body); return null; },
    );
    tail = result.then(() => { queued--; });
    return result;
  };

  const activity = (hookEvent: string, subtype: string, extra: ActivityFields = {}) => enqueue({
    sequence: ++sequence,
    sessionName: seat.sessionName,
    nodeId: seat.nodeId,
    generation: seat.generation,
    runtime: "omp-tui",
    hookEvent,
    subtype,
    ...extra,
    occurredAt: now(),
  });

  const writeState = (patch: StatePatch = {}) => {
    try {
      writeFile(seat.statePath, JSON.stringify({
        ready: !exited,
        launchId: seat.launchId ?? undefined,
        nodeId: seat.nodeId ?? undefined,
        generation: seat.generation ?? undefined,
        sessionFile: session.file ?? undefined,
        sessionId: session.id ?? undefined,
        protocol: SEAT_PROTOCOL,
        pid,
        auth,
        inputProtocol: inputAvailable ? 1 : undefined,
        inputReceipt: inputReceipt ?? undefined,
        model: model ?? undefined,
        updatedAt: now(),
        ...patch,
      }));
      return true;
    } catch {
      // The daemon reads a missing or stale sidecar as "not ready yet"; never fail the session over it.
      return false;
    }
  };

  const stopTimer = (timer: Timer | NodeJS.Timeout | null) => { if (timer !== null) cancel(timer as NonNullable<Timer> | NodeJS.Timeout); return null; };

  const startWorkBeats = () => {
    workTimer = stopTimer(workTimer);
    workTimer = schedule(() => {
      // A beat says only that this turn is still outstanding and OMP is alive. It never starts or extends a turn.
      if (!turnOpen || attention || exited) return;
      void activity("active", "liveness", { turnId: String(turn), livenessSeconds: WORK_LIVENESS_SECONDS });
    }, WORK_BEAT_MS);
  };

  const startIdleBeats = () => {
    idleTimer = stopTimer(idleTimer);
    idleTimer = schedule(() => {
      if (turnOpen || attention || exited) return;
      void activity("Stop", "idle_heartbeat", { livenessSeconds: IDLE_LIVENESS_SECONDS });
    }, IDLE_LIVENESS_SECONDS * 1000);
  };

  /** OMP writes a new session's file with its first turn. Until then there is no history to resume, so nothing
   *  is claimed; identity is posted again after each turn until the daemon confirms it stored the file. */
  const postIdentity = () => {
    if (exited || identityPersisted || identityInFlight) return;
    if (!session.file || !session.id || !fileExists(session.file)) return;
    identityInFlight = true;
    const version = sessionVersion;
    void enqueue({
      eventFamily: "session_identity",
      sessionName: seat.sessionName,
      nodeId: seat.nodeId,
      generation: seat.generation,
      runtime: "omp-tui",
      sessionId: session.id,
      sessionFile: session.file,
    }).then((reply) => {
      if (version === sessionVersion && reply?.tokenPersisted === true) identityPersisted = true;
    }).finally(() => {
      identityInFlight = false;
      if (version !== sessionVersion) postIdentity();
    });
  };

  const observeSession = (ctx: OmpContext) => {
    const manager = ctx?.sessionManager;
    const file = trimmed(manager?.getSessionFile?.());
    const id = trimmed(manager?.getSessionId?.());
    latestContext = ctx;
    if (file !== session.file || id !== session.id) { identityPersisted = false; sessionVersion++; }
    session = { file, id };
  };

  /** Whether the session has a model it can call. OMP starts without one and only fails at the first prompt, so the
   *  daemon reads this instead of waiting for a turn that can't run. */
  const observeModel = (ctx: OmpContext) => {
    let current;
    try { current = ctx?.model; } catch { current = undefined; }
    model = current && current.provider && current.id ? `${current.provider}/${current.id}` : null;
    try {
      const available = ctx?.models?.list?.();
      if (!Array.isArray(available)) { auth = current ? "unknown" : "missing"; return; }
      auth = current && available.some((entry) => entry && entry.provider === current.provider && entry.id === current.id)
        ? "ok" : "missing";
    } catch {
      auth = "unknown";
    }
  };

  const writeContextUsage = (ctx: OmpContext, invalidateMissing = false) => {
    if (!seat.contextSidecarPath) return;
    let usage;
    try { usage = ctx?.getContextUsage?.(); } catch { /* Usage can be unavailable just after /clear. */ }
    const used = usage && Number.isFinite(usage.percent) ? Math.min(100, Math.max(0, usage.percent)) : null;
    if (used === null && !invalidateMissing) return;
    try {
      writeFile(seat.contextSidecarPath, JSON.stringify({
        source: "omp_extension",
        context_window: used === null || !usage ? undefined : {
          context_window_size: typeof usage.contextWindow === "number" ? usage.contextWindow : undefined,
          used_percentage: Math.round(used * 10) / 10,
          remaining_percentage: Math.round((100 - used) * 10) / 10,
          total_input_tokens: typeof usage.tokens === "number" ? usage.tokens : undefined,
        },
        session_id: session.id ?? undefined,
        session_name: seat.sessionName,
        occupant_generation: seat.generation ?? undefined,
        transcript_path: session.file ?? undefined,
        sampled_at: now(),
      }));
    } catch {
      // Context usage is advisory; a missed sample reads unknown.
    }
  };

  return {
    inputAvailable() { inputAvailable = true; },
    /** A managed paste is complete and staged through OMP's public editor API. */
    inputReceived(text: string, requestId: string, stagedText = text) {
      if (exited) return false;
      const receipt: InputReceipt = { sequence: ++inputSequence, requestId, sha256: createHash("sha256").update(text).digest("hex") };
      if (stagedText !== text) receipt.stagedSha256 = createHash("sha256").update(stagedText).digest("hex");
      if (!writeState({ inputReceipt: receipt })) return false;
      inputReceipt = receipt;
      return true;
    },
    sessionStart(ctx: OmpContext) {
      exited = false;
      observeSession(ctx);
      observeModel(ctx);
      writeState();
      writeContextUsage(ctx);
      postIdentity();
      identityTimer = stopTimer(identityTimer);
      identityTimer = schedule(() => {
        if (latestContext) { observeModel(latestContext); writeState(); }
        postIdentity();
      }, IDENTITY_RETRY_MS);
      // A newly ready seat is at its prompt.
      if (!turnOpen) void activity("Stop", "idle_heartbeat", { livenessSeconds: IDLE_LIVENESS_SECONDS });
      startIdleBeats();
    },

    /** The person switched, branched or forked the conversation inside OMP: the seat now names another file. */
    sessionChanged(ctx: OmpContext) {
      const previousVersion = sessionVersion;
      observeSession(ctx);
      observeModel(ctx);
      if (sessionVersion !== previousVersion) {
        turnOpen = false;
        pendingApprovals.clear();
        attention = null;
        workTimer = stopTimer(workTimer);
        startIdleBeats();
        void activity("Stop", "idle_heartbeat", { livenessSeconds: IDLE_LIVENESS_SECONDS });
      }
      writeState();
      writeContextUsage(ctx);
      postIdentity();
    },

    sessionCleared(ctx: OmpContext) {
      // OMP retains the session identity across /clear. Publish even an unknown sample to replace the old one.
      writeContextUsage(ctx, true);
    },

    agentStart(ctx: OmpContext) {
      turn++;
      turnOpen = true;
      observeModel(ctx);
      if (pendingApprovals.size === 0) {
        attention = null;
        void activity("UserPromptSubmit", "accepted", { turnId: String(turn) });
      }
      startWorkBeats();
    },

    turnStart() {
      if (!turnOpen || attention) return;
      void activity("active", "turn_start", { turnId: String(turn) });
    },

    toolStart(event: OmpEvents["tool_execution_start"]) {
      if (!turnOpen || attention) return;
      void activity("PreToolUse", trimmed(event?.toolName) ?? "tool", { turnId: String(turn) });
    },

    compactionStart() {
      if (attention) return;
      void activity("active", "compaction", turnOpen ? { turnId: String(turn) } : {});
    },

    compactionEnd(ctx: OmpContext) {
      writeContextUsage(ctx);
    },

    /** OMP is showing its approval prompt in the pane and waits there for a person. */
    approvalRequested(toolCallId: string, sessionId?: string) {
      if ((sessionId && sessionId !== session.id) || pendingApprovals.has(toolCallId)) return;
      pendingApprovals.add(toolCallId);
      attention = "permission_prompt";
      void activity("Notification", "permission_prompt", turnOpen ? { turnId: String(turn) } : {});
    },

    approvalResolved(toolCallId: string, sessionId?: string) {
      if (sessionId && sessionId !== session.id) return;
      if (!pendingApprovals.delete(toolCallId) || pendingApprovals.size || attention !== "permission_prompt") return;
      attention = null;
      if (turnOpen) void activity("active", "permission_resolved", { turnId: String(turn) });
    },

    turnEnd(ctx: OmpContext) {
      writeContextUsage(ctx);
    },

    agentEnd(event: OmpEvents["agent_end"], ctx: OmpContext) {
      observeSession(ctx);
      observeModel(ctx);
      writeState();
      writeContextUsage(ctx);
      postIdentity();
      const reason = stopReasonOf(event?.messages);
      const marker = event?.willContinue === true ? (reason === "error" ? "retry" : null) : reason;
      if (isTurnMarker(marker)) {
        const turnEntryId = endingAssistantEntryId(ctx, event?.messages);
        void enqueue({ eventFamily: "turn_result", turnMarker: marker, sequence: ++turnResultSequence,
          sessionName: seat.sessionName, nodeId: seat.nodeId, generation: seat.generation,
          runtime: "omp-tui", reporterId: turnResultReporterId, occurredAt: now(),
          ...(turnEntryId ? { turnEntryId } : {}) });
      }
      // Not a settle: OMP continues on its own, or a background job will resume the session.
      if (event?.willContinue === true) {
        if (!attention) void activity("active", "continuing", { turnId: String(turn) });
        return;
      }
      turnOpen = false;
      workTimer = stopTimer(workTimer);
      if (reason === "error") {
        // The turn failed (a provider error, an exhausted retry). OMP is back at its prompt, but the work did not
        // finish: hold attention instead of reporting idle, until the next turn starts.
        attention = "runtime_error";
        void activity("Notification", "runtime_error", { turnId: String(turn) });
        return;
      }
      if (attention) return;
      void activity("Stop", reason === "aborted" ? "cancelled" : reason === "length" ? "max_tokens" : "end_turn",
        { turnId: String(turn), livenessSeconds: IDLE_LIVENESS_SECONDS });
    },

    shutdown() {
      if (exited) return;
      exited = true;
      turnOpen = false;
      workTimer = stopTimer(workTimer);
      idleTimer = stopTimer(idleTimer);
      identityTimer = stopTimer(identityTimer);
      // The retained turn results are dropped with the process: the daemon reconciles those turns
      //  from Pi's usage entries, and a relaunch reports the seat's state fresh.
      turnResultRetryTimer = stopTimer(turnResultRetryTimer);
      turnResultBacklog.length = 0;
      writeState({ ready: false, exited: { code: 0, at: now() } });
      // OMP's own exit: the seat is no longer at a prompt, so this reads unknown, never idle.
      return activity("Stop", "omp-tui_exited");
    },

    /** Test seam: resolves when every queued post has been sent. */
    settled: async () => { let pending; do { pending = tail; await pending; await Promise.resolve(); } while (tail !== pending); },
  };
}

/** Send one body to the daemon's hook ingress. A coded 4xx refusal (the daemon received and rejected
 *  the post) resolves to null — that answer is final and the report is dropped. Any other failure —
 *  a network error, a timeout, a 5xx — throws, so the reporter can retain and retry the report; a
 *  post is still never awaited by OMP itself. */
export function createActivityPoster(endpoint: ActivityEndpoint | null, fetchImpl = globalThis.fetch): PostReport {
  const url = endpoint && URL.parse("/api/activity/hooks", endpoint.baseUrl);
  if (!endpoint || !url || !["http:", "https:"].includes(url.protocol) || typeof fetchImpl !== "function") return async () => null;
  return async (body: Report) => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), POST_TIMEOUT_MS);
    try {
      const response = await fetchImpl(url.href, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${endpoint.token}` },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (response.ok) return await response.json() as PostReply | null;
      if (response.status >= 400 && response.status < 500) return null;
      throw new Error(`activity post failed with HTTP ${response.status}`);
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** Whether this session is the seat's own conversation. OMP binds an extension to every subagent session too, and a
 *  subagent finishing must never read as the seat going idle. */
function isMainSession(ctx: OmpContext) {
  const agent = ctx?.agent;
  return !agent || agent.kind === undefined || agent.kind === "main";
}

/** OMP's extension entry point. */
export default function openrigSeat(pi: OmpExtension) {
  const env = process.env;
  const seat = readSeatConfig(env);
  if (!seat) return;
  // A managed host launch keeps the install-wide token out of this process's environment (OMP hands its environment
  // to the shell tools it runs, and removing a variable here doesn't change that), so it is read from the instance's
  // endpoint file. A token in the environment is a seat's own activity grant, as a sandbox guest receives.
  const endpoint = resolveActivityEndpoint(env);
  const reporter = createSeatReporter({ seat, post: createActivityPoster(endpoint) });
  let unsubscribeInput: (() => void) | undefined;
  const registerInput = (ctx: OmpContext) => {
    unsubscribeInput?.();
    if (typeof ctx?.ui?.onTerminalInput === "function" && typeof ctx.ui.setEditorText === "function"
      && typeof ctx.ui.getEditorText === "function") {
      const ui = ctx.ui;
      unsubscribeInput = ctx.ui.onTerminalInput(data => {
        // OMP's stdin buffer assembles the entire bracketed paste before this callback. Only the exact
        // managed request takes this path; native human pastes keep OMP's menus and attachment behavior.
        if (!data.startsWith("\x1b[200~") || !data.endsWith("\x1b[201~")) return;
        const text = data.slice(6, -6);
        let request: InputRequest;
        try { request = JSON.parse(fs.readFileSync(`${seat.statePath}.input.json`, "utf8")); } catch { return; }
        if (request.launchId !== seat.launchId || typeof request.id !== "string" || request.expiresAt < Date.now()
          || request.sha256 !== createHash("sha256").update(text).digest("hex")) return;
        // Do not overwrite a person's draft. Suppress the matching automated paste, but never acknowledge it.
        if (ui.getEditorText() !== "") return { consume: true };
        // Dispatch a short marker through the native focus route first. setEditorText alone also changes a
        // detached composer while a selector owns Enter, so it cannot prove that this paste reached the editor.
        const marker = `OPENRIG_INPUT_${request.id}`;
        setImmediate(() => {
          let ownedText = marker;
          let acknowledged = false;
          try {
            const current: InputRequest = JSON.parse(fs.readFileSync(`${seat.statePath}.input.json`, "utf8"));
            if (current.id !== request.id || current.expiresAt < Date.now() || ui.getEditorText() !== marker) return;
            // Only a focused editor that received our exact marker is replaced. This bypasses large-paste menus
            // and collapsed attachments for managed input.
            ui.setEditorText(text);
            ownedText = ui.getEditorText();
            // Stock OMP 18.22 uses LF and expands each tab to three spaces in setEditorText.
            const matches = ownedText === text || ownedText === text.replace(/\r\n?/g, "\n").replaceAll("\t", "   ");
            acknowledged = matches && reporter.inputReceived(text, request.id, ownedText);
          } catch { /* No acknowledgement: the sender withholds Enter. */ }
          finally {
            // Remove only this request’s marker or staged value, including OMP’s normalized text.
            try { if (!acknowledged && ui.getEditorText() === ownedText) ui.setEditorText(""); } catch { /* Editor disposed. */ }
          }
        });
        return { data: `\x1b[200~${marker}\x1b[201~` };
      });
      reporter.inputAvailable();
    }
  };

  const main = <E>(handler: (event: E, ctx: OmpContext) => unknown) => (event: E, ctx: OmpContext) => {
    if (!isMainSession(ctx)) return;
    try { return handler(event, ctx); } catch { /* reporting never fails the session */ }
  };

  pi.on("session_start", main((_event, ctx) => {
    registerInput(ctx);
    reporter.sessionStart(ctx);
  }));
  // OMP clears terminal listeners before a switch, even when another extension cancels it.
  pi.on("session_before_switch", main((_event, ctx) => registerInput(ctx)));
  pi.on("session_before_branch", main((_event, ctx) => registerInput(ctx)));
  pi.on("session_switch", main((_event, ctx) => { registerInput(ctx); reporter.sessionChanged(ctx); }));
  pi.on("session_branch", main((_event, ctx) => { registerInput(ctx); reporter.sessionChanged(ctx); }));
  pi.on("session_clear", main((_event, ctx) => reporter.sessionCleared(ctx)));
  pi.on("agent_start", main((_event, ctx) => reporter.agentStart(ctx)));
  pi.on("turn_start", main(() => reporter.turnStart()));
  pi.on("turn_end", main((_event, ctx) => reporter.turnEnd(ctx)));
  pi.on("tool_execution_start", main<OmpEvents["tool_execution_start"]>((event) => reporter.toolStart(event)));
  pi.on("tool_approval_requested", main<OmpEvents["tool_approval_requested"]>((event) => reporter.approvalRequested(event.toolCallId, event.sessionId)));
  pi.on("tool_approval_resolved", main<OmpEvents["tool_approval_resolved"]>((event) => reporter.approvalResolved(event.toolCallId, event.sessionId)));
  pi.on("auto_compaction_start", main(() => reporter.compactionStart()));
  pi.on("auto_compaction_end", main((_event, ctx) => reporter.compactionEnd(ctx)));
  pi.on("session_compact", main((_event, ctx) => reporter.compactionEnd(ctx)));
  pi.on("agent_end", main<OmpEvents["agent_end"]>((event, ctx) => reporter.agentEnd(event, ctx)));
  pi.on("session_shutdown", main(() => { unsubscribeInput?.(); return reporter.shutdown(); }));
}
