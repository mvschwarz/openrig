// S10 (OPR.0.5.5.10) — the gateway as an IN-DAEMON SUBSYSTEM. M1 §3 as amended 2026-08-26
// (desk head-amendment under founder R2): the gateway runs in-process at daemon boot — the
// shipped components (GatewayDispatcher + DispatchBuffer) reused verbatim, NO child process,
// NO gateway↔connector socket wire. spawn-gateway.ts / gateway-process*.ts / transport.ts are
// the retired process-split shape and must not gain callers (second-deployable ABSENCE is a
// proof-contract red).
//
// Durability is the shipped contract, unchanged by the re-homing: a decision is persisted to
// the durable buffer BEFORE delivery is attempted (dispatcher enqueues first), drained ONLY
// after the delivery layer reports success (the in-process ack), and un-Acked decisions replay
// on every subsystem (re)start — a delivery failure is retained, never dropped.
//
// Failure honesty (mini-req 1): a wiring failure at start() surfaces as state=failed with the
// cause named, visible on the health surface — it never throws into daemon boot (a broken
// gateway must not take the daemon down) and never reads as silently active.

import { DispatchBuffer } from "./dispatch-buffer.js";
import { GatewayDispatcher, type DispatchResult } from "./dispatcher.js";
import type { OutboundDecision } from "./protocol.js";
import type { GatewaySeatRenameMove } from "../seat-rename-config.js";

/** The in-process delivery outcome (mirrors the retired connector's DeliveryOutcome shape so
 *  the slice-11 delivery semantics carry over verbatim at cutover). */
export type SubsystemDeliveryOutcome = { ok: true } | { ok: false; class: string; detail?: string };
export type SubsystemDeliverFn = (decision: OutboundDecision) => Promise<SubsystemDeliveryOutcome>;

/** What a wiring step yields: the live dispatcher, its teardown, and (optionally) the
 *  NETWORK-TOUCHING services (replay, outbound poll, socket inbound). Services start only via
 *  startServices() — invoked POST-BIND from index.ts (the contextMonitor pattern), so a
 *  test-built daemon (createDaemon without serve) composes the wire but never dials out. */
export interface GatewayWire {
  dispatcher: GatewayDispatcher;
  stop(): void;
  startServices?(): void;
  status?(): Record<string, unknown>;
  /** A shared Slack app's hub relayed this envelope here (slack/forwarding.ts). Absent: inbound isn't wired. */
  acceptForwarded?(env: never): Promise<{ status: string; reason?: string }>;
  /** Release the outbound driver's in-memory poll guard when a pull-outbox delivery is acknowledged. */
  releaseOutboundKey?(key: string): void;
  seatRenameMoves?(from: string, to: string): GatewaySeatRenameMove[];
  applySeatRenameMove?(move: GatewaySeatRenameMove): void;
}

export interface InProcessWireOpts {
  home: string;
  /** The platform delivery seam. Until the relay cutover wires Slack, startup passes an
   *  honest unwired refusal — dispatches are retained durably, never silently dropped. */
  deliver: SubsystemDeliverFn;
  /** Optional synchronous preparation seam run BEFORE durable enqueue so relay envelopes/refs are frozen once. */
  prepare?: (decision: OutboundDecision) => OutboundDecision | void;
  /** Ops the delivery layer advertises. The shipped proof-9 rail holds in-process: an
   *  unadvertised op is refused, never attempted. Empty = nothing dispatchable yet. */
  ops?: string[];
  connectorId?: string;
  platform?: string;
  log?: (msg: string) => void;
}

/** Compose the SHIPPED dispatcher + durable buffer in-process. The capability handshake
 *  becomes a local declaration by the delivery layer (same closed contract, no socket);
 *  ack-after-delivery becomes deliver() resolving ok. replayPending() at build time is the
 *  restart no-loss leg: un-Acked decisions from a prior run re-enter delivery. */
export function buildInProcessWire(opts: InProcessWireOpts): GatewayWire {
  const log = opts.log ?? (() => {});
  const buffer = new DispatchBuffer(opts.home);
  const deliverAndAck = async (decision: OutboundDecision): Promise<void> => {
    let outcome: SubsystemDeliveryOutcome;
    try {
      outcome = await opts.deliver(decision);
    } catch (e) {
      outcome = { ok: false, class: "delivery-threw", detail: (e as Error).message };
    }
    if (outcome.ok) {
      dispatcher.onAck(decision.decisionId); // drain only after delivered
    } else if (outcome.class === "relay-pull-awaiting-ack") {
      if (outcome.detail) log(`delivery staged ${decision.decisionId} (${outcome.detail})`);
    } else {
      log(`delivery failed ${decision.decisionId} (${outcome.class}${outcome.detail ? ": " + outcome.detail : ""}) — retained for replay`);
    }
  };
  const dispatcher: GatewayDispatcher = new GatewayDispatcher({
    buffer,
    send: (decision) => { void deliverAndAck(decision); },
    ...(opts.prepare ? { prepare: opts.prepare } : {}),
  });
  dispatcher.onCapability({
    kind: "capability",
    connectorId: opts.connectorId ?? "slack-subsystem",
    platform: opts.platform ?? "slack",
    protocolVersion: 1,
    ops: opts.ops ?? [],
  });
  return {
    dispatcher,
    stop: () => { /* no socket, no timer — nothing to tear down yet */ },
    // Restart no-loss: un-Acked decisions re-enter delivery — a NETWORK action, so it rides
    // startServices() (post-bind), never wire composition.
    startServices: () => dispatcher.replayPending(),
  };
}

export type GatewaySubsystemState = "inactive" | "active" | "failed" | "stopped";

