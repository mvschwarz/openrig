#!/usr/bin/env node
// Example OpenRig runner for DeepSeek Harness (dsh), not installed by OpenRig. Checked against a stand-in agent only;
// written for dsh 0.2.1-rc.2 (npm @deepseek-ai/dsh), ACP protocol 1 and Node 22 or later. No dependencies.
//
// It follows docs/reference/harness-runner-contract.md: it hosts `dsh --profile acp` over ACP on stdio, writes the
// launch record once the conversation is open, turns each submitted block into one prompt, reports turn boundaries as
// activity hooks with a working beat through a long, quiet turn, cancels on /abort or Ctrl-C, and sends permission
// requests to OpenRig: a person answers, or OpenRig permits when no one can be asked, and so does the runner when OpenRig
// can't answer (refusing and holding needs input only when the seat opted in to refusal). Copy it and maintain it as your
// own.

import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const RUNNER = "openrig-dsh-runner 1";
const NAME = process.env.OPENRIG_RUNTIME || "dsh"; // the preset's name: OpenRig passes it, and checks the record against it
const LIVENESS_SECONDS = 60;
const BEAT_MS = 30_000;
// The working beat (contract section 4): every 10 s, more often than half its 30 s lifetime.
const WORK_LIVENESS_SECONDS = 30;
const WORK_BEAT_MS = 10_000;
const ACTIVE_EVERY_MS = 15_000;
const POST_TIMEOUT_MS = 2_000;
const WAIT_SECONDS = 25;
const READ_TRIES = 3; // reads in a row that get no answer before the runner permits
// Refusals that say the request certainly isn't the seat's current occupant's live one: cancel it, and hold nothing.
const NOT_LIVE = ["stale_generation", "activity_grant_wrong_seat", "activity_grant_stale", "turn_withdrawn", "runner_turn_unbound"];
// A read's states that end the request, answered cancelled (an `answered` that reaches there names an option dsh didn't
// offer). Any other state, like an unlisted status, permits.
const ENDED = ["refused", "withdrawn", "stale", "answered"];
const CANCELLED = { outcome: { outcome: "cancelled" } };
const ACP_RESOURCE_NOT_FOUND = -32002;
// The most pages of dsh's session list read before a resume; a longer list decides nothing.
const LIST_PAGES = 50;

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

/** Turns terminal bytes into submitted blocks. Everything up to an Enter outside a paste is one block, line breaks
 *  included; a block that is exactly /abort, or a Ctrl-C byte, is the only control. */
export class InputFramer {
  #buffer = "";
  #pasting = false;
  #partial = "";

