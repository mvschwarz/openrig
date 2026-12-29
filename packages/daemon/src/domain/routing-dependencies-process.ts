// #5017 / #5129: the routing report runs in a disposable child, never on the daemon's event loop or its live connection.
// Adapted from #5078 by @PohpeDJH (routing-diagnostics-process.ts: parent-side deadline, SIGKILL, one host and one rig
// slot with no backlog, slots held until the child exits, the daemon's own host id passed in). Changes here: the child's
// output is discarded, its message is validated and bound to the request, and one settlement decides the outcome.
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { getNetworkLocations, getSelfHostId } from "./hosts/fanout-contract.js";
import type { RoutingReport } from "./routing-dependencies.js";

/** The parent's deadline for the whole child: startup, the read, serialization and completion. It leaves room within the
 *  CLI's one-second budget for the answer to arrive. A deadline is a termination policy, not a real-time promise. */
export const ROUTING_WORKER_DEADLINE_MS = 850;
/** The largest report message accepted from the child. */
export const ROUTING_REPORT_MAX_BYTES = 1_048_576;

export interface RoutingWorkerRequest {
  filename: string;
  rigId?: string;
  delete?: boolean;
  selfHostId: string | null;
  /** This computer's locations on its networks, which a route names this computer by as well as by its id. Optional: a
   *  request without them reads only the id as this computer. */
  networkLocations?: string[];
  /** The child measures its serialized answer in UTF-8 bytes and sends "too-large" instead of anything over this, so an
   *  oversized report is never put on the IPC channel. The parent checks again on receipt. */
  maxBytes: number;
}

export type RoutingUnavailableWhy =
  | "busy" | "timeout" | "aborted" | "no-file" | "spawn-failed" | "failed" | "no-report" | "malformed" | "too-large"
  | "mismatch" | "rigs-unreadable";

export type RoutingWorkerOutcome =
  | { kind: "report"; report: RoutingReport }
  | { kind: "not-found" }
  | { kind: "unavailable"; why: RoutingUnavailableWhy };

export interface RoutingWorkerOptions {
  /** The script to run and its node arguments (tests); default: the compiled worker, or the source one through tsx. */
  entry?: { script: string; args: string[]; execArgv: string[] };
  deadlineMs?: number;
  maxMessageBytes?: number;
  /** Called with the child's pid once it is spawned (tests). */
  onSpawn?: (pid: number) => void;
  /** Called after each message from the child is recorded (tests: an abort exactly between message and close). */
  onMessage?: () => void;
}

const unavailable = (why: RoutingUnavailableWhy): RoutingWorkerOutcome => ({ kind: "unavailable", why });
const isString = (value: unknown): value is string => typeof value === "string";
const isStrings = (value: unknown): value is string[] => Array.isArray(value) && value.every(isString);

function isFinding(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const f = value as Record<string, unknown>;
  return (f["kind"] === "state" || f["kind"] === "dependency") && isString(f["code"]) && isString(f["seat"])
    && isString(f["message"]) && (f["action"] === undefined || isString(f["action"]))
    && (f["seats"] === undefined || isStrings(f["seats"])) && (f["rows"] === undefined || isStrings(f["rows"]))
    && (f["count"] === undefined || (typeof f["count"] === "number" && Number.isFinite(f["count"])));
}

/** The child's message as an outcome for this request: a report of the scope and rig asked for, not-found for a rig
 *  request, or the one failure the child may name. Anything else, or anything over the size cap, is unusable. */
function validate(value: unknown, request: { rigId?: string }, maxBytes: number): RoutingWorkerOutcome {
  let size: number;
  try { size = Buffer.byteLength(JSON.stringify(value) ?? ""); } catch { return unavailable("malformed"); }
  if (size > maxBytes) return unavailable("too-large");
  if (!value || typeof value !== "object") return unavailable("malformed");
  const message = value as Record<string, unknown>;
  if (message["kind"] === "not-found") return request.rigId !== undefined ? { kind: "not-found" } : unavailable("mismatch");
  if (message["kind"] === "unavailable") {
    return message["why"] === "rigs-unreadable" ? unavailable("rigs-unreadable")
      : message["why"] === "too-large" ? unavailable("too-large") : unavailable("malformed");
  }
  if (message["kind"] !== "report") return unavailable("malformed");
  const report = message["report"] as Record<string, unknown> | undefined;
  if (!report || typeof report !== "object" || (report["scope"] !== "rig" && report["scope"] !== "host")
    || !Array.isArray(report["findings"]) || !report["findings"].every(isFinding) || !isStrings(report["unavailable"])
    || (report["rigId"] !== undefined && !isString(report["rigId"]))) return unavailable("malformed");
  const wanted = request.rigId === undefined ? { scope: "host", rigId: undefined } : { scope: "rig", rigId: request.rigId };
  if (report["scope"] !== wanted.scope || report["rigId"] !== wanted.rigId) return unavailable("mismatch");
  return { kind: "report", report: report as unknown as RoutingReport };
}