export interface GatewaySubsystemStatus {
  state: GatewaySubsystemState;
  /** Present iff state=failed: the named cause (honest failure, never a silent dead gateway). */
  reason?: string;
  activatedAt?: string;
  /** Durable un-delivered decisions awaiting delivery/replay (undefined until first start). */
  pendingDispatches?: number;
  /** Connector-owned live observations; never inferred when the wire has none. */
  connector?: Record<string, unknown>;
}

export interface GatewaySubsystemDeps {
  home: string;
  /** The wiring step. Production: () => buildInProcessWire({...}). Injectable so tests can
   *  induce a wiring failure and pin the honest-failure contract. */
  wire: () => GatewayWire;
  log?: (msg: string) => void;
  now?: () => Date;
}

export class GatewaySubsystem {
  private state: GatewaySubsystemState = "inactive";
  private reason: string | undefined;
  private activatedAt: string | undefined;
  private wireHandle: GatewayWire | undefined;
  private servicesStarted = false;

  constructor(private readonly deps: GatewaySubsystemDeps) {}

  /** Activate in-process. NEVER throws: a wiring failure records state=failed with the cause
   *  and returns — daemon boot proceeds and the health surface tells the truth. */
  start(): void {
    if (this.state === "active") return;
    try {
      this.wireHandle = this.deps.wire();
      this.state = "active";
      this.reason = undefined;
      this.activatedAt = (this.deps.now?.() ?? new Date()).toISOString();
      this.deps.log?.("gateway subsystem active (in-process)");
    } catch (e) {
      this.state = "failed";
      this.reason = (e as Error).message;
      this.wireHandle = undefined;
      this.deps.log?.(`gateway subsystem FAILED to activate: ${this.reason}`);
    }
  }

  /** Start the wire's network services (replay, pollers, sockets). Post-bind only — the
   *  index.ts supervision tree calls this beside contextMonitor.start(); test-built daemons
   *  never do, so composing a daemon never dials out. Idempotence is the wire's concern. */
  startServices(): void {
    if (this.state !== "active") return;
    try {
      this.wireHandle?.startServices?.();
      this.servicesStarted = true;
    } catch (e) {
      // Service startup failure is honest but NOT fatal to the composed wire: dispatches
      // still persist durably; the health surface names the degradation.
      this.reason = `services failed to start: ${(e as Error).message}`;
      this.deps.log?.(`gateway subsystem services FAILED to start: ${(e as Error).message}`);
    }
  }

  /** Dispatch through the live wire (refused honestly when not active).
   *  opts.decisionId: a caller-supplied durable episode-stable identity
   *  (OPR.0.5.6.1 — redrive idempotence for deferral fires and digest posts). */
  dispatch(op: string, entityBindingRef: string, payload: unknown, opts?: { decisionId?: string }): DispatchResult {
    if (this.state !== "active" || !this.wireHandle) {
      return { ok: false, error: `dispatch refused: gateway subsystem is ${this.state}${this.reason ? ` (${this.reason})` : ""}` };
    }
    return this.wireHandle.dispatcher.dispatch(op, entityBindingRef, payload, opts);
  }

  /** An envelope the shared app's hub relayed to this machine. Null when nothing here can take it
   *  (the subsystem isn't active or its connector has no inbound), so the hub keeps it for retry. */
  async acceptForwarded(env: unknown): Promise<{ status: string; reason?: string } | null> {
    if (this.state !== "active" || !this.wireHandle?.acceptForwarded) return null;
    return this.wireHandle.acceptForwarded(env as never);
  }

  releaseOutboundKey(key: string): void {
    if (this.state !== "active") return;
    this.wireHandle?.releaseOutboundKey?.(key);
  }

  seatRenameMoves(from: string, to: string): GatewaySeatRenameMove[] {
    return this.wireHandle?.seatRenameMoves?.(from, to) ?? [];
  }
  applySeatRenameMove(move: GatewaySeatRenameMove): void {
    this.wireHandle?.applySeatRenameMove?.(move);
  }

  /** Snapshot only: no dispatch-buffer scan, network or recovery work. The connector's
   *  status reads the inbound dead-letter files for the backlog count — a bounded,
   *  non-destructive read, no retry or recovery pass. */
  connectorStatus(): Record<string, unknown> {
    return { state: this.state, connector: this.wireHandle?.status?.() ?? null };
  }

  status(): GatewaySubsystemStatus {
    const s: GatewaySubsystemStatus = { state: this.state };
    if (this.reason !== undefined) s.reason = this.reason;
    if (this.activatedAt !== undefined) s.activatedAt = this.activatedAt;
    if (this.state === "active" || this.state === "failed") {
      try {
        s.pendingDispatches = new DispatchBuffer(this.deps.home).pending().length;
      } catch { /* buffer unreadable — omit rather than lie */ }
      const connector = this.wireHandle?.status?.();
      if (connector) s.connector = connector;
    }
    return s;
  }

  /** Recovery half of recovers-or-reports: tear down and re-run the wiring. If services were
   *  live (post-bind), the rebuilt wire's services start too — a config flip (enable/disable)
   *  lands without a daemon restart. */
  restart(): void {
    const resumeServices = this.servicesStarted;
    this.stop();
    this.state = "inactive";
    this.start();
    if (resumeServices) this.startServices();
  }

  stop(): void {
    try { this.wireHandle?.stop(); } catch { /* best-effort */ }
    this.wireHandle = undefined;
    this.servicesStarted = false;
    if (this.state !== "failed") this.state = "stopped";
    this.deps.log?.("gateway subsystem stopped");
  }
}