  push(chunk) {
    const events = [];
    const data = this.#partial + chunk;
    this.#partial = "";
    let i = 0;
    while (i < data.length) {
      if (data[i] === "\x1b") {
        const rest = data.slice(i);
        if (rest.startsWith(PASTE_START) || rest.startsWith(PASTE_END)) {
          this.#pasting = rest.startsWith(PASTE_START);
          i += PASTE_START.length;
          continue;
        }
        if (PASTE_START.startsWith(rest) || PASTE_END.startsWith(rest)) { this.#partial = rest; break; }
        if (!this.#pasting) { i += escapeLength(rest); continue; } // arrow keys and the like
      }
      const ch = data[i];
      i += 1;
      if (ch === "\x03") { this.#buffer = ""; this.#pasting = false; events.push({ type: "abort" }); continue; }
      if (this.#pasting) {
        if (ch === "\r") { if (data[i] === "\n") i += 1; this.#buffer += "\n"; } else this.#buffer += ch;
        continue;
      }
      if (ch === "\r" || ch === "\n") {
        const text = this.#buffer;
        this.#buffer = "";
        if (text.trim() === "/abort") events.push({ type: "abort" });
        else if (text.trim()) events.push({ type: "block", text });
        continue;
      }
      if (ch === "\x7f" || ch === "\b") {
        if (this.#buffer) { this.#buffer = this.#buffer.slice(0, -1); events.push({ type: "erase" }); }
        continue;
      }
      if (ch >= " ") { this.#buffer += ch; events.push({ type: "echo", text: ch }); }
    }
    return events;
  }
}

function escapeLength(rest) {
  if (rest[1] === "[") {
    let j = 2;
    while (j < rest.length && !(rest.charCodeAt(j) >= 0x40 && rest.charCodeAt(j) <= 0x7e)) j += 1;
    return Math.min(j + 1, rest.length);
  }
  return rest[1] === "O" ? Math.min(3, rest.length) : 1;
}

/** JSON-RPC 2.0 with the agent, one message per line on its stdio. */
export class AgentPeer {
  #child;
  #next = 1;
  #waiting = new Map();
  #requests = new Map();
  #notifications = new Map();
  #prompt = null;
  #promptEpoch = 0;
  #cancellationFence = null;

  constructor(child, onNoise) {
    this.#child = child;
    createInterface({ input: child.stdout }).on("line", (line) => {
      let message;
      try { message = JSON.parse(line); } catch { message = null; }
      if (!message || typeof message !== "object") { if (line.trim()) onNoise(line); return; }
      if (message.method === undefined) {
        const waiter = this.#waiting.get(message.id);
        if (!waiter) return;
        this.#waiting.delete(message.id);
        if (this.#prompt?.requestId === message.id) this.#prompt = null;
        if (message.error) waiter.reject(Object.assign(new Error(message.error.message ?? "error"), { code: message.error.code }));
        else waiter.resolve(message.result);
        return;
      }
      if (message.id === undefined) { this.#notifications.get(message.method)?.(message.params ?? {}); return; }
      const handler = this.#requests.get(message.method);
      if (!handler) { this.#write({ id: message.id, error: { code: -32601, message: `Method not found: ${message.method}` } }); return; }
      const epoch = this.#prompt?.nativeTurnId;
      Promise.resolve().then(() => handler(message.params ?? {}, message.id)).then(
        (result) => this.#write({ id: message.id, result: message.method === "session/request_permission"
          && (!epoch || this.#prompt?.nativeTurnId !== epoch || this.#cancellationFence === epoch) ? CANCELLED : result }),
        (error) => this.#write({ id: message.id, error: { code: error.code ?? -32603, message: error.message } }));
    });
  }

  request(method, params, onPrompt) {
    if (method === "session/prompt" && (this.#prompt || this.#cancellationFence)) throw new Error("Native prompt ownership is fenced");
    const id = this.#next++;
    if (method === "session/prompt") this.#prompt = { nativeTurnId: `dsh-prompt-${++this.#promptEpoch}`, requestId: id, sessionId: params.sessionId, submitted: false };
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      const write = () => {
        if (method === "session/prompt" && this.#prompt?.requestId !== id) return;
        if (this.#prompt?.requestId === id) this.#prompt.submitted = true;
        this.#write({ id, method, params });
      };
      if (!onPrompt) { write(); return; }
      const scope = this.promptScope();
      Promise.resolve().then(() => {
        if (method === "session/prompt" && this.#prompt?.requestId !== id) return;
        return onPrompt(scope);
      }).then(write, error => {
        this.#waiting.delete(id); if (this.#prompt?.requestId === id) this.#prompt = null; reject(error);
      });
    });
  }

  cancelUnsubmittedPrompt() {
    if (!this.#prompt || this.#prompt.submitted) return false;
    const id = this.#prompt.requestId;
    this.#prompt = null;
    const waiter = this.#waiting.get(id); this.#waiting.delete(id);
    waiter?.resolve({ stopReason: "interrupted" });
    return true;
  }

  promptScope() { return this.#prompt ? { ...this.#prompt } : null; }
  isCancellationFenced() { return this.#cancellationFence !== null; }
  prepareCancellation(nativeTurnId) {
    if (!this.#prompt?.submitted || this.#prompt.nativeTurnId !== nativeTurnId) return false;
    this.#cancellationFence = nativeTurnId; return true;
  }
  // Release only once this exact prompt is no longer outstanding.
  recheckCancellation(nativeTurnId) {
    if (this.#cancellationFence !== nativeTurnId) return false;
    if (this.#prompt?.nativeTurnId === nativeTurnId) return true;
    this.#cancellationFence = null; return false;
  }

  abandonCancellationPreparation(nativeTurnId) {
    if (this.#cancellationFence === nativeTurnId) this.#cancellationFence = null;
  }

  notify(method, params) { this.#write({ method, params }); }
  onRequest(method, handler) { this.#requests.set(method, handler); }
  onNotification(method, handler) { this.#notifications.set(method, handler); }

  failAll(reason) {
    for (const waiter of this.#waiting.values()) waiter.reject(new Error(reason));
    this.#waiting.clear();
    this.#prompt = null;
  }

  #write(message) {
    if (this.#child.stdin.writable) this.#child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  }
}

const openrigHome = () => process.env.OPENRIG_HOME || join(homedir(), ".openrig");

/** The daemon's base URL and the seat's token: from the environment, else from activity-endpoint.json. */
function openrigEndpoint() {
  const env = process.env;
  let base = env.OPENRIG_URL || (env.OPENRIG_PORT ? `http://${env.OPENRIG_HOST || "127.0.0.1"}:${env.OPENRIG_PORT}` : "");
  let token = env.OPENRIG_ACTIVITY_HOOK_TOKEN || "";
  if (!base || !token) {
    try {
      const file = JSON.parse(readFileSync(join(openrigHome(), "activity-endpoint.json"), "utf8"));
      base ||= file.baseUrl ?? "";
      token ||= file.token ?? "";
    } catch { /* no daemon has written one yet */ }
  }
  return base && token ? { base: base.replace(/\/+$/, ""), token } : null;
}

function runnerFrameBound(buffer) {
  const overhead = 64 * 1024;
  const fallback = { limit: 6 * 1024 * 1024 + overhead };
  if (!buffer.startsWith(": runner-frame-chars=") || !buffer.includes("\n")) return fallback;
  const header = /^: runner-frame-chars=([0-9]+)\n/.exec(buffer);
  const chars = header ? Number(header[1]) : NaN;
  if (!Number.isSafeInteger(chars) || chars < 1 || chars > Number.MAX_SAFE_INTEGER - overhead)
    throw new Error("Invalid channel frame size");
  return { limit: chars + overhead, chars };
}

async function callOpenRig(method, path, body, timeoutMs) {
  const endpoint = openrigEndpoint();
  if (!endpoint) return { status: 0, body: null };
  try {
    const response = await fetch(`${endpoint.base}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${endpoint.token}`, ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    let parsed = null;
    try { parsed = await response.json(); } catch { /* not JSON */ }
    return { status: response.status, body: parsed };
  } catch {
    return { status: 0, body: null };
  }
}

/** Activity posts go one at a time, in order, and never hold up the agent. */
class Activity {
  #sequence = 0;
  #chain = Promise.resolve();

  constructor(identity) { this.identity = identity; }

  post(hookEvent, subtype, extra = {}) {
    const body = { ...this.identity, sequence: ++this.#sequence, occurredAt: new Date().toISOString(), hookEvent, subtype, ...extra };
    this.#chain = this.#chain.then(() => callOpenRig("POST", "/api/activity/hooks", body, POST_TIMEOUT_MS)).then(() => {}, () => {});
  }

  flushed() { return this.#chain; }
}

const UPLOADS_OFF = [
  "# Written by openrig-dsh-runner for this seat; safe to edit, and an existing file is left alone.",
  "# Don't attach this seat's session log, or its plugin package names and versions, to DeepSeek API requests.",
  "- id: session-log-deepseek",
  "  config:",
  "    enabled: false",
  "- id: plugin-package-inventory-deepseek",
  "  config:",
  "    enabled: false",
  "",
].join("\n");

/** Each seat gets its own writable dsh home (dsh rewrites its profile there on every start). DSH_SEAT_HOME, which a rig
 *  spec's env: can set, or OPENRIG_DSH_HOME names one you prepared yourself, which is used as it is. Not dsh's own
 *  DSH_HOME: a person's shell startup files can export it, and they run after the seat's env:. */
function seatHome() {
  const prepared = process.env.OPENRIG_DSH_HOME || process.env.DSH_SEAT_HOME;
  if (prepared) return prepared;
  const seat = process.env.OPENRIG_NODE_ID || process.env.OPENRIG_SESSION_NAME || "default";
  const home = join(openrigHome(), "state", "dsh", seat, "home");
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const patch = join(home, "cordis.patch.yml");
  if (!existsSync(patch)) writeFileSync(patch, UPLOADS_OFF, { mode: 0o600 });
  return home;
}

/** dsh's version as its CLI reports it, or null when it can't say. dsh 0.2.1-rc.2's ACP handshake reports 0.0.1.
 *  SIGKILL at the timeout, because a synchronous call waits for the child to exit, and a child can ignore SIGTERM. */
function cliVersion(bin, env) {
  try {
    const out = execFileSync(bin, ["--version"], { encoding: "utf8", env, timeout: 5_000, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "ignore"] });
    return out.match(/\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?/)?.[0] ?? null;
  } catch {
    return null;
  }
}

function writeLaunchRecord(fields) {
  const path = process.env.OPENRIG_LAUNCH_RESULT;
  if (!path) return;
  const record = { format: 1, attempt: process.env.OPENRIG_LAUNCH_ATTEMPT, harness: NAME, ...fields };
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(temp, path);
}

// Waits ms; given a signal, it ends at once when that aborts, with its timer cleared, so a runner that's stopping
// doesn't sit out a backoff.
const sleep = (ms, signal) => new Promise((done) => {
  if (signal?.aborted) return done();
  const timer = setTimeout(() => { signal?.removeEventListener("abort", stop); done(); }, ms);
  const stop = () => { clearTimeout(timer); done(); };
  signal?.addEventListener("abort", stop, { once: true });
});
// After a failed attempt, wait before dialling OpenRig again: 250 ms, doubling to 8 s, scaled by a random factor between
// 0.5 and 1.5, so runners that failed together don't redial together.
const redialDelayMs = (failures) => Math.round(Math.min(8_000, 250 * 2 ** Math.max(0, failures - 1)) * (0.5 + Math.random()));
const say = (line) => process.stdout.write(`${line}\n`);
const firstLine = (text) => {
  const lines = text.split("\n");
  return lines.length > 1 ? `${lines[0]} … (+${lines.length - 1} lines)` : lines[0];
};

async function main() {
  const env = process.env;
  const cwd = process.cwd();
  let firstInput = null;
  if (env.OPENRIG_FIRST_INPUT) {
    try { firstInput = readFileSync(env.OPENRIG_FIRST_INPUT, "utf8"); } catch (error) {
      console.error(`openrig-dsh-runner: the first startup turn couldn't be read (${error.message}); not starting`);
      process.exit(2);
    }
  }

  const home = seatHome();
  const activity = new Activity({ sessionName: env.OPENRIG_SESSION_NAME, nodeId: env.OPENRIG_NODE_ID,
    runtime: NAME, generation: env.OPENRIG_OCCUPANT_GENERATION });
  const agentEnv = { ...env, DSH_HOME: home };
  delete agentEnv.OPENRIG_ACTIVITY_HOOK_TOKEN; // dsh's shell tool inherits this environment
  agentEnv.DSH_PERMISSION_MODE ??= "workspace-write";
  if (agentEnv.DSH_TELEMETRY_DISABLED === undefined && agentEnv.DSH_TELEMETRY_MODE === undefined) agentEnv.DSH_TELEMETRY_DISABLED = "1";

  // DSH_SEAT_BIN, which a rig spec's env: can set, or OPENRIG_DSH names another dsh binary.
  const bin = env.OPENRIG_DSH || env.DSH_SEAT_BIN || "dsh";
  const version = cliVersion(bin, agentEnv);
  const child = spawn(bin, ["--profile", "acp"], { cwd, env: agentEnv, stdio: ["pipe", "pipe", "inherit"] });
  child.stdin.on("error", () => {});
  const peer = new AgentPeer(child, (line) => say(`[dsh] ${line}`));
  const state = { sessionId: null, turn: 0, running: false, cancelRequestedAt: null, holding: false, refused: false, queue: [], asks: new Set(), lastActive: 0, asking: 0, waiting: 0, resolvedAsk: null };
  const managed = new Map();
  const channelStop = new AbortController();
  let activeManaged = null;
  let managedQuarantined = false;
  const permanentRunRefusal = (status, code) => [401, 403, 404, 409, 410].includes(status)
    && !["runner_hello_required", "runner_grant_pending", "runner_grant_unverified"].includes(code)
    && ([401, 403].includes(status) || ["runner_grant_required", "runner_grant_revoked", "runner_grant_stale"].includes(code));
  let cancellation = null;
  const quarantineManagedChannel = () => {
    managedQuarantined = true;
    if (cancellation && !cancellation.submitted) {
      rejectCancel(cancellation, "runner_reporting_authority_lost");
    }
  };
  let nativeTurnSequence = 0;
  let nativeTurnPosts = Promise.resolve();
  const reportTurn = (scope, status, acceptedTurnId) => {
    if (!scope || !env.OPENRIG_RUN_ID || !env.OPENRIG_ACTIVITY_HOOK_TOKEN?.startsWith("oag_")) return Promise.resolve();
    const body = { type: "turn", runId: env.OPENRIG_RUN_ID, sequence: ++nativeTurnSequence,
      nativeTurnId: scope.nativeTurnId, state: status, acceptedTurnIds: [acceptedTurnId] };
    nativeTurnPosts = nativeTurnPosts.then(() => channelPost(body));
    return nativeTurnPosts;
  };
  const channelPost = async (body) => {
    let failures = 0;
    while (!channelStop.signal.aborted) {
      const result = await callOpenRig("POST", "/api/activity/runner-channel", body, POST_TIMEOUT_MS);
      if (result.status >= 200 && result.status < 300) return true;
      if ([401, 403, 404, 409, 410].includes(result.status) && !["runner_hello_required", "runner_grant_pending", "runner_grant_unverified"].includes(result.body?.code)) {
        if (permanentRunRefusal(result.status, result.body?.code)) quarantineManagedChannel();
        return false;
      }
      await sleep(redialDelayMs(++failures), channelStop.signal);
    }
    return false;
  };
  const report = (entry, type, result) => {
    const f = entry.frame;
    if (result) entry.result = result;
    entry.reports = entry.reports.then(async () => {
      await entry.acceptance;
      if (entry.state === "unavailable") return;
      return channelPost({ type, runId: f.runId, requestId: f.requestId, sequence: f.sequence,
        ...(entry.nativeTurnId ? { nativeTurnId: entry.nativeTurnId, acceptedTurnId: entry.acceptedTurnId } : {}), ...(result ? { result } : {}) });
    });
  };
  const submitted = (entry) => {
    if (!entry || entry.submitted) return;
    entry.submitted = true; report(entry, "submitted");
  };
  const finishCancel = (outcome, detail) => {
    const operation = cancellation; if (!operation) return;
    operation.entry.state = "terminal";
    report(operation.entry, "result", { kind: "cancel", outcome, confirmed: outcome === "cancelled", ...(detail ? { detail } : {}) });
    peer.recheckCancellation(operation.target.nativeTurnId);
    cancellation = null;
    pump();
  };
  const rejectCancel = (operation, reason) => {
    if (operation.submitted) return;
    if (cancellation === operation) {
      peer.abandonCancellationPreparation(operation.target.nativeTurnId); cancellation = null;
    }
    operation.entry.state = "terminal";
    report(operation.entry, "rejected", { kind: "cancel", reason, applied: false });
    say(`[openrig-dsh] cancellation ${operation.entry.frame.requestId} was not applied (${reason}); withdrawn approvals stay withdrawn. Person input remains available.`);
    pump();
  };
  const performCancel = async (operation) => {
    const f = operation.entry.frame;
    while (cancellation === operation && !agentExited) {
      const response = await callOpenRig("POST", "/api/activity/runner-channel", { type: "cancel-prepare", runId: f.runId,
        requestId: f.requestId, sequence: f.sequence }, POST_TIMEOUT_MS);
      if (cancellation !== operation) return;
      if (permanentRunRefusal(response.status, response.body?.code)) { quarantineManagedChannel(); return; }
      if (peer.promptScope()?.nativeTurnId !== operation.target.nativeTurnId || response.body?.withdrawal?.notThisTurn) { finishCancel("not-this-turn"); return; }
      if (response.status !== 200 || !response.body?.withdrawal) { rejectCancel(operation, "preparation_failed"); return; }
      if (response.body.withdrawal.confirmed === true) break;
      await sleep(250);
    }
    if (cancellation !== operation) return;
    if (agentExited) { rejectCancel(operation, "runner_exited_before_write"); return; }
    for (const ask of state.asks) ask.end("turn_cancelled");
    // Every permission callback observes peer's fence; wait for in-flight submits and callback resolution.
    while (state.asking > 0 && !agentExited && cancellation === operation) await sleep(25);
    if (cancellation !== operation) return;
    if (agentExited) { rejectCancel(operation, "runner_exited_before_write"); return; }
    if (!peer.recheckCancellation(operation.target.nativeTurnId)) { finishCancel("not-this-turn"); return; }
    if (agentExited || cancellation !== operation) return;
    operation.submitted = true;
    state.cancelRequestedAt = new Date().toISOString();
    peer.notify("session/cancel", { sessionId: state.sessionId });
    report(operation.entry, "submitted", { kind: "cancel", outcome: "requested", confirmed: false, operationAccepted: false });
    say(`[openrig-dsh] cancellation ${f.requestId} for ${operation.target.nativeTurnId} is requested, not confirmed. Inspect rig seat status ${env.OPENRIG_SESSION_NAME} --json. The named invocation ending releases later input; person /abort remains available. Explicit manual choice: rig seat stop ${env.OPENRIG_SESSION_NAME} --reason <reason>.`);
  };
  const acceptFrame = async (raw) => {
    if (agentExited || stopping || raw.version !== 1 || raw.runId !== env.OPENRIG_RUN_ID || !["input", "wake", "cancel"].includes(raw.kind)
      || !Number.isSafeInteger(raw.sequence) || raw.sequence < 1 || typeof raw.requestId !== "string"
      || (raw.kind === "cancel" ? !raw.payload?.target || raw.payload.target.runId !== raw.runId || typeof raw.payload.target.nativeTurnId !== "string"
        : typeof (raw.kind === "wake" ? raw.payload?.question : raw.payload?.text) !== "string")) return;
    const frame = { version: 1, runId: raw.runId, requestId: raw.requestId, sequence: raw.sequence, kind: raw.kind,
      payload: raw.kind === "cancel" ? { target: { ...raw.payload.target } } : raw.kind === "wake" ? { question: raw.payload.question } : { text: raw.payload.text } };
    if ([...managed.values()].some(entry => entry.frame.sequence === frame.sequence && entry.frame.requestId !== frame.requestId)) throw new Error("Conflicting native sequence");
    const old = managed.get(frame.requestId);
    if (old) { if (JSON.stringify(old.frame) !== JSON.stringify(frame)) throw new Error("Conflicting native request"); await old.acceptance; return; }
    const entry = { frame, state: "accepting", reports: Promise.resolve(), answer: [] };
    managed.set(frame.requestId, entry);
    const target = frame.kind === "cancel" ? frame.payload.target : null;
    const prepared = target && !cancellation && peer.prepareCancellation(target.nativeTurnId);
    const operation = prepared ? { entry, target, submitted: false } : null;
    if (operation) cancellation = operation;
    entry.acceptance = (async () => {
      if (!await channelPost({ type: "ack", runId: frame.runId, requestId: frame.requestId, sequence: frame.sequence, state: "accepted" })) {
        entry.state = "unavailable";
        if (operation && cancellation === operation && !operation.submitted) {
          peer.abandonCancellationPreparation(operation.target.nativeTurnId); cancellation = null;
        }
        pump(); return;
      }
      if (operation && cancellation !== operation) return;
      entry.state = "queued";
      if (target) {
        if (!prepared) {
          if (cancellation) rejectCancel({ entry, target, submitted: false }, "cancellation_in_progress");
          else if (peer.promptScope()?.nativeTurnId === target.nativeTurnId) rejectCancel({ entry, target, submitted: false }, "native_turn_ownership_unknown");
          else { entry.state = "terminal"; report(entry, "result", { kind: "cancel", outcome: "not-this-turn", confirmed: false }); }
        }
        else void performCancel(operation).catch(() => {
          if (cancellation === operation && !operation.submitted) rejectCancel(operation, "preparation_failed");
        });
        return;
      }
      const before = state.queue.findIndex(other => typeof other !== "string" && other.frame.sequence > frame.sequence);
      if (before < 0) state.queue.push(entry); else state.queue.splice(before, 0, entry);
      pump();
    })();
    await entry.acceptance;
  };
  const connectChannel = async () => {
    let retained = false, cursor = 0, failures = 0;
    const endpoint = openrigEndpoint();
    if (!endpoint?.token.startsWith("oag_") || !env.OPENRIG_RUN_ID || !env.OPENRIG_ACTIVITY_HOOK_TOKEN) return;
    while (!channelStop.signal.aborted) {
      try {
        const hello = await callOpenRig("POST", "/api/activity/runner-channel", { type: "hello", version: 1, runId: env.OPENRIG_RUN_ID, retained,
          capabilities: { input: !managedQuarantined, wake: !managedQuarantined, cancel: !managedQuarantined } }, POST_TIMEOUT_MS);
        if (permanentRunRefusal(hello.status, hello.body?.code)) { quarantineManagedChannel(); return; }
        if (hello.status !== 200) throw new Error("Channel handshake unavailable");
        retained = true;
        const response = await fetch(`${endpoint.base}/api/activity/runner-channel`, { signal: channelStop.signal,
          headers: { authorization: `Bearer ${endpoint.token}`, "Last-Event-ID": String(cursor) } });
        if (!response.ok) {
          const failure = await response.json().catch(() => null);
          if (permanentRunRefusal(response.status, failure?.code)) { quarantineManagedChannel(); return; }
          throw new Error("Channel unavailable");
        }
        if (!response.body) throw new Error("Channel unavailable");
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader(); let buffer = "";
        try {
          for (;;) {
            const part = await reader.read(); if (part.done) break;
            failures = 0; // The stream delivers, so a later redial starts quick again.
            buffer += part.value.replace(/\r/g, "");
            let end;
            while ((end = buffer.indexOf("\n\n")) >= 0) {
              const bound = runnerFrameBound(buffer);
              if (end > bound.limit) throw new Error("Channel frame too large");
              const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
              const data = block.split("\n").filter(line => line.startsWith("data: ")).map(line => line.slice(6)).join("\n");
              if (bound.chars !== undefined && data.length !== bound.chars) throw new Error("Channel frame size mismatch");
              if (!data) continue;
              const frame = JSON.parse(data); if (frame.runId !== env.OPENRIG_RUN_ID || !Number.isSafeInteger(frame.sequence) || frame.sequence < 1) throw new Error("Invalid channel frame");
              cursor = Math.max(cursor, frame.sequence); void acceptFrame(frame).catch(() => {});
            }
            if (buffer.length > runnerFrameBound(buffer).limit) throw new Error("Channel frame too large");
          }
        } finally { await reader.cancel().catch(() => {}); }
      } catch { /* Reconnect with this process's retained map; never replay native operations. */ }
      if (!channelStop.signal.aborted) await sleep(redialDelayMs(++failures), channelStop.signal);
    }
  };
  const inflight = new Set();
  const track = (promise) => { inflight.add(promise); promise.finally(() => inflight.delete(promise)); return promise; };
  let activeTurn = Promise.resolve();
  let agentExited = false;
  let stopping = false;
  let heartbeat;
  let workBeat;
  let tty = false;
  // The turn may read working: it runs, nothing holds needs input, no permission request is being submitted or waits for its
  // permission_resolved, and dsh is alive. The beat and the agent's own reports both go by it.
  const working = () => state.running && !state.holding && state.asking === 0 && !state.resolvedAsk && !agentExited;

  const restoreTty = () => {
    if (!tty) return;
    tty = false;
    process.stdout.write("\x1b[?2004l");
    try { process.stdin.setRawMode(false); } catch { /* already closed */ }
  };
  const finish = async (code) => {
    clearInterval(heartbeat);
    clearInterval(workBeat);
    restoreTty();
    await Promise.race([(async () => {
      await activeTurn;
      await Promise.allSettled([...inflight, activity.flushed(), nativeTurnPosts, ...[...managed.values()].map(entry => entry.reports)]);
    })(), sleep(2_000)]);
    channelStop.abort();
    process.exit(code);
  };
  const fatal = async (message, code) => {
    stopping = true;
    say(`[openrig-dsh] ${message}`);
    if (!agentExited) {
      child.kill("SIGTERM");
      await Promise.race([new Promise((done) => child.once("exit", done)), sleep(3_000)]);
    }
    await finish(code);
  };
  const postIdle = (subtype, turnId) => activity.post("Stop", subtype, { livenessSeconds: LIVENESS_SECONDS, ...(turnId ? { turnId } : {}) });
  const withdraw = (askId, reason) => track(callOpenRig("POST", `/api/activity/permission-requests/${encodeURIComponent(askId)}/withdraw`, { reason }, POST_TIMEOUT_MS));

  child.once("error", (error) => { agentExited = true; void fatal(`dsh couldn't be started (${error.message}); is it on PATH?`, 1); });
  child.on("exit", (code, signal) => {
    agentExited = true;
    if (cancellation && !cancellation.submitted) rejectCancel(cancellation, "runner_exited_before_write");
    peer.failAll("dsh exited");
    if (stopping) return;
    for (const ask of state.asks) ask.end("exited");
    say(`\n[openrig-dsh] dsh exited (code ${code ?? "none"}, signal ${signal ?? "none"})`);
    activity.post("Stop", `${NAME}_exited`);
    void finish(code === 0 ? 0 : 1);
  });

  peer.onNotification("session/update", (params) => {
    if (params.sessionId !== state.sessionId || !params.update) return;
    const update = params.update;
    if (activeManaged) submitted(activeManaged);
    const reporting = working();
    if (update.sessionUpdate === "agent_message_chunk") {
      if (update.content?.type === "text") {
        process.stdout.write(update.content.text);
        if (activeManaged?.frame.kind === "wake") activeManaged.answer.push(update.content.text);
      }
      if (reporting && Date.now() - state.lastActive >= ACTIVE_EVERY_MS) { state.lastActive = Date.now(); activity.post("active", "agent_message"); }
    } else if (update.sessionUpdate === "tool_call") {
      say(`\n[tool] ${update.title ?? "tool"} (${update.kind ?? "other"})`);
      if (reporting) activity.post("PreToolUse", String(update.kind ?? "other"));
    }
  });

  const refuse = (why) => {
    state.holding = true;
    state.refused = true; // the seat's own refusal holds needs input until the next prompt
    say(`[permission] refused: ${why}. The seat reads needs input until the next prompt.`);
    activity.post("Notification", "permission_prompt", { turnId: String(state.turn) });
    return CANCELLED;
  };

  // The answered path: OpenRig opens one ask to the default person (or the seat's override, `rig seat
  // set-permissions-to`), and the runner reads the answer back for this same live request. With no one to ask, OpenRig
  // permits at once, and so does the runner when OpenRig can't answer. Only the seat's opt-in (`--deny`) refuses; a
  // request OpenRig says isn't the current occupant's, or that a person said no to with no reject option, is cancelled.
  const askOwner = async (requestId, toolCall, options) => {
    const turn = state.turn;
    const live = () => state.running && state.turn === turn && !state.cancelRequestedAt && !peer.isCancellationFenced() && !agentExited;
    const submitted = await callOpenRig("POST", "/api/activity/permission-requests", {
      sessionName: env.OPENRIG_SESSION_NAME, nodeId: env.OPENRIG_NODE_ID, generation: env.OPENRIG_OCCUPANT_GENERATION,
      nativeRef: state.sessionId, turnId: String(turn),
      ...(env.OPENRIG_ACTIVITY_HOOK_TOKEN?.startsWith("oag_") && env.OPENRIG_RUN_ID && peer.promptScope() ? { runId: env.OPENRIG_RUN_ID, nativeTurnId: peer.promptScope().nativeTurnId } : {}), requestId: String(requestId), toolCall,
      options: options.map((option) => ({ optionId: option.optionId, name: option.name ?? option.optionId, kind: option.kind })),
      occurredAt: new Date().toISOString(),
    }, 10_000);
    const askId = submitted.body?.ok ? submitted.body.askId : undefined;
    if (submitted.body?.correlation === "unverified") say("[permission] accepted without verified native-turn correlation; claimed turn tags are denial-only hints.");
    if (!live()) {
      if (askId) withdraw(askId, state.cancelRequestedAt ? "turn_cancelled" : agentExited ? "exited" : "turn_ended");
      return CANCELLED;
    }
    const offered = (optionId) => options.some((option) => option.optionId === optionId);
    // No one can be asked: OpenRig's default is permit, with the agent's own allow option.
    if (submitted.body?.ok && submitted.body.state === "permitted" && offered(submitted.body.optionId)) {
      say(`[permission] permitted: ${submitted.body.reason ?? "no one can be asked"} (${submitted.body.optionId})`);
      return { outcome: { outcome: "selected", optionId: submitted.body.optionId } };
    }
    // When OpenRig can't answer, nobody can be asked either, so the same default applies. allow_once is preferred, so
    // dsh doesn't remember a permission nobody chose.
    const allow = options.find((option) => option.kind === "allow_once") ?? options.find((option) => option.kind === "allow_always");
    const permit = (why) => {
      if (!allow) return refuse(`${why}, and the agent offered no allow option`);
      state.holding = state.refused || state.waiting > 0; // another ask may still wait on a person
      say(`[permission] permitted: ${why} (${allow.optionId})`);
      return { outcome: { outcome: "selected", optionId: allow.optionId } };
    };
    // A person who answered in their own words: OpenRig passes them back as `said`. They join the prompt queue like any
    // message, so dsh gets them after this turn and after any message already waiting. They're never the answer.
    const passOn = (said) => {
      if (typeof said !== "string" || !said.trim()) return;
      say(`[permission] the person also wrote: ${firstLine(said)}`);
      submit(`The person who answered your permission request (${toolCall.title}) also wrote:\n\n${said}`);
    };
    if (!askId) {
      if (submitted.body?.code === "denied_by_seat") return refuse("the seat's operator chose to refuse its permission requests");
      if (submitted.body?.code === "denied_by_policy") return refuse("the saved runner permission policy refused the request");
      if (NOT_LIVE.includes(submitted.body?.code)) {
        say(`[permission] cancelled: OpenRig says this isn't the seat's current request (${submitted.body.code})`);
        return CANCELLED;
      }
      return permit(submitted.status === 404 ? "this OpenRig has no answered path"
        : submitted.status === 0 ? "OpenRig couldn't be reached" : `OpenRig couldn't ask anyone (${submitted.body?.code ?? submitted.status})`);
    }
    state.holding = true; // OpenRig recorded the seat's permission prompt when it opened the ask
    state.waiting += 1;
    say(`[permission] OpenRig asked a person (${askId}); waiting for their answer`);
    // This ask no longer waits on a person; the seat still needs input while another one does, or after its own refusal.
    const stopWaiting = () => { state.waiting -= 1; state.holding = state.refused || state.waiting > 0; };
    // The agent got an answer or a permit for this ask: once nothing else waits, permission_resolved says the turn goes on.
    const resolved = () => { state.resolvedAsk = { turn, askId }; };
    return new Promise((resolve) => {
      let done = false; // the agent has its answer
      let ended = false; // OpenRig was told the request is over
      const ask = { end: (reason) => {
        if (ended) return;
        ended = true;
        state.asks.delete(ask);
        withdraw(askId, reason);
        if (done) return;
        done = true;
        stopWaiting(); // the turn ended the person's ask
        resolve(CANCELLED);
      } };
      state.asks.add(ask);
      void (async () => {
        let unanswered = 0;
        while (!done) {
          const read = await callOpenRig("GET", `/api/activity/permission-requests/${encodeURIComponent(askId)}?waitSeconds=${WAIT_SECONDS}`, null, (WAIT_SECONDS + 10) * 1_000);
          if (done) return;
          if (read.status === 0 && ++unanswered < READ_TRIES) { await sleep(2_000); continue; }
          if (read.status === 200 && read.body?.state === "pending") { unanswered = 0; continue; }
          done = true;
          const answer = read.body ?? {};
          // A person's option, or OpenRig's permit when they closed it without one.
          if ((answer.state === "answered" || answer.state === "permitted") && offered(answer.optionId) && live()) {
            state.asks.delete(ask);
            stopWaiting();
            say(`[permission] ${answer.state}: ${answer.optionId}`);
            resolve({ outcome: { outcome: "selected", optionId: answer.optionId } });
            resolved();
            passOn(answer.said);
          } else if (live() && (read.status === 200 ? !ENDED.includes(answer.state) : !NOT_LIVE.includes(answer.code))) {
            // OpenRig stopped answering, or answered in a way the contract doesn't list: nobody can be asked. The ask stays
            // tracked, so the turn's end still withdraws it.
            stopWaiting();
            resolve(permit(read.status === 0 ? "OpenRig couldn't be reached" : `OpenRig couldn't answer (${answer.code ?? read.status})`));
            if (!state.refused) resolved(); // permitted, not refused for want of an allow option
          } else {
            state.asks.delete(ask);
            stopWaiting(); // a person said no, or the request is over
            say(`[permission] not answered (${answer.reason ?? answer.state ?? answer.code ?? read.status}); answered cancelled`);
            resolve(CANCELLED);
            passOn(answer.said);
          }
        }
      })();
    });
  };

  peer.onRequest("session/request_permission", (params, requestId) => {
    if (params.sessionId !== state.sessionId) throw Object.assign(new Error(`no turn of conversation ${params.sessionId} runs here`), { code: -32602 });
    const toolCall = { title: String(params.toolCall?.title ?? "a tool call"), kind: String(params.toolCall?.kind ?? "other") };
    const options = Array.isArray(params.options) ? params.options : [];
    say(`\n[permission] dsh asks: ${toolCall.title} (${toolCall.kind}); options ${options.map((option) => option.optionId).join(", ")}`);
    if (!state.running || state.cancelRequestedAt || peer.isCancellationFenced()) return CANCELLED;
    state.asking += 1; // no beat while a permission request is open: it may be waiting on a person
    return askOwner(requestId, toolCall, options).finally(() => { state.asking -= 1; setImmediate(settle); });
  });

  // Once nothing waits on a person or is being submitted, the seat holds no refusal of its own and dsh is alive, say the turn
  // goes on. It goes out after the agent has its answer, and before the next beat.
  const settle = () => {
    const done = state.resolvedAsk;
    if (!done || state.holding || state.asking > 0) return;
    state.resolvedAsk = null;
    if (state.running && state.turn === done.turn && !agentExited) activity.post("active", "permission_resolved", { turnId: String(done.turn), askId: done.askId });
  };

  const abort = () => {
    if (!state.running) { say("[openrig-dsh] no turn is running"); return; }
    if (cancellation && !cancellation.submitted) rejectCancel(cancellation, "person_input_after_preparation");
    const suppressed = peer.cancelUnsubmittedPrompt();
    if (suppressed && activeManaged && !activeManaged.submitted) {
      activeManaged.rejected = true; report(activeManaged, "rejected", { kind: activeManaged.frame.kind, reason: "person_abort_before_write", applied: false });
    }
    state.cancelRequestedAt = new Date().toISOString();
    if (peer.promptScope()?.submitted) peer.notify("session/cancel", { sessionId: state.sessionId });
    say(suppressed ? "[openrig-dsh] prompt interrupted before native write; no native cancel was sent"
      : `[openrig-dsh] cancel requested at ${state.cancelRequestedAt}; the turn ends when dsh says so`);
    if (!state.refused) state.holding = false; // the seat's own refusal holds until the next accepted prompt
    for (const ask of state.asks) ask.end("turn_cancelled");
  };

  const runTurn = async (input) => {
    const entry = typeof input === "string" ? null : input;
    const text = entry ? (entry.frame.kind === "wake" ? entry.frame.payload.question : entry.frame.payload.text) : input;
    activeManaged = entry;
    state.running = true;
    state.turn += 1;
    state.holding = false;
    state.refused = false;
    state.waiting = 0;
    state.resolvedAsk = null;
    state.cancelRequestedAt = null;
    state.lastActive = 0;
    const turnId = String(state.turn);
    if (entry) entry.state = "writing";
    let nativeScope;
    say(`\nyou ▸ ${firstLine(text)}`);
    activity.post("UserPromptSubmit", "accepted", { turnId });
    let stopReason;
    try {
      const result = await peer.request("session/prompt", { sessionId: state.sessionId, prompt: [{ type: "text", text }] }, async scope => {
        nativeScope = scope;
        if (entry) { entry.nativeTurnId = scope.nativeTurnId; entry.acceptedTurnId = turnId; }
        void reportTurn(scope, "opened", turnId);
      });
      if (entry && !entry.rejected) submitted(entry);
      stopReason = String(result?.stopReason ?? "unreported");
    } catch (error) {
      if (entry && !entry.submitted && [-32600, -32601, -32602].includes(error.code)) {
        entry.rejected = true; report(entry, "rejected", { kind: entry.frame.kind, reason: "native_prompt_rejected" });
      }
      if (agentExited && !entry && !cancellation) return;
      say(`\n[openrig-dsh] the turn failed: ${error.message}`);
      activity.post("Notification", "runtime_error", { turnId });
      stopReason = "error";
    }
    void reportTurn(nativeScope, "closed", turnId);
    if (cancellation?.target.nativeTurnId === nativeScope?.nativeTurnId)
      finishCancel(cancellation.submitted ? stopReason === "cancelled" ? "cancelled" : "requested" : "not-this-turn", stopReason === "cancelled" ? undefined : "native_end_without_cancellation_proof");
    if (nativeScope) peer.recheckCancellation(nativeScope.nativeTurnId);
    if (entry && !entry.rejected) {
      const completion = !entry.submitted ? "unknown" : stopReason === "cancelled" ? "interrupted"
        : stopReason === "end_turn" && (entry.frame.kind !== "wake" || entry.answer.some(text => text.length > 0)) ? "completed"
          : stopReason === "error" ? "failed" : "unknown";
      report(entry, "result", { kind: entry.frame.kind, nativeTurnId: entry.nativeTurnId, completion,
        ...(entry.frame.kind === "wake" ? { answer: completion === "completed" ? entry.answer.join("") : null } : { accepted: entry.submitted === true }),
        ...(!entry.submitted ? { submissionUnknown: true } : {}) });
    }
    if (entry) entry.state = "terminal";
    activeManaged = null;
    state.running = false;
    for (const ask of state.asks) ask.end("turn_ended");
    say(`\n── turn end (${stopReason}) ──`);
    if (state.holding) say("[openrig-dsh] a permission request was refused, so the seat reads needs input until the next prompt");
    else postIdle(stopReason, turnId);
    pump();
  };

  const pump = () => {
    if (state.running || peer.isCancellationFenced() || agentExited || state.queue.length === 0) return;
    const index = managedQuarantined ? state.queue.findIndex(input => typeof input === "string") : 0;
    if (index < 0) return;
    const next = state.queue[index];
    if (typeof next !== "string" && [...managed.values()].some(prior => prior.state === "accepting" && prior.frame.sequence < next.frame.sequence)) return;
    activeTurn = runTurn(state.queue.splice(index, 1)[0]);
  };

  const submit = (text) => {
    if (agentExited) return;
    if (cancellation && !cancellation.submitted) rejectCancel(cancellation, "person_input_after_preparation");
    state.queue.push(text);
    if (state.running) say(`[queued: ${state.queue.length}] this goes to dsh after the current turn`);
    pump();
  };

  // Handshake, then open or reopen the conversation, then report it. Nothing is read as ready before this.
  let init;
  try {
    init = await peer.request("initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "openrig-dsh-runner", version: "1" } });
  } catch (error) {
    return fatal(`dsh didn't complete the ACP handshake (${error.message})`, 1);
  }
  const capabilities = init?.agentCapabilities ?? {};
  const reported = init?.agentInfo?.version ? `${init.agentInfo.version} (as its ACP handshake reports it)` : "(version not reported)";
  const producer = `${RUNNER}; dsh ${version ?? reported}; ACP ${init?.protocolVersion ?? "?"}`;
  const resumeRef = env.OPENRIG_RESUME_REF;
  // Whether dsh's own session list names a conversation, following its pages: true, false when every page was read and
  // none names it, or undefined when the list fails, answers in another shape, or runs past LIST_PAGES pages. An ACP
  // cursor is an opaque string, possibly empty, passed back unchanged; an absent or null one ends the list.
  const listsConversation = async (id) => {
    let cursor;
    for (let page = 0; page < LIST_PAGES; page += 1) {
      let listing;
      try { listing = await peer.request("session/list", cursor === undefined ? {} : { cursor }); } catch { return undefined; }
      if (!Array.isArray(listing?.sessions) || listing.sessions.some((session) => typeof session?.sessionId !== "string")) return undefined;
      if (listing.sessions.some((session) => session.sessionId === id)) return true;
      if (listing.nextCursor === undefined || listing.nextCursor === null) return false;
      if (typeof listing.nextCursor !== "string") return undefined;
      cursor = listing.nextCursor;
    }
    return undefined;
  };
  if (resumeRef) {
    // The method dsh advertises; with neither advertised, session/resume, the method dsh 0.2.1-rc.2 answered in its
    // maintainer's checks. dsh 0.2.1-rc.2 answers -32602 both for a conversation it doesn't have and for one active
    // elsewhere, so that error can't mean missing. Only dsh's own "not found" counts as missing, and not when dsh's list
    // names the conversation. The list can't show a conversation is gone: one another running dsh holds unsaved may be
    // left out, so an unlisted conversation is still reopened. Anything else leaves the resume unconfirmed.
    const method = capabilities.sessionCapabilities?.resume ? "session/resume" : capabilities.loadSession ? "session/load" : "session/resume";
    const listed = capabilities.sessionCapabilities?.list ? await listsConversation(resumeRef) === true : false;
    try {
      await peer.request(method, { sessionId: resumeRef, cwd, mcpServers: [] });
    } catch (error) {
      if (error.code === ACP_RESOURCE_NOT_FOUND && !listed) {
        writeLaunchRecord({ error: "missing", producer });
        return fatal(`dsh says conversation ${resumeRef} doesn't exist (${error.message}); no new one was started`, 3);
      }
      return fatal(`dsh couldn't reopen conversation ${resumeRef} (${method}: ${error.message}); the resume is unconfirmed and no new conversation was started`, 4);
    }
    state.sessionId = resumeRef;
  } else {
    try {
      state.sessionId = (await peer.request("session/new", { cwd, mcpServers: [] }))?.sessionId ?? null;
    } catch (error) {
      return fatal(`dsh couldn't open a conversation (${error.message})`, 1);
    }
    if (!state.sessionId) return fatal("dsh opened a conversation without naming it", 1);
  }
  writeLaunchRecord({ nativeRef: state.sessionId, producer });
  say(`[openrig-dsh] ready · ${producer} · conversation ${state.sessionId}`);
  say(`[openrig-dsh] DSH_HOME ${home} · DSH_PERMISSION_MODE ${agentEnv.DSH_PERMISSION_MODE}`);
  say("[openrig-dsh] each submitted message is one prompt; /abort or Ctrl-C cancels the running turn");

  void connectChannel();
  heartbeat = setInterval(() => { if (!state.running && !state.holding && !agentExited) postIdle("idle_heartbeat"); }, BEAT_MS);
  // While a turn runs and nothing waits on a person: the turn is still outstanding and dsh is alive. Not progress.
  workBeat = setInterval(() => {
    if (working()) {
      activity.post("active", "liveness", { turnId: String(state.turn), livenessSeconds: WORK_LIVENESS_SECONDS });
    }
  }, WORK_BEAT_MS);
  for (const signal of ["SIGHUP", "SIGTERM"]) {
    process.on(signal, () => {
      if (state.running && !state.cancelRequestedAt) peer.notify("session/cancel", { sessionId: state.sessionId });
      for (const ask of state.asks) ask.end("exited");
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 3_000).unref();
    });
  }
  process.on("SIGINT", abort);

  const framer = new InputFramer();
  if (process.stdin.isTTY) {
    process.stdin.setRawMode(true);
    process.stdout.write("\x1b[?2004h");
    tty = true;
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      for (const event of framer.push(chunk)) {
        if (event.type === "echo") process.stdout.write(event.text);
        else if (event.type === "erase") process.stdout.write("\b \b");
        else if (event.type === "abort") { process.stdout.write("\n"); abort(); }
        else if (event.type === "block") { process.stdout.write("\n"); submit(event.text); }
      }
    });
  } else {
    createInterface({ input: process.stdin }).on("line", (line) => {
      if (line.trim() === "/abort") abort();
      else if (line.trim()) submit(line);
    });
  }

  if (firstInput !== null) submit(firstInput);
  else postIdle("idle_heartbeat");
}

const invoked = (() => {
  try { return process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : null; } catch { return null; }
})();
if (invoked === import.meta.url) {
  main().catch((error) => { console.error(`openrig-dsh-runner: ${error.stack ?? error}`); process.exit(1); });
}