/** One settlement predicate over the child's message (M), the deadline or a cancel (T) and its close (C). A report is
 *  accepted only when a single valid message arrived and the child then closed cleanly, all before T. Any T first is
 *  unavailable; a close with no message, a second message or a dirty close is unavailable. Decided once: later events
 *  change nothing, so a T after an accepted clean close can't retract it. */
export class WorkerSettlement {
  private received: RoutingWorkerOutcome | "duplicate" | null = null;
  private decided: RoutingWorkerOutcome | null = null;

  constructor(private readonly request: { rigId?: string }, private readonly maxBytes: number) {}

  get outcome(): RoutingWorkerOutcome | null { return this.decided; }

  message(value: unknown): void {
    if (this.decided) return;
    this.received = this.received === null ? validate(value, this.request, this.maxBytes) : "duplicate";
  }

  deadline(why: "timeout" | "aborted" = "timeout"): void {
    if (!this.decided) this.decided = unavailable(why);
  }

  close(code: number | null): void {
    if (this.decided) return;
    this.decided = code !== 0 ? unavailable("failed")
      : this.received === null ? unavailable("no-report")
      : this.received === "duplicate" ? unavailable("malformed")
      : this.received;
  }
}

// One slot for host inspection and one for a pre-stop rig report, each held until its child has actually exited.
const running = { host: false, rig: false };

/** Which slots are held (tests). */
export function routingWorkerSlotsInUse(): { host: boolean; rig: boolean } {
  return { ...running };
}

let defaultEntry: RoutingWorkerOptions["entry"] | undefined;

/** The installed (compiled) worker, or in a source tree the TypeScript one through the tsx loader, as #5078 resolves it. */
function workerEntry(): NonNullable<RoutingWorkerOptions["entry"]> {
  if (defaultEntry) return defaultEntry;
  const compiled = fileURLToPath(new URL("./routing-dependencies-worker.js", import.meta.url));
  if (existsSync(compiled)) return (defaultEntry = { script: compiled, args: [], execArgv: [] });
  const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
  return (defaultEntry = { script: fileURLToPath(new URL("./routing-dependencies-worker.ts", import.meta.url)), args: [], execArgv: ["--import", tsx] });
}

/** Runs one report in a child. Never throws. A busy slot, an abort or a store without a file answers at once, with no
 *  child and no backlog. */
export function runRoutingWorker(filename: string, request: { rigId?: string; delete?: boolean }, signal: AbortSignal,
  options: RoutingWorkerOptions = {}): Promise<RoutingWorkerOutcome> {
  if (!filename || filename === ":memory:") return Promise.resolve(unavailable("no-file"));
  if (signal.aborted) return Promise.resolve(unavailable("aborted"));
  const slot = request.rigId === undefined ? "host" : "rig";
  if (running[slot]) return Promise.resolve(unavailable("busy"));
  let child: ChildProcess;
  try {
    const entry = options.entry ?? workerEntry();
    // No child output reaches the daemon's terminal or logs: stdout and stderr are discarded (#5078 inherited stderr).
    child = spawn(process.execPath, [...entry.execArgv, entry.script, ...entry.args],
      { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true, serialization: "json" });
  } catch {
    return Promise.resolve(unavailable("spawn-failed"));
  }
  running[slot] = true;
  let released = false;
  const release = () => { if (!released) { released = true; running[slot] = false; } };
  if (child.pid !== undefined) options.onSpawn?.(child.pid);
  const maxBytes = options.maxMessageBytes ?? ROUTING_REPORT_MAX_BYTES;
  const settle = new WorkerSettlement(request, maxBytes);

  return new Promise((resolve) => {
    let resolved = false;
    const finish = () => {
      if (!resolved && settle.outcome) { resolved = true; resolve(settle.outcome); }
    };
    const kill = () => { try { child.kill("SIGKILL"); } catch { /* already gone */ } };
    const timer = setTimeout(() => { settle.deadline("timeout"); kill(); finish(); }, options.deadlineMs ?? ROUTING_WORKER_DEADLINE_MS);
    const onAbort = () => { settle.deadline("aborted"); kill(); finish(); };
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("message", (message) => { settle.message(message); options.onMessage?.(); });
    child.once("error", () => {
      // A spawn that failed outright never closes: release here. Otherwise the close below releases the slot.
      settle.close(null);
      kill();
      if (child.pid === undefined) { clearTimeout(timer); signal.removeEventListener("abort", onAbort); release(); }
      finish();
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      release();
      settle.close(code);
      finish();
    });
    child.send({ filename, ...request, selfHostId: getSelfHostId(), networkLocations: getNetworkLocations(), maxBytes } satisfies RoutingWorkerRequest, (error) => {
      if (error) kill();
    });
  });
}
