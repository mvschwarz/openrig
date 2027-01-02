// #3269 — `rig queue pull`, the receiving side's loop (src/queue-pull.ts). runQueuePull takes its edges as deps, so these
// cases run with no daemon and no ssh: a fake sender answers the two remote commands the pull runs over an entry's SSH
// access (`rig queue staged --for <name> --json` and `rig queue staged-ack --for <name> --json` with the acks on stdin),
// and a fake local accept keeps receipts keyed by (sender host id, remote id) the way the daemon's /api/queue/pull/accept does.
//
// What each case pins: which items are accepted here, which are acknowledged to which sender (an item is acknowledged
// only after it is accepted, and only to the sender it came from), and how an entry that can't be pulled is reported
// without stopping the others.

import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { runCrossHostCommand, shellQuote, type CrossHostResult, type RunCrossHostCommandOpts, type SpawnFn } from "../src/cross-host-executor.js";
import type { HostEntry, HostRegistryLoadResult, HttpHostEntry, SshHostEntry } from "../src/host-registry.js";
import {
  filePullCursorStore,
  formatQueuePullReport,
  PULL_MAX_PAGES,
  PULL_PAGE_LIMIT,
  QUEUE_PULL_PROTOCOL,
  runQueuePull,
  type PullCursor,
  type PullCursorStore,
  type PullEntryReport,
  type QueuePullDeps,
  type QueuePullReport,
} from "../src/queue-pull.js";

// ---------------------------------------------------------------------------------------------------------------------
// Fixtures

interface StagedRow { digest: string; payload: unknown; receiver: string; acceptedLocalQitemId: string | null }

/** One sender host, as `rig` on it answers over SSH. */
class FakeSender {
  readonly staged = new Map<string, StagedRow>();
  readonly listedFor: string[] = [];
  readonly listCalls: Array<{ for: string; limit?: string; after?: string }> = [];
  readonly ackCalls: Array<{ for: string; acks: Array<{ qitemId: string; digest: string; localQitemId: string }> }> = [];
  /** When set, the listing returns this instead of answering. */
  listFailure: CrossHostResult | null = null;
  /** Failures for the next staged-ack calls, in order; an empty queue answers normally. */
  readonly ackFailures: CrossHostResult[] = [];
  /** Runs before the listing answers (a slow link). */
  beforeList: (() => Promise<void>) | null = null;
  /** Runs when a staged-ack arrives. */
  onAck: (() => void) | null = null;
  /** Its staged-ack predates the sender check, so it refuses --sender (as the published v1 CLI does). */
  ackPredatesSenderCheck = false;

  constructor(public selfId: string | null) {}

  stage(qitemId: string, receiver: string, digest = `sha256:${qitemId}`, payload: unknown = { create: { body: qitemId } }): void {
    this.staged.set(qitemId, { digest, payload, receiver, acceptedLocalQitemId: null });
  }

  /** Remote ids still awaiting pull. */
  awaiting(): string[] {
    return [...this.staged.entries()].filter(([, r]) => r.acceptedLocalQitemId === null).map(([id]) => id);
  }

  ackedIds(): string[] {
    return this.ackCalls.flatMap((c) => c.acks.map((a) => a.qitemId));
  }

  async run(argv: readonly string[], opts?: RunCrossHostCommandOpts): Promise<CrossHostResult> {
    const [rig, queue, verb, ...rest] = argv;
    const flags = new Map<string, string>();
    for (let i = 0; i < rest.length - 1; i += 2) flags.set(rest[i], rest[i + 1]);
    const allowed = verb === "staged" ? ["--for", "--limit", "--after"] : ["--for", "--sender"];
    if (rig !== "rig" || queue !== "queue" || rest[rest.length - 1] !== "--json" || rest.length % 2 !== 1
      || !flags.has("--for") || [...flags.keys()].some((f) => !allowed.includes(f))) {
      throw new Error(`fake sender: unexpected argv ${JSON.stringify(argv)}`);
    }
    const receiver = flags.get("--for")!;
    if (verb === "staged") {
      this.listedFor.push(receiver);
      this.listCalls.push({ for: receiver, limit: flags.get("--limit"), after: flags.get("--after") });
      if (this.beforeList) await this.beforeList();
      if (this.listFailure) return this.listFailure;
      // As listStagedPulls: staging order, strictly after the cursor row (whatever its state), up to the limit.
      const ids = [...this.staged.keys()];
      const after = flags.get("--after");
      if (after !== undefined && !ids.includes(after)) return remoteFailed("", `${JSON.stringify({ error: "pull_cursor_unknown" })}\n`);
      const limit = Number(flags.get("--limit") ?? 200);
      const page = ids.slice(after === undefined ? 0 : ids.indexOf(after) + 1)
        .filter((id) => this.staged.get(id)!.receiver === receiver && this.staged.get(id)!.acceptedLocalQitemId === null)
        .slice(0, limit);
      const items = page.map((qitemId) => {
        const r = this.staged.get(qitemId)!;
        return { qitemId, receiver, digest: r.digest, state: "awaiting-pull", staged: true, delivery: "pull", payload: r.payload };
      });
      return ok({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: this.selfId, receiver, items, nextAfter: page.length === limit ? page[page.length - 1] : null });
    }
    if (verb === "staged-ack") {
      const parsed = JSON.parse(opts?.stdin ?? "") as { acks: Array<{ qitemId: string; digest: string; localQitemId: string }> };
      this.ackCalls.push({ for: receiver, acks: parsed.acks });
      this.onAck?.();
      if (this.ackPredatesSenderCheck) return remoteFailed("error: unknown option '--sender'");
      const failure = this.ackFailures.shift();
      if (failure) return failure;
      // As the sender's /pull/v2/ack: nothing is cleared unless this daemon still reports the id the listing did.
      if (flags.get("--sender") !== this.selfId) return remoteFailed("", `${JSON.stringify({ error: "pull_sender_changed" })}\n`);
      // As ackStagedPulls on the sender's daemon: only rows staged for this receiver with the listed digest.
      const results = parsed.acks.map((a) => {
        const row = this.staged.get(a.qitemId);
        if (!row || row.receiver !== receiver) return { qitemId: a.qitemId, outcome: "not-staged-for-receiver" };
        if (row.digest !== a.digest) return { qitemId: a.qitemId, outcome: "digest-mismatch" };
        if (row.acceptedLocalQitemId) return { qitemId: a.qitemId, outcome: "already-accepted" };
        row.acceptedLocalQitemId = a.localQitemId;
        return { qitemId: a.qitemId, outcome: "accepted" };
      });
      return ok({ protocol: QUEUE_PULL_PROTOCOL, senderHostId: this.selfId, receiver, results });
    }
    throw new Error(`fake sender: unexpected verb ${verb}`);
  }
}

function ok(body: unknown): CrossHostResult {
  return { ok: true, failedStep: "none", stdout: `${JSON.stringify(body)}\n`, stderr: "", remoteExitCode: 0 };
}

/** This home's host id, as the start check finds it. */
const HOME = "laptop-home";

/** This host's daemon: one receipt per (sender's reported id, remote id), as acceptPulledItem keeps them. */
class FakeLocal {
  /** false: an older daemon, which reads no checked host id and so confirms none. */
  confirmsHome = true;
  readonly receipts = new Map<string, { digest: string; localQitemId: string }>();
  readonly rows: Array<{ localQitemId: string; entry: string; remoteQitemId: string; senderHostId: unknown }> = [];
  readonly bodies: Array<Record<string, unknown>> = [];
  /** Answers instead of the receipt logic for a remote id. */
  readonly overrides = new Map<string, () => Promise<{ status: number; data: unknown }>>();

  async accept(body: Record<string, unknown>): Promise<{ status: number; data: unknown }> {
    const res = await this.answer(body);
    // As the daemon does: an accept it takes names the home the pull checked, and a daemon that reads that says so.
    return res.status < 300 && this.confirmsHome && body.checkedHostId === HOME ? { ...res, data: { ...res.data as object, checkedHostMatched: true } } : res;
  }

  private async answer(body: Record<string, unknown>): Promise<{ status: number; data: unknown }> {
    this.bodies.push(body);
    const entry = body.entry as string;
    const item = body.item as { qitemId: string; digest: string };
    const override = this.overrides.get(item.qitemId);
    if (override) return override();
    const key = `${String(body.senderHostId)}\u0000${item.qitemId}`;
    // As the daemon does: a sender that reported no id has no receipt identity, so its item is always its own row, beside
    // any earlier row with that remote id (a possible duplicate).
    if (body.senderHostId === null) {
      const earlier = this.rows.filter((r) => r.remoteQitemId === item.qitemId).map((r) => r.localQitemId);
      const localQitemId = `qitem-local-${this.rows.length + 1}`;
      this.rows.push({ localQitemId, entry, remoteQitemId: item.qitemId, senderHostId: null });
      return { status: 200, data: { outcome: "accepted", localQitemId, ...(earlier.length > 0 ? { possibleDuplicateOf: earlier } : {}) } };
    }
    const receipt = this.receipts.get(key);
    if (receipt) {
      return receipt.digest === item.digest
        ? { status: 200, data: { outcome: "already-accepted", localQitemId: receipt.localQitemId } }
        : { status: 409, data: { outcome: "conflict", localQitemId: receipt.localQitemId, message: `item ${item.qitemId} was accepted before with different content` } };
    }
    const localQitemId = `qitem-local-${this.rows.length + 1}`;
    this.receipts.set(key, { digest: item.digest, localQitemId });
    this.rows.push({ localQitemId, entry, remoteQitemId: item.qitemId, senderHostId: body.senderHostId });
    return { status: 200, data: { outcome: "accepted", localQitemId } };
  }
}

/** Where each entry's last pull stopped, in memory. */
class MemoryCursorStore implements PullCursorStore {
  readonly saved = new Map<string, { receiver: string; cursor: PullCursor }>();

  get(entry: string, receiver: string): PullCursor | undefined {
    const s = this.saved.get(entry);
    return s && s.receiver === receiver ? s.cursor : undefined;
  }

  set(entry: string, receiver: string, cursor: PullCursor | undefined): void {
    if (cursor === undefined) this.saved.delete(entry);
    else this.saved.set(entry, { receiver, cursor });
  }
}

function sshEntry(id: string, extra: Partial<SshHostEntry> = {}): SshHostEntry {
  return { id, transport: "ssh", target: `${id}.lan`, queue_pull: true, ...extra };
}

interface World {
  deps: QueuePullDeps;
  local: FakeLocal;
  senders: Record<string, FakeSender>;
  cursors: MemoryCursorStore;
  calls: Array<{ host: string; argv: readonly string[] }>;
  selfIdCalls: () => number;
}

function world(hosts: HostEntry[], senders: Record<string, FakeSender>, opts: { selfId?: string | undefined | (() => Promise<string | undefined>) } = {}): World {
  const local = new FakeLocal();
  const cursors = new MemoryCursorStore();
  const calls: World["calls"] = [];
  let selfIdCalls = 0;
  const selfOpt = "selfId" in opts ? opts.selfId : "laptop-host";
  const registry: HostRegistryLoadResult = { ok: true, registry: { hosts, pullReceivers: [] } };
  return {
    local,
    senders,
    cursors,
    calls,
    selfIdCalls: () => selfIdCalls,
    deps: {
      loadRegistry: () => registry,
      crossHostRun: async (host, argv, runOpts) => {
        calls.push({ host: host.id, argv });
        const sender = senders[host.id];
        if (!sender) throw new Error(`no fake sender for ${host.id}`);
        return sender.run(argv, runOpts);
      },
      selfHostId: async () => {
        selfIdCalls += 1;
        return typeof selfOpt === "function" ? selfOpt() : selfOpt;
      },
      accept: (body) => local.accept(body),
      localDaemonHostId: async () => HOME,
      cursorStore: cursors,
    },
  };
}

function asReport(r: Awaited<ReturnType<typeof runQueuePull>>): QueuePullReport {
  if (!("entries" in r)) throw new Error(`expected a report, got error: ${r.error}`);
  return r;
}

function entryOf(report: QueuePullReport, id: string): PullEntryReport {
  const e = report.entries.find((x) => x.entry === id);
  if (!e) throw new Error(`no entry ${id} in report`);
  return e;
}

const sshDown: CrossHostResult = { ok: false, failedStep: "ssh-unreachable", sshStderr: "ssh: connect to host vm-a.lan port 22: Connection timed out" };
const remoteFailed = (stderr: string, stdout = ""): CrossHostResult => ({ ok: false, failedStep: "remote-command-failed", stdout, stderr, remoteExitCode: 1 });

// ---------------------------------------------------------------------------------------------------------------------

describe("rig queue pull: two senders that both deliver to this host", () => {
  it("accepts every item, and acknowledges each sender only for its own items (ziadeh's case)", async () => {
    const vmA = new FakeSender("host-a");
    const vmB = new FakeSender("host-b");
    vmA.stage("qitem-a1", "laptop-host");
    vmB.stage("qitem-b1", "laptop-host");
    vmB.stage("qitem-b2", "laptop-host");
    vmB.stage("qitem-b-other", "phone"); // staged for another receiver: not listed for this one
    const w = world([sshEntry("vm-a", { hostId: "host-a" }), sshEntry("vm-b", { hostId: "host-b" })], { "vm-a": vmA, "vm-b": vmB });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(true);
    expect(entryOf(report, "vm-a")).toMatchObject({ outcome: "pulled", receiver: "laptop-host", senderHostId: "host-a", listed: 1, accepted: 1, acked: 1 });
    expect(entryOf(report, "vm-b")).toMatchObject({ outcome: "pulled", receiver: "laptop-host", senderHostId: "host-b", listed: 2, accepted: 2, acked: 2 });
    expect(entryOf(report, "vm-a").error).toBeUndefined();
    expect(entryOf(report, "vm-a").configFinding).toBeUndefined();
    expect(vmA.listedFor).toEqual(["laptop-host"]);
    expect(vmB.listedFor).toEqual(["laptop-host"]);
    // Each sender hears about its own items, and only those.
    expect(vmA.ackCalls).toEqual([{ for: "laptop-host", acks: [{ qitemId: "qitem-a1", digest: "sha256:qitem-a1", localQitemId: expect.any(String) }] }]);
    expect(vmB.ackedIds().sort()).toEqual(["qitem-b1", "qitem-b2"]);
    expect(vmA.awaiting()).toEqual([]);
    expect(vmB.awaiting()).toEqual(["qitem-b-other"]);
    // Three local rows, each attributed to the entry it was pulled from, with the sender's reported id as provenance.
    expect(w.local.rows.map((r) => [r.entry, r.remoteQitemId, r.senderHostId]).sort()).toEqual([
      ["vm-a", "qitem-a1", "host-a"], ["vm-b", "qitem-b1", "host-b"], ["vm-b", "qitem-b2", "host-b"],
    ]);
    // The ack names the local row the accept made.
    const a1Local = w.local.rows.find((r) => r.remoteQitemId === "qitem-a1")!.localQitemId;
    expect(vmA.ackCalls[0].acks[0].localQitemId).toBe(a1Local);
    expect(entryOf(report, "vm-a").items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "accepted", localQitemId: a1Local, acked: true }]);
  });

  it("accepts the same remote id from two senders as two local rows, each acknowledged to its own sender", async () => {
    const vmA = new FakeSender("host-a");
    const vmB = new FakeSender("host-b");
    vmA.stage("qitem-same", "laptop-host", "sha256:from-a", { create: { body: "from a" } });
    vmB.stage("qitem-same", "laptop-host", "sha256:from-b", { create: { body: "from b" } });
    const w = world([sshEntry("vm-a"), sshEntry("vm-b")], { "vm-a": vmA, "vm-b": vmB });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(true);
    expect(w.local.rows).toHaveLength(2);
    const localA = w.local.rows.find((r) => r.entry === "vm-a")!.localQitemId;
    const localB = w.local.rows.find((r) => r.entry === "vm-b")!.localQitemId;
    expect(localA).not.toBe(localB);
    expect(vmA.ackCalls).toEqual([{ for: "laptop-host", acks: [{ qitemId: "qitem-same", digest: "sha256:from-a", localQitemId: localA }] }]);
    expect(vmB.ackCalls).toEqual([{ for: "laptop-host", acks: [{ qitemId: "qitem-same", digest: "sha256:from-b", localQitemId: localB }] }]);
    expect(entryOf(report, "vm-a").items[0]).toMatchObject({ outcome: "accepted", localQitemId: localA, acked: true });
    expect(entryOf(report, "vm-b").items[0]).toMatchObject({ outcome: "accepted", localQitemId: localB, acked: true });
  });
});

describe("rig queue pull: a lost acknowledgement", () => {
  it("an acknowledgement that times out is reported with an unknown outcome; the next pull acknowledges again", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    vmA.ackFailures.push({ ok: false, failedStep: "ssh-unreachable", sshStderr: "timed out after 60000 ms; the remote command may still have run" });
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const e1 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e1.outcome).toBe("failed");
    expect(e1.error).toMatch(/^accepted here, but the acknowledgement outcome is unknown \(ssh-unreachable: timed out after 60000 ms/);
    expect(e1).toMatchObject({ accepted: 1, acked: 0 });

    const e2 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e2).toMatchObject({ outcome: "pulled", accepted: 0, alreadyAccepted: 1, acked: 1 });
    expect(w.local.rows).toHaveLength(1);
  });

  it("the entry reaches another sender between the listing and the acknowledgement: nothing is cleared there, reported as failed", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    // The listing came from host-a; the acknowledgement reaches a daemon that reports host-b (an equal item there).
    vmA.onAck = () => { vmA.selfId = "host-b"; };

    const e1 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
    expect(e1.error).toMatch(/^accepted here, but the acknowledgement failed \(the sender now reports another host id than the listing did/);
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);
  });

  it("the entry reaches a sender whose acknowledgement predates the sender check (after a valid listing): it refuses, nothing is cleared", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    vmA.onAck = () => { vmA.ackPredatesSenderCheck = true; };

    const e1 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
    expect(e1.error).toMatch(/^accepted here, but the acknowledgement failed \(the sender's OpenRig has no sender-checked acknowledgement \(openrig\.queue-pull\/v2\); nothing there was cleared\)/);
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);
  });

  it("the entry reaches a sender whose CLI checks the sender but whose daemon has no v2 acknowledgement route: refused, nothing is cleared", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    // As the sender's staged-ack answers a 404 from its daemon's POST /api/queue/pull/v2/ack.
    vmA.ackFailures.push(remoteFailed("", `${JSON.stringify({ error: "pull_staging_unsupported",
      message: "This host's daemon has no sender-checked acknowledgement (openrig.queue-pull/v2); nothing was cleared." })}\n`));

    const e1 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
    expect(e1.error).toMatch(/^accepted here, but the acknowledgement failed \(the sender's OpenRig has no sender-checked acknowledgement \(openrig\.queue-pull\/v2\); nothing there was cleared\)/);
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);
  });

  it("an acknowledgement answered in another protocol: its outcome is unknown, nothing is marked acknowledged", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    vmA.ackFailures.push(ok({ protocol: "openrig.queue-pull/v1", results: [{ qitemId: "qitem-a1", outcome: "accepted" }] }));

    const e1 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
    expect(e1.error).toMatch(/^accepted here, but the acknowledgement outcome is unknown \(its answer isn't openrig\.queue-pull\/v2\)/);
  });

  it("the sender commits the acknowledgement and the reply is lost: reported as unknown; the next pull lists nothing and makes no row", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const real = vmA.run.bind(vmA);
    // The sender's daemon commits, then the connection drops before its answer reaches this host.
    vmA.run = async (argv, opts) => {
      const result = await real(argv, opts);
      return argv[2] === "staged-ack" ? sshDown : result;
    };

    const e1 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
    expect(e1.error).toMatch(/^accepted here, but the acknowledgement outcome is unknown \(ssh-unreachable: /);
    expect(vmA.awaiting()).toEqual([]);

    vmA.run = real;
    const e2 = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e2).toMatchObject({ outcome: "pulled", listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0 });
    expect(w.local.rows).toHaveLength(1);
  });

  it.each([
    ["the connection lost with no answer (the sender may have committed)", sshDown, "outcome is unknown"],
    ["the remote staged-ack command failed", remoteFailed("error: daemon request failed"), "failed"],
  ])("%s: the first pull reports it unacknowledged; the next pull acknowledges it with no second row", async (_label, failure, said) => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    vmA.ackFailures.push(failure);
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const first = asReport(await runQueuePull(w.deps));
    expect(first.ok).toBe(false);
    const e1 = entryOf(first, "vm-a");
    expect(e1.outcome).toBe("failed");
    expect(e1.error).toMatch(new RegExp(`^accepted here, but the acknowledgement ${said} \\(`));
    expect(e1.error).toContain("the next pull acknowledges again what the sender still lists, without a second row");
    expect(e1).toMatchObject({ accepted: 1, acked: 0 });
    expect(e1.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "accepted", localQitemId: "qitem-local-1", acked: false }]);
    expect(formatQueuePullReport(first)).toContain("  qitem-a1 -> qitem-local-1, not acknowledged yet");
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);

    const second = asReport(await runQueuePull(w.deps));
    expect(second.ok).toBe(true);
    const e2 = entryOf(second, "vm-a");
    expect(e2).toMatchObject({ outcome: "pulled", listed: 1, accepted: 0, alreadyAccepted: 1, acked: 1 });
    expect(e2.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "already-accepted", localQitemId: "qitem-local-1", acked: true }]);
    expect(w.local.rows).toHaveLength(1);
    expect(vmA.ackCalls.map((c) => c.acks)).toEqual([
      [{ qitemId: "qitem-a1", digest: "sha256:qitem-a1", localQitemId: "qitem-local-1" }],
      [{ qitemId: "qitem-a1", digest: "sha256:qitem-a1", localQitemId: "qitem-local-1" }],
    ]);
    expect(vmA.awaiting()).toEqual([]);
  });

  it("an item the sender refuses to clear stays unacknowledged and the entry needs attention", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    vmA.stage("qitem-a2", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    // The sender's row changed between listing and ack: its ack check refuses that one by digest.
    const original = vmA.run.bind(vmA);
    vmA.run = async (argv, opts) => {
      if (argv[2] === "staged-ack") vmA.staged.get("qitem-a2")!.digest = "sha256:changed";
      return original(argv, opts);
    };

    const report = asReport(await runQueuePull(w.deps));

    const e = entryOf(report, "vm-a");
    expect(report.ok).toBe(false);
    expect(e).toMatchObject({ outcome: "pulled", accepted: 2, acked: 1 });
    expect(e.items.map((i) => [i.remoteQitemId, i.acked])).toEqual([["qitem-a1", true], ["qitem-a2", false]]);
    expect(e.error).toBe("some items were not accepted or not acknowledged; they stay staged on the sender");
  });
});

describe("rig queue pull: an entry that can't be pulled is reported and the others go on", () => {
  it.each([
    ["ssh unreachable", sshDown, /^ssh-unreachable: ssh: connect to host/],
    ["permission gate", { ok: false, failedStep: "permission-gate", sshStderr: "Permission denied (publickey)." } as CrossHostResult, /^permission-gate: Permission denied/],
    ["the sender's daemon is down", { ok: false, failedStep: "remote-daemon-unreachable", stdout: "", stderr: "Daemon not running", remoteExitCode: 1 } as CrossHostResult, /^the sender's daemon is not running: Daemon not running/],
  ])("%s: reported unreachable; the other sender is still pulled and acknowledged", async (_label, failure, errorPattern) => {
    const vmA = new FakeSender("host-a");
    const vmB = new FakeSender("host-b");
    vmA.stage("qitem-a1", "laptop-host");
    vmB.stage("qitem-b1", "laptop-host");
    vmA.listFailure = failure;
    const w = world([sshEntry("vm-a"), sshEntry("vm-b")], { "vm-a": vmA, "vm-b": vmB });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    const a = entryOf(report, "vm-a");
    expect(a).toMatchObject({ outcome: "unreachable", listed: 0, accepted: 0, acked: 0, items: [] });
    expect(a.error).toMatch(errorPattern);
    expect(vmA.ackCalls).toEqual([]);
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);
    expect(entryOf(report, "vm-b")).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
    expect(vmB.ackedIds()).toEqual(["qitem-b1"]);
    expect(w.local.rows.map((r) => r.entry)).toEqual(["vm-b"]);
  });

  it.each([
    ["commander's unknown-command error", remoteFailed("error: unknown command 'staged'\n")],
    ["commander's unknown-option error for the page cursor", remoteFailed("error: unknown option '--after'\n")],
    ["a daemon without the staged route (pull_staging_unsupported on stdout)",
      remoteFailed("", `${JSON.stringify({ error: "pull_staging_unsupported", message: "This host's daemon does not support pull staging (it predates #3269)." })}\n`)],
    ["an answer that isn't a pull listing", ok({ items: [] })],
    ["a listing from another protocol version", ok({ protocol: "openrig.queue-pull/v3", senderHostId: "host-a", items: [] })],
  ])("an older sender (%s) is unsupported: nothing accepted or acknowledged there; the other sender goes on", async (_label, answer) => {
    const vmA = new FakeSender("host-a");
    const vmB = new FakeSender("host-b");
    vmA.stage("qitem-a1", "laptop-host");
    vmB.stage("qitem-b1", "laptop-host");
    vmA.listFailure = answer;
    const w = world([sshEntry("vm-a"), sshEntry("vm-b")], { "vm-a": vmA, "vm-b": vmB });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    const a = entryOf(report, "vm-a");
    expect(a.outcome).toBe("unsupported");
    expect(a.error).toMatch(/nothing there was (accepted or )?cleared/);
    expect(w.calls.filter((c) => c.host === "vm-a").map((c) => c.argv[2])).toEqual(["staged"]);
    expect(w.local.bodies.filter((b) => b.entry === "vm-a")).toEqual([]);
    expect(entryOf(report, "vm-b")).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
  });

  it("any other remote failure is reported as failed with the remote's last lines", async () => {
    const vmA = new FakeSender("host-a");
    vmA.listFailure = remoteFailed("line 1\nline 2\nline 3\nerror: pull_receiver_unknown\n");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(e.outcome).toBe("failed");
    expect(e.error).toBe("remote-command-failed: line 2 line 3 error: pull_receiver_unknown");
  });

  it("a first listing that throws fails only that entry, with nothing listed or accepted", async () => {
    const vmB = new FakeSender("host-b");
    vmB.stage("qitem-b1", "laptop-host");
    const w = world([sshEntry("vm-a"), sshEntry("vm-b")], { "vm-b": vmB });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    expect(entryOf(report, "vm-a")).toEqual({
      entry: "vm-a", target: "vm-a.lan", receiver: "laptop-host", outcome: "failed", senderHostId: null,
      listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [],
      error: "the listing failed (no fake sender for vm-a); nothing there was listed or cleared",
    });
    expect(w.local.bodies.map((b) => b.entry)).toEqual(["vm-b"]);
    expect(entryOf(report, "vm-b")).toMatchObject({ outcome: "pulled", acked: 1 });
  });
});

describe("rig queue pull: items this host does not accept are never acknowledged", () => {
  it("a refused item (4xx with an error) and a conflict stay staged; the accepted one is acknowledged", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-ok", "laptop-host");
    vmA.stage("qitem-refused", "laptop-host");
    vmA.stage("qitem-conflict", "laptop-host");
    vmA.stage("qitem-throws", "laptop-host");
    vmA.stage("qitem-bare-500", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-refused", async () => ({ status: 400, data: { error: "pull_digest_mismatch", message: "item qitem-refused does not match its digest; it was not accepted." } }));
    w.local.overrides.set("qitem-conflict", async () => ({ status: 409, data: { outcome: "conflict", localQitemId: "qitem-local-old", message: "accepted before with different content" } }));
    w.local.overrides.set("qitem-throws", async () => { throw new Error("connect ECONNREFUSED 127.0.0.1:7433"); });
    w.local.overrides.set("qitem-bare-500", async () => ({ status: 500, data: null }));

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    const e = entryOf(report, "vm-a");
    expect(e).toMatchObject({ outcome: "pulled", listed: 5, accepted: 1, acked: 1 });
    expect(e.error).toBe("some items were not accepted or not acknowledged; they stay staged on the sender");
    expect(e.items).toEqual([
      { remoteQitemId: "qitem-ok", outcome: "accepted", localQitemId: "qitem-local-1", acked: true },
      { remoteQitemId: "qitem-refused", outcome: "refused", reason: "pull_digest_mismatch: item qitem-refused does not match its digest; it was not accepted.", acked: false },
      { remoteQitemId: "qitem-conflict", outcome: "conflict", localQitemId: "qitem-local-old", reason: "accepted before with different content", acked: false },
      { remoteQitemId: "qitem-throws", outcome: "unknown", reason: "the local daemon gave no answer (connect ECONNREFUSED 127.0.0.1:7433), so the accept may have committed; not acknowledged, and the next pull settles it", acked: false },
      { remoteQitemId: "qitem-bare-500", outcome: "refused", reason: "HTTP 500", acked: false },
    ]);
    expect(vmA.ackedIds()).toEqual(["qitem-ok"]);
    expect(vmA.awaiting().sort()).toEqual(["qitem-bare-500", "qitem-conflict", "qitem-refused", "qitem-throws"]);
  });

  it("a local accept whose answer is lost is unknown, not refused; the next pull settles it under the same receipt", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-lost", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    // The first accept commits (the fake daemon writes its row and receipt), then its answer is lost.
    w.local.overrides.set("qitem-lost", async () => {
      w.local.overrides.delete("qitem-lost");
      await w.local.accept(w.local.bodies.pop()!);
      throw new Error("socket hang up");
    });

    const first = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(first.items).toEqual([{ remoteQitemId: "qitem-lost", outcome: "unknown",
      reason: "the local daemon gave no answer (socket hang up), so the accept may have committed; not acknowledged, and the next pull settles it", acked: false }]);
    expect(first.error).toBe("some items were not accepted or not acknowledged; they stay staged on the sender");
    expect(vmA.awaiting()).toEqual(["qitem-lost"]);

    const second = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(second.items).toEqual([{ remoteQitemId: "qitem-lost", outcome: "already-accepted", localQitemId: "qitem-local-1", acked: true }]);
    expect(vmA.ackedIds()).toEqual(["qitem-lost"]);
    expect(w.local.rows).toHaveLength(1);
    // Both attempts sent the same item (sender, remote id and digest), so the daemon's receipt matched it.
    const sent = w.local.bodies.filter((b) => (b.item as { qitemId: string }).qitemId === "qitem-lost");
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual(sent[0]);
  });

  it("a payload this host's daemon calls malformed (400 pull_payload_invalid) is refused with its message and stays staged", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-ok", "laptop-host");
    vmA.stage("qitem-bad", "laptop-host", "sha256:bad", { create: "not an object" });
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-bad", async () => ({ status: 400, data: { error: "pull_payload_invalid", message: "item qitem-bad: payload.create must be an object" } }));

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    expect(entryOf(report, "vm-a").items).toEqual([
      { remoteQitemId: "qitem-ok", outcome: "accepted", localQitemId: "qitem-local-1", acked: true },
      { remoteQitemId: "qitem-bad", outcome: "refused", reason: "pull_payload_invalid: item qitem-bad: payload.create must be an object", acked: false },
    ]);
    expect(vmA.ackedIds()).toEqual(["qitem-ok"]);
    expect(vmA.awaiting()).toEqual(["qitem-bad"]);
  });

  it("an accept answer without a local id is not acknowledged", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-a1", async () => ({ status: 200, data: { outcome: "accepted" } }));

    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(e.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "refused", reason: "HTTP 200", acked: false }]);
    expect(vmA.ackCalls).toEqual([]);
  });

  it("an item delivered beside a possible duplicate is acknowledged, named in the report, and the pull needs attention", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-a1", async () => ({ status: 200, data: { outcome: "accepted", localQitemId: "qitem-local-9", possibleDuplicateOf: ["qitem-a1"] } }));

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    const e = entryOf(report, "vm-a");
    expect(e.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "accepted", localQitemId: "qitem-local-9", possibleDuplicateOf: ["qitem-a1"], acked: true }]);
    expect(e.error).toBe("some items arrived as their own rows beside a possible duplicate; check them");
    expect(formatQueuePullReport(report)).toContain("    possible duplicate: qitem-a1 already here with the same remote id, from a sender that can't be told apart; check whether it is the same work");
    expect(vmA.awaiting()).toEqual([]);
  });

  // #4345: information only, so it changes neither the acknowledgement nor the pull's result.
  it("an item delivered beside a possible match is acknowledged and named in the report; the pull is still ok", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-a1", async () => ({ status: 200, data: { outcome: "accepted", localQitemId: "qitem-local-9", possibleMatchOf: ["qitem-a1"] } }));

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(true);
    const e = entryOf(report, "vm-a");
    expect(e.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "accepted", localQitemId: "qitem-local-9", possibleMatchOf: ["qitem-a1"], acked: true }]);
    expect(e.error).toBeUndefined();
    expect(formatQueuePullReport(report)).toContain("    possible match: qitem-a1 already here with the same remote id, from the host this entry declares; if the sender's host id changed it may be the same work (information only)");
    expect(vmA.awaiting()).toEqual([]);
  });

  it("when nothing is accepted, no staged-ack is sent at all", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-a1", async () => ({ status: 400, data: { error: "pull_entry_not_opted_in" } }));

    await runQueuePull(w.deps);

    expect(w.calls.map((c) => c.argv[2])).toEqual(["staged"]);
  });
});

describe("rig queue pull: the sender's reported id", () => {
  it("a sender that speaks the earlier protocol (it wouldn't check the acknowledgement's sender): unsupported, nothing taken or cleared", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const real = vmA.run.bind(vmA);
    vmA.run = async (argv, opts) => {
      const result = await real(argv, opts);
      return result.ok && argv[2] === "staged" ? { ...result, stdout: result.stdout.replace(QUEUE_PULL_PROTOCOL, "openrig.queue-pull/v1") } : result;
    };
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(e).toMatchObject({ outcome: "unsupported", accepted: 0, acked: 0 });
    expect(e.error).toMatch(/^the sender speaks openrig\.queue-pull\/v1, which doesn't bind an acknowledgement to its sender; nothing there was accepted or cleared/);
    expect(w.local.bodies).toEqual([]);
    expect(vmA.ackCalls).toEqual([]);
  });

  it("a sender that reports no id: each item arrives as its own row, nothing is acknowledged, and each later pull delivers it again", async () => {
    const vmA = new FakeSender(null);
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a", { hostId: "host-a" })], { "vm-a": vmA });

    const report = asReport(await runQueuePull(w.deps));
    const e = entryOf(report, "vm-a");
    expect(e).toMatchObject({ outcome: "pulled", senderHostId: null, listed: 1, accepted: 1, acked: 0 });
    expect(e.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "accepted", localQitemId: "qitem-local-1", acked: false }]);
    expect(e.error).toContain("the sender reports no host id, so its identity is unknown: each item listed was delivered here as its own row and not acknowledged");
    expect(w.local.bodies.map((b) => b.senderHostId)).toEqual([null]);
    expect(vmA.ackCalls).toEqual([]);
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);
    expect(report.ok).toBe(false);
    expect(formatQueuePullReport(report)).toContain("qitem-a1 -> qitem-local-1, not acknowledged (the sender's identity is unknown)");

    const again = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(again.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "accepted", localQitemId: "qitem-local-2", possibleDuplicateOf: ["qitem-local-1"], acked: false }]);
    expect(vmA.ackCalls).toEqual([]);
    expect(w.local.rows).toHaveLength(2);
  });

  it("a lost local accept from a sender that reports no id never promises the next pull settles it", async () => {
    const vmA = new FakeSender(null);
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.overrides.set("qitem-a1", async () => { throw new Error("socket hang up"); });
    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e.items).toEqual([{ remoteQitemId: "qitem-a1", outcome: "unknown", acked: false,
      reason: "the local daemon gave no answer (socket hang up), so the accept may have committed; not acknowledged, and a later pull can't tell it from that earlier delivery (the sender reports no host id), so it may arrive again" }]);
  });

  it("a sender that reports no id with nothing staged still says its identity is unknown", async () => {
    const w = world([sshEntry("vm-a")], { "vm-a": new FakeSender(null) });
    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(e).toMatchObject({ outcome: "pulled", listed: 0, acked: 0 });
    expect(e.error).toMatch(/^the sender reports no host id, so its identity is unknown/);
  });

  it.each([
    ["reports a different id", "host-x", "entry 'vm-a' declares hostId 'host-a', but the sender reported 'host-x'; this alone doesn't stop delivery, and items accepted here are attributed to 'vm-a'"],
  ])("a sender that %s is a configuration finding; its items are still accepted and acknowledged", async (_label, reported, finding) => {
    const vmA = new FakeSender(reported);
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a", { hostId: "host-a" })], { "vm-a": vmA });

    const report = asReport(await runQueuePull(w.deps));

    const e = entryOf(report, "vm-a");
    expect(e.configFinding).toBe(finding);
    expect(e.senderHostId).toBe(reported);
    expect(e).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
    expect(w.local.bodies[0]).toMatchObject({ entry: "vm-a", senderHostId: reported });
    expect(report.ok).toBe(true);
    expect(formatQueuePullReport(report).split("\n")[1]).toBe(`  configuration: ${finding}`);
  });

  it("an entry without a hostId makes no finding, whatever the sender reports", async () => {
    const vmA = new FakeSender("host-x");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(e.configFinding).toBeUndefined();
    expect(e.senderHostId).toBe("host-x");
  });
});

describe("rig queue pull: which entries, and which receiver name", () => {
  const hosts = (): HostEntry[] => [
    sshEntry("vm-a"),
    sshEntry("vm-b"),
    { id: "vm-plain", transport: "ssh", target: "plain.lan" },
    { id: "vps", transport: "http", url: "http://vps:7433" },
  ];

  it("--host pulls only the named entries", async () => {
    const w = world(hosts(), { "vm-a": new FakeSender("host-a"), "vm-b": new FakeSender("host-b") });

    const report = asReport(await runQueuePull(w.deps, { hosts: ["vm-b"] }));

    expect(report.entries.map((e) => e.entry)).toEqual(["vm-b"]);
    expect(w.calls.map((c) => c.host)).toEqual(["vm-b"]);
  });

  it("with no --host, pulls every ssh entry with queue_pull: true and nothing else", async () => {
    const w = world(hosts(), { "vm-a": new FakeSender("host-a"), "vm-b": new FakeSender("host-b") });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.entries.map((e) => e.entry)).toEqual(["vm-a", "vm-b"]);
    expect(w.calls.map((c) => c.host).sort()).toEqual(["vm-a", "vm-b"]);
  });

  it.each([
    ["an unknown id", ["vm-z"], "vm-z"],
    ["an ssh entry without queue_pull", ["vm-plain"], "vm-plain"],
    ["an http entry without queue_pull", ["vps"], "vps"],
    ["one good id and one bad one", ["vm-a", "vm-plain"], "vm-plain"],
  ])("--host naming %s is an error before any connection", async (_label, ids, named) => {
    const w = world(hosts(), {});

    const r = await runQueuePull(w.deps, { hosts: ids });

    expect(r).toEqual({ ok: false, error: `not an ssh or http entry with queue_pull: true: ${named}. Opt an entry in with: rig host edit <id> --queue-pull` });
    expect(w.calls).toEqual([]);
  });

  it("no opted-in entry is an error", async () => {
    const w = world([{ id: "vm-plain", transport: "ssh", target: "plain.lan" }], {});

    expect(await runQueuePull(w.deps)).toEqual({ ok: false, error: "no ssh or http entry in hosts.yaml has queue_pull: true. Opt a sender in with: rig host edit <id> --queue-pull" });
    expect(w.calls).toEqual([]);
  });

  it("an unreadable registry is an error", async () => {
    const w = world([], {});
    w.deps.loadRegistry = () => ({ ok: false, error: "host registry not found at /fixture/hosts.yaml" });

    expect(await runQueuePull(w.deps)).toEqual({ ok: false, error: "host registry not found at /fixture/hosts.yaml" });
  });

  it("queue_pull_as is the --for name on that sender, and this host's id isn't looked up when every entry sets it", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-on-a");
    vmA.stage("qitem-a-self", "laptop-host");
    const w = world([sshEntry("vm-a", { queue_pull_as: "laptop-on-a" })], { "vm-a": vmA });

    const report = asReport(await runQueuePull(w.deps));

    expect(vmA.listedFor).toEqual(["laptop-on-a"]);
    expect(vmA.ackCalls.map((c) => c.for)).toEqual(["laptop-on-a"]);
    expect(entryOf(report, "vm-a")).toMatchObject({ receiver: "laptop-on-a", accepted: 1 });
    expect(vmA.awaiting()).toEqual(["qitem-a-self"]);
    expect(w.selfIdCalls()).toBe(0);
  });

  it("without queue_pull_as, the receiver name is this host's self id", async () => {
    const vmA = new FakeSender("host-a");
    const vmB = new FakeSender("host-b");
    const w = world([sshEntry("vm-a", { queue_pull_as: "laptop-on-a" }), sshEntry("vm-b")], { "vm-a": vmA, "vm-b": vmB });

    await runQueuePull(w.deps);

    expect(vmA.listedFor).toEqual(["laptop-on-a"]);
    expect(vmB.listedFor).toEqual(["laptop-host"]);
    expect(w.selfIdCalls()).toBe(1);
  });

  it.each([
    ["is unknown", undefined],
    ["can't be read", () => Promise.reject(new Error("daemon unreachable"))],
  ])("when this host's id %s, an entry without queue_pull_as fails with a message and is never contacted", async (_label, selfId) => {
    const vmA = new FakeSender("host-a");
    const vmB = new FakeSender("host-b");
    vmB.stage("qitem-b1", "laptop-on-b");
    const w = world([sshEntry("vm-a"), sshEntry("vm-b", { queue_pull_as: "laptop-on-b" })], { "vm-a": vmA, "vm-b": vmB }, { selfId });

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(false);
    expect(entryOf(report, "vm-a")).toMatchObject({
      outcome: "failed", receiver: null,
      error: "this host's id is unknown, so the sender can't tell which rows are for it; set queue_pull_as on the entry",
    });
    expect(vmA.listedFor).toEqual([]);
    expect(entryOf(report, "vm-b")).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
  });
});

describe("rig queue pull: entries run at the same time", () => {
  it("a slow sender does not hold up the others: the fast one is acknowledged while the slow one is still listing", async () => {
    const slow = new FakeSender("host-slow");
    const fast = new FakeSender("host-fast");
    slow.stage("qitem-s1", "laptop-host");
    fast.stage("qitem-f1", "laptop-host");
    const events: string[] = [];
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => { releaseSlow = resolve; });
    // The slow listing answers only after the fast sender's ack arrives. Run one after the other, this would never
    // finish; a fallback timer keeps a sequential implementation from hanging the suite and the order check fails it.
    const fallback = setTimeout(() => { events.push("fallback"); releaseSlow(); }, 2_000);
    slow.beforeList = async () => { events.push("slow:list-start"); await slowGate; events.push("slow:list-end"); };
    fast.onAck = () => { events.push("fast:ack"); releaseSlow(); };
    const w = world([sshEntry("slow"), sshEntry("fast")], { slow, fast });

    const report = asReport(await runQueuePull(w.deps));
    clearTimeout(fallback);

    expect(events).toEqual(["slow:list-start", "fast:ack", "slow:list-end"]);
    expect(report.ok).toBe(true);
    // Report order follows the registry, not completion order.
    expect(report.entries.map((e) => [e.entry, e.outcome, e.acked])).toEqual([["slow", "pulled", 1], ["fast", "pulled", 1]]);
  });
});

describe("formatQueuePullReport", () => {
  it("prints one line per entry, then one per item that needs attention or was accepted", () => {
    const report: QueuePullReport = {
      ok: false,
      entries: [
        {
          entry: "vm-a", target: "vm-a.lan", receiver: "laptop", outcome: "pulled", senderHostId: "host-x",
          configFinding: "entry 'vm-a' declares hostId 'host-a', but the sender reported 'host-x'; this alone doesn't stop delivery, and items accepted here are attributed to 'vm-a'",
          listed: 4, accepted: 2, alreadyAccepted: 1, acked: 2,
          items: [
            { remoteQitemId: "r1", outcome: "accepted", localQitemId: "l1", acked: true },
            { remoteQitemId: "r2", outcome: "already-accepted", localQitemId: "l2", acked: true },
            { remoteQitemId: "r3", outcome: "accepted", localQitemId: "l3", acked: false },
            { remoteQitemId: "r4", outcome: "conflict", localQitemId: "l0", reason: "accepted before with different content", acked: false },
          ],
          error: "some items were not accepted or not acknowledged; they stay staged on the sender",
        },
        { entry: "vm-b", target: "vm-b.lan", receiver: "laptop", outcome: "unreachable", senderHostId: null, listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [], error: "ssh-unreachable: timed out" },
        { entry: "vm-c", target: "vm-c.lan", receiver: "laptop", outcome: "unsupported", senderHostId: null, listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [], error: "the sender's OpenRig does not support pull staging; nothing there was cleared" },
        { entry: "vm-d", target: "vm-d.lan", receiver: "laptop", outcome: "pulled", senderHostId: "host-d", listed: 1, accepted: 0, alreadyAccepted: 0, acked: 0,
          items: [{ remoteQitemId: "r9", outcome: "refused", reason: "HTTP 500", acked: false }] },
        { entry: "vm-e", target: "vm-e.lan", receiver: "laptop", outcome: "pulled", senderHostId: "host-e", listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0, items: [] },
      ],
    };

    expect(formatQueuePullReport(report).split("\n")).toEqual([
      "vm-a: listed 4, accepted 2, already here 1, acknowledged 2 (some items were not accepted or not acknowledged; they stay staged on the sender)",
      "  configuration: entry 'vm-a' declares hostId 'host-a', but the sender reported 'host-x'; this alone doesn't stop delivery, and items accepted here are attributed to 'vm-a'",
      "  r1 -> l1",
      "  r2 -> l2 (already here)",
      "  r3 -> l3, not acknowledged yet",
      "  r4: conflict: accepted before with different content",
      "vm-b: unreachable (ssh-unreachable: timed out)",
      "vm-c: unsupported (the sender's OpenRig does not support pull staging; nothing there was cleared)",
      "vm-d: listed 1, accepted 0, already here 0, acknowledged 0",
      "  r9: refused: HTTP 500",
      "vm-e: listed 0, accepted 0, already here 0, acknowledged 0",
    ]);
  });
});

describe("rig queue pull: listing items it can't use, and bounded waits", () => {
  it("an item listed without an id or digest is reported as refused, never dropped quietly", async () => {
    const a = new FakeSender("host-a");
    a.stage("qitem-a-1", "laptop");
    const w = world([sshEntry("team-a", { queue_pull_as: "laptop" })], { "team-a": a });
    const real = a.run.bind(a);
    a.run = async (argv, opts) => {
      const res = await real(argv, opts);
      if (argv[2] !== "staged" || !res.ok) return res;
      const body = JSON.parse(res.stdout) as { items: unknown[] };
      body.items.push({ qitemId: "qitem-a-bad" }, { digest: "sha256:x" });
      return ok(body);
    };
    const e = entryOf(asReport(await runQueuePull(w.deps)), "team-a");
    expect(e.listed).toBe(3);
    expect(e.accepted).toBe(1);
    expect(e.items.filter((i) => i.outcome === "refused").map((i) => i.remoteQitemId).sort()).toEqual(["(no id)", "qitem-a-bad"]);
    expect(e.error).toMatch(/stay staged on the sender/);
  });

  it("passes a time limit to both remote commands", async () => {
    const a = new FakeSender("host-a");
    a.stage("qitem-a-1", "laptop");
    const limits: Array<number | undefined> = [];
    const w = world([sshEntry("team-a", { queue_pull_as: "laptop" })], { "team-a": a });
    const run = w.deps.crossHostRun;
    w.deps.crossHostRun = (host, argv, opts) => { limits.push(opts?.timeoutMs); return run(host, argv, opts); };
    await runQueuePull(w.deps);
    expect(limits).toHaveLength(2);
    expect(limits.every((l) => typeof l === "number" && l > 0)).toBe(true);
  });
});

describe("rig queue pull: only into this home's own daemon", () => {
  it.each([
    ["answers as another instance", async () => undefined],
    ["can't be checked", async () => { throw new Error("healthz unreachable"); }],
  ])("a daemon that %s: an error before any listing, accept or acknowledgement", async (_label, localDaemonHostId) => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.deps.localDaemonHostId = localDaemonHostId;
    w.deps.daemonUrl = "http://127.0.0.1:7499";

    const r = await runQueuePull(w.deps);

    expect(r).toEqual({ ok: false, error: "the daemon at http://127.0.0.1:7499 isn't confirmed as this home's own daemon: it answered as another instance, or didn't answer /healthz within 1 s. " +
      "A pull writes this host's queue, so it lists and clears nothing. Check OPENRIG_URL and this home's daemon, then run the pull again." });
    expect(w.calls).toEqual([]);
    expect(w.local.bodies).toEqual([]);
    expect(w.selfIdCalls()).toBe(0);
    expect(vmA.awaiting()).toEqual(["qitem-a1"]);
  });
});

// #4345 item 14: each accept names the home the start check found, so another home's daemon at the address refuses it.
describe("rig queue pull: each accept names the home the start check found", () => {
  it("sends that home's id with every accept, on every page", async () => {
    const vmA = new FakeSender("host-a");
    for (let i = 1; i <= PULL_PAGE_LIMIT + 1; i += 1) vmA.stage(`qitem-a${i}`, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const report = asReport(await runQueuePull(w.deps));

    expect(vmA.listCalls.length).toBeGreaterThan(1);
    expect(w.local.bodies).toHaveLength(PULL_PAGE_LIMIT + 1);
    expect(w.local.bodies.every((b) => b.checkedHostId === HOME)).toBe(true);
    expect(report.ok).toBe(true);
    expect(entryOf(report, "vm-a")).not.toHaveProperty("homeCheckFinding");
    expect(formatQueuePullReport(report)).not.toContain("home check:");
  });

  it("delivers through an older daemon as before, and says the home could not be checked on each accept", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.confirmsHome = false;

    const report = asReport(await runQueuePull(w.deps));

    expect(report.ok).toBe(true);
    expect(entryOf(report, "vm-a")).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1, homeCheckFinding: expect.stringContaining("could not be checked on each accept") });
    expect(entryOf(report, "vm-a")).not.toHaveProperty("error");
    expect(vmA.awaiting()).toEqual([]);
    expect(formatQueuePullReport(report)).toContain("  home check: this home's daemon accepted without confirming");
  });

  it("says so too when an older daemon answers that an item is already here", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.local.confirmsHome = false;
    w.local.receipts.set("host-a\u0000qitem-a1", { digest: "sha256:qitem-a1", localQitemId: "qitem-local-earlier" });

    const report = asReport(await runQueuePull(w.deps));

    expect(entryOf(report, "vm-a")).toMatchObject({ outcome: "pulled", accepted: 0, alreadyAccepted: 1, acked: 1,
      homeCheckFinding: expect.stringContaining("could not be checked on each accept") });
  });
});

describe("rig queue pull: paging past what this host doesn't accept", () => {
  const ids = (count: number) => Array.from({ length: count }, (_, i) => `qitem-${String(i + 1).padStart(3, "0")}`);
  const limit = String(PULL_PAGE_LIMIT);

  it("a first page this host refuses doesn't hide newer items: three pages, each page's accepted items acknowledged", async () => {
    const vmA = new FakeSender("host-a");
    const all = ids(2 * PULL_PAGE_LIMIT + 50);
    for (const id of all) vmA.stage(id, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const refused = all.slice(0, PULL_PAGE_LIMIT);
    for (const id of refused) w.local.overrides.set(id, async () => ({ status: 400, data: { error: "pull_payload_invalid", message: `item ${id} is malformed` } }));

    const report = asReport(await runQueuePull(w.deps));

    const e = entryOf(report, "vm-a");
    expect(vmA.listCalls).toEqual([
      { for: "laptop-host", limit, after: undefined },
      { for: "laptop-host", limit, after: all[PULL_PAGE_LIMIT - 1] },
      { for: "laptop-host", limit, after: all[2 * PULL_PAGE_LIMIT - 1] },
    ]);
    // Page 1 accepted nothing, so it sent no acknowledgement; pages 2 and 3 each acknowledged their own items.
    expect(vmA.ackCalls.map((c) => c.acks.map((a) => a.qitemId))).toEqual([all.slice(PULL_PAGE_LIMIT, 2 * PULL_PAGE_LIMIT), all.slice(2 * PULL_PAGE_LIMIT)]);
    expect(e).toMatchObject({ outcome: "pulled", listed: all.length, accepted: PULL_PAGE_LIMIT + 50, acked: PULL_PAGE_LIMIT + 50 });
    expect(e.items.filter((i) => i.outcome === "refused").map((i) => i.remoteQitemId)).toEqual(refused);
    expect(e.error).toBe("some items were not accepted or not acknowledged; they stay staged on the sender");
    expect(report.ok).toBe(false);
    expect(vmA.awaiting()).toEqual(refused);
  });

  it("an acknowledgement that fails stops the paging; the next pull acknowledges that page again and takes the rest", async () => {
    const vmA = new FakeSender("host-a");
    const all = ids(PULL_PAGE_LIMIT + 10);
    for (const id of all) vmA.stage(id, "laptop-host");
    vmA.ackFailures.push(sshDown);
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });

    const first = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(vmA.listCalls).toHaveLength(1);
    expect(first).toMatchObject({ outcome: "failed", listed: PULL_PAGE_LIMIT, accepted: PULL_PAGE_LIMIT, acked: 0 });
    expect(first.error).toMatch(/^accepted here, but the acknowledgement outcome is unknown \(ssh-unreachable: /);
    expect(vmA.awaiting()).toEqual(all);

    const second = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(second).toMatchObject({ outcome: "pulled", alreadyAccepted: PULL_PAGE_LIMIT, accepted: 10, acked: PULL_PAGE_LIMIT + 10 });
    expect(second.error).toBeUndefined();
    expect(w.local.rows).toHaveLength(all.length);
    expect(vmA.awaiting()).toEqual([]);
  });

  it("a later page that can't be listed fails the entry, and says the earlier pages were handled", async () => {
    const vmA = new FakeSender("host-a");
    const all = ids(PULL_PAGE_LIMIT + 1);
    for (const id of all) vmA.stage(id, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const real = vmA.run.bind(vmA);
    vmA.run = async (argv, opts) => (argv.includes("--after") ? sshDown : real(argv, opts));

    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(e).toMatchObject({ outcome: "failed", accepted: PULL_PAGE_LIMIT, acked: PULL_PAGE_LIMIT });
    expect(e.error).toBe(`the listing after ${all[PULL_PAGE_LIMIT - 1]} failed (ssh-unreachable: ssh: connect to host vm-a.lan port 22: Connection timed out); the items listed before it were handled`);
    expect(vmA.awaiting()).toEqual([all[PULL_PAGE_LIMIT]]);
  });

  it("a later page whose listing throws keeps the earlier page's counts and items, and the next pull starts at that page", async () => {
    const vmA = new FakeSender("host-a");
    const all = ids(PULL_PAGE_LIMIT + 1);
    for (const id of all) vmA.stage(id, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const real = vmA.run.bind(vmA);
    vmA.run = async (argv, opts) => {
      if (argv.includes("--after")) throw new Error("ssh helper crashed");
      return real(argv, opts);
    };

    const report = asReport(await runQueuePull(w.deps));

    const e = entryOf(report, "vm-a");
    expect(report.ok).toBe(false);
    expect(e).toMatchObject({ outcome: "failed", listed: PULL_PAGE_LIMIT, accepted: PULL_PAGE_LIMIT, acked: PULL_PAGE_LIMIT });
    expect(e.items.map((i) => [i.remoteQitemId, i.outcome, i.acked])).toEqual(all.slice(0, PULL_PAGE_LIMIT).map((id) => [id, "accepted", true]));
    expect(e.error).toBe(`the listing after ${all[PULL_PAGE_LIMIT - 1]} failed (ssh helper crashed); the items listed before it were handled`);
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual({ after: all[PULL_PAGE_LIMIT - 1], senderHostId: "host-a" });
  });

  it("an acknowledgement that throws leaves that page accepted but unacknowledged, and the outcome unknown", async () => {
    const vmA = new FakeSender("host-a");
    const all = ids(PULL_PAGE_LIMIT + 1);
    for (const id of all) vmA.stage(id, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    let acks = 0;
    const real = vmA.run.bind(vmA);
    vmA.run = async (argv, opts) => {
      if (argv[2] === "staged-ack" && ++acks === 2) throw new Error("ssh helper crashed");
      return real(argv, opts);
    };

    const report = asReport(await runQueuePull(w.deps));

    const e = entryOf(report, "vm-a");
    expect(report.ok).toBe(false);
    expect(e).toMatchObject({ outcome: "failed", listed: PULL_PAGE_LIMIT + 1, accepted: PULL_PAGE_LIMIT + 1, acked: PULL_PAGE_LIMIT });
    expect(e.items[PULL_PAGE_LIMIT]).toEqual({ remoteQitemId: all[PULL_PAGE_LIMIT], outcome: "accepted", localQitemId: `qitem-local-${PULL_PAGE_LIMIT + 1}`, acked: false });
    expect(e.error).toBe("accepted here, but the acknowledgement outcome is unknown (ssh helper crashed); the next pull acknowledges again what the sender still lists, without a second row");
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual({ after: all[PULL_PAGE_LIMIT - 1], senderHostId: "host-a" });

    // The next pull starts at that page and acknowledges it with no second row.
    const second = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    expect(second).toMatchObject({ outcome: "pulled", accepted: 0, alreadyAccepted: 1, acked: 1 });
    expect(w.local.rows).toHaveLength(all.length);
    expect(vmA.awaiting()).toEqual([]);
  });

  it("a later page from a sender reporting another id is refused whole; the earlier page's counts are kept", async () => {
    const vmA = new FakeSender("host-a");
    const all = ids(PULL_PAGE_LIMIT + 1);
    for (const id of all) vmA.stage(id, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const real = vmA.run.bind(vmA);
    // The target resolves to another sender between pages.
    vmA.run = async (argv, opts) => {
      const res = await real(argv, opts);
      if (argv[2] !== "staged" || !argv.includes("--after") || !res.ok) return res;
      return ok({ ...(JSON.parse(res.stdout) as Record<string, unknown>), senderHostId: "host-b" });
    };

    const report = asReport(await runQueuePull(w.deps));

    const e = entryOf(report, "vm-a");
    const firstPage = all.slice(0, PULL_PAGE_LIMIT);
    expect(report.ok).toBe(false);
    expect(e).toMatchObject({ outcome: "failed", senderHostId: "host-a", listed: PULL_PAGE_LIMIT, accepted: PULL_PAGE_LIMIT, acked: PULL_PAGE_LIMIT });
    expect(e.error).toBe("page 2 came from a sender reporting 'host-b', not 'host-a' as the first page did; nothing on it was accepted or acknowledged");
    expect(w.local.bodies.map((b) => (b.item as { qitemId: string }).qitemId)).toEqual(firstPage);
    expect(vmA.ackedIds()).toEqual(firstPage);
    expect(vmA.awaiting()).toEqual([all[PULL_PAGE_LIMIT]]);
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual({ after: all[PULL_PAGE_LIMIT - 1], senderHostId: "host-a" });
  });

  it.each([
    { senderHostId: "host-a", resume: "continues from there", acked: PULL_MAX_PAGES },
    { senderHostId: null, resume: "starts from the first page. If those rows stay staged, later pulls cannot reach the rest until the sender reports its id", acked: 0 },
  ])(`stops after ${PULL_MAX_PAGES} pages and says the next pull $resume`, async ({ senderHostId, resume, acked }) => {
    const w = world([sshEntry("vm-a")], {});
    let pages = 0;
    w.deps.crossHostRun = async (_host, argv, opts) => {
      if (argv[2] === "staged-ack") {
        const { acks } = JSON.parse(opts!.stdin!) as { acks: Array<{ qitemId: string }> };
        return ok({ protocol: QUEUE_PULL_PROTOCOL, results: acks.map((a) => ({ qitemId: a.qitemId, outcome: "accepted" })) });
      }
      pages += 1;
      const qitemId = `qitem-page-${pages}`;
      return ok({ protocol: QUEUE_PULL_PROTOCOL, senderHostId, items: [{ qitemId, digest: `sha256:${qitemId}`, payload: {} }], nextAfter: qitemId });
    };

    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");

    expect(pages).toBe(PULL_MAX_PAGES);
    expect(e).toMatchObject({ outcome: "pulled", listed: PULL_MAX_PAGES, accepted: PULL_MAX_PAGES, acked });
    expect(e.cursorNote).toContain(`stopped after ${PULL_MAX_PAGES} pages of ${PULL_PAGE_LIMIT}; more are staged on the sender, and the next pull ${resume}`);
    // A sender with no host id keeps its items unacknowledged: that note still needs attention and stays in `error`.
    if (senderHostId === null) expect(e.error).toContain("each item listed was delivered here as its own row and not acknowledged");
    else expect(e.error).toBeUndefined();
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual(senderHostId === null
      ? undefined : { after: `qitem-page-${PULL_MAX_PAGES}`, senderHostId });
  });
});

describe("rig queue pull: later pulls reach items after a refused prefix longer than one pull takes", () => {
  const cap = PULL_MAX_PAGES * PULL_PAGE_LIMIT;
  const limit = String(PULL_PAGE_LIMIT);

  /** cap + 1 items this host refuses, then one it accepts. */
  function refusedPrefix() {
    const vmA = new FakeSender("host-a");
    const refused = Array.from({ length: cap + 1 }, (_, i) => `qitem-r${String(i + 1).padStart(5, "0")}`);
    for (const id of refused) vmA.stage(id, "laptop-host");
    vmA.stage("qitem-valid", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const refuse = async () => ({ status: 400, data: { error: "pull_payload_invalid", message: "malformed" } });
    for (const id of refused) w.local.overrides.set(id, refuse);
    return { vmA, w, refused };
  }

  async function pull(w: World, vmA: FakeSender): Promise<{ e: PullEntryReport; lists: FakeSender["listCalls"] }> {
    vmA.listCalls.splice(0);
    const e = entryOf(asReport(await runQueuePull(w.deps)), "vm-a");
    return { e, lists: [...vmA.listCalls] };
  }

  it("the first pull stops at the cap; the next starts where it stopped and accepts the later item; then the first page again", async () => {
    const { vmA, w, refused } = refusedPrefix();

    const first = await pull(w, vmA);
    expect(first.lists).toHaveLength(PULL_MAX_PAGES);
    expect(first.lists[0]).toEqual({ for: "laptop-host", limit, after: undefined });
    expect(first.e).toMatchObject({ outcome: "pulled", listed: cap, accepted: 0, acked: 0 });
    // Every item was refused, so the entry needs attention; the page-limit note is reported apart from that.
    expect(first.e.error).toBe("some items were not accepted or not acknowledged; they stay staged on the sender");
    expect(first.e.cursorNote).toContain("the next pull continues from there");
    expect(w.local.rows).toEqual([]);
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual({ after: refused[cap - 1], senderHostId: "host-a" });

    const second = await pull(w, vmA);
    expect(second.lists).toEqual([{ for: "laptop-host", limit, after: refused[cap - 1] }]);
    expect(second.e).toMatchObject({ outcome: "pulled", listed: 2, accepted: 1, acked: 1 });
    expect(w.local.rows.map((r) => r.remoteQitemId)).toEqual(["qitem-valid"]);
    expect(vmA.awaiting()).toEqual(refused);
    // It reached the end of the listing: the cursor is forgotten.
    expect(w.cursors.saved.has("vm-a")).toBe(false);

    // The next pull retries the refused prefix from the first page, still bounded.
    const third = await pull(w, vmA);
    expect(third.lists).toHaveLength(PULL_MAX_PAGES);
    expect(third.lists[0]).toEqual({ for: "laptop-host", limit, after: undefined });
    expect(third.e).toMatchObject({ listed: cap, accepted: 0, alreadyAccepted: 0 });
    expect(w.local.rows).toHaveLength(1);
  });

  it("a lost acknowledgement after the cap: the next pull lists that page again and acknowledges it with no second row", async () => {
    const { vmA, w, refused } = refusedPrefix();
    vmA.ackFailures.push(sshDown);

    await pull(w, vmA);
    const second = await pull(w, vmA);
    expect(second.lists).toEqual([{ for: "laptop-host", limit, after: refused[cap - 1] }]);
    expect(second.e).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
    expect(second.e.error).toMatch(/^accepted here, but the acknowledgement outcome is unknown \(ssh-unreachable: /);
    // The cursor that started that page is kept, not the one after it.
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual({ after: refused[cap - 1], senderHostId: "host-a" });

    const third = await pull(w, vmA);
    expect(third.lists).toEqual([{ for: "laptop-host", limit, after: refused[cap - 1] }]);
    expect(third.e).toMatchObject({ outcome: "pulled", accepted: 0, alreadyAccepted: 1, acked: 1 });
    expect(w.local.rows).toHaveLength(1);
    expect(vmA.ackedIds()).toEqual(["qitem-valid", "qitem-valid"]);
    expect(vmA.awaiting()).toEqual(refused);
    expect(w.cursors.saved.has("vm-a")).toBe(false);
  });

  it("an acknowledgement lost on a later page: the next pull starts at that page, not after it", async () => {
    const vmA = new FakeSender("host-a");
    const all = Array.from({ length: 2 * PULL_PAGE_LIMIT + 10 }, (_, i) => `qitem-${String(i + 1).padStart(3, "0")}`);
    for (const id of all) vmA.stage(id, "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    let acks = 0;
    const real = vmA.run.bind(vmA);
    vmA.run = async (argv, opts) => (argv[2] === "staged-ack" && ++acks === 2 ? sshDown : real(argv, opts));

    const first = await pull(w, vmA);
    expect(first.lists.map((l) => l.after)).toEqual([undefined, all[PULL_PAGE_LIMIT - 1]]);
    expect(first.e).toMatchObject({ outcome: "failed", accepted: 2 * PULL_PAGE_LIMIT, acked: PULL_PAGE_LIMIT });
    expect(w.cursors.get("vm-a", "laptop-host")).toEqual({ after: all[PULL_PAGE_LIMIT - 1], senderHostId: "host-a" });

    const second = await pull(w, vmA);
    expect(second.lists.map((l) => l.after)).toEqual([all[PULL_PAGE_LIMIT - 1], all[2 * PULL_PAGE_LIMIT - 1]]);
    expect(second.e).toMatchObject({ outcome: "pulled", alreadyAccepted: PULL_PAGE_LIMIT, accepted: 10, acked: PULL_PAGE_LIMIT + 10 });
    expect(second.e.error).toBeUndefined();
    expect(w.local.rows).toHaveLength(all.length);
    expect(vmA.awaiting()).toEqual([]);
    expect(w.cursors.saved.has("vm-a")).toBe(false);
  });

  it("a saved cursor the sender doesn't know is dropped, and the same pull lists from the first page", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    vmA.stage("qitem-a2", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.cursors.set("vm-a", "laptop-host", { after: "qitem-gone", senderHostId: "host-a" });

    const { e, lists } = await pull(w, vmA);

    expect(lists.map((l) => l.after)).toEqual(["qitem-gone", undefined]);
    expect(e).toMatchObject({ outcome: "pulled", senderHostId: "host-a", listed: 2, accepted: 2, acked: 2 });
    expect(e.cursorNote).toBe("the sender doesn't know qitem-gone, where the last pull stopped; listed from the first page");
    expect(e.error).toBeUndefined();
    expect(w.cursors.saved.has("vm-a")).toBe(false);
  });

  it("keeps a sender-bound cursor when the first listing fails before the sender answers", async () => {
    const receiver = "laptop-host";
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-before", receiver);
    vmA.stage("qitem-after", receiver);
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    const cursor = { after: "qitem-before", senderHostId: "host-a" };
    w.cursors.set("vm-a", receiver, cursor);
    vmA.listFailure = sshDown;

    const first = await pull(w, vmA);

    expect(first.e).toMatchObject({ outcome: "unreachable", listed: 0, acked: 0 });
    expect(w.local.bodies).toEqual([]);
    expect(w.cursors.get("vm-a", receiver)).toEqual(cursor);

    vmA.listFailure = null;
    const next = await pull(w, vmA);

    expect(next.lists.map((listing) => listing.after)).toEqual([cursor.after]);
    expect(vmA.ackedIds()).toEqual(["qitem-after"]);
    expect(w.cursors.get("vm-a", receiver)).toBeUndefined();
  });

  it.each([
    { name: "another sender", senderHostId: "host-b", acked: 3 },
    { name: "an unknown sender", senderHostId: null, acked: 0 },
  ])("restarts at the first page for $name even when it recognizes the previous sender's cursor", async ({ senderHostId, acked }) => {
    const receiver = "laptop-host";
    const old = new FakeSender("host-a");
    const oldIds = Array.from({ length: PULL_PAGE_LIMIT + 1 }, (_, index) => `qitem-old-${index}`);
    const boundary = oldIds[PULL_PAGE_LIMIT - 1]!;
    for (const id of oldIds) old.stage(id, receiver);
    const listOld = old.run.bind(old);
    old.run = async (argv, opts) => argv.includes("--after") ? sshDown : listOld(argv, opts);
    const w = world([sshEntry("vm-a")], { "vm-a": old });
    const first = await pull(w, old);
    expect(first.e).toMatchObject({ outcome: "failed", acked: PULL_PAGE_LIMIT });
    expect(w.cursors.get("vm-a", receiver)).toEqual({ after: boundary, senderHostId: "host-a" });

    const next = new FakeSender(senderHostId);
    const nextIds = ["qitem-before", boundary, "qitem-after"];
    for (const id of nextIds) next.stage(id, receiver);
    w.senders["vm-a"] = next;

    const second = await pull(w, next);

    expect(second.lists.map((l) => l.after)).toEqual([boundary, undefined]);
    expect(second.e).toMatchObject({ outcome: "pulled", senderHostId, listed: 3, accepted: 3, alreadyAccepted: 0, acked });
    expect(second.e.items.map((item) => item.remoteQitemId)).toEqual(nextIds);
    expect(w.local.rows.slice(PULL_PAGE_LIMIT).map((row) => [row.senderHostId, row.remoteQitemId]))
      .toEqual(nextIds.map((id) => [senderHostId, id]));
    expect(next.ackedIds()).toEqual(acked > 0 ? nextIds : []);
    expect(w.cursors.get("vm-a", receiver)).toBeUndefined();
  });

  it("a cursor saved under another receiver name is not used", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.cursors.set("vm-a", "old-name", { after: "qitem-a1", senderHostId: "host-a" });

    const { e, lists } = await pull(w, vmA);

    expect(lists.map((l) => l.after)).toEqual([undefined]);
    expect(e).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
  });

  it("a cursor store that can't be read or written doesn't fail the pull", async () => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    vmA.stage("qitem-a2", "laptop-host");
    const w = world([sshEntry("vm-a")], { "vm-a": vmA });
    w.deps.cursorStore = { get: () => { throw new Error("EACCES"); }, set: () => { throw new Error("EROFS"); } };

    const { e, lists } = await pull(w, vmA);

    expect(lists.map((l) => l.after)).toEqual([undefined]);
    expect(e).toMatchObject({ outcome: "pulled", accepted: 2, acked: 2 });
    expect(e.error).toBeUndefined();
    expect(e.cursorNote).toBe("couldn't read where the last pull stopped (EACCES); listed from the first page; " +
      "couldn't save where this pull stopped (EROFS); the next pull may start from an earlier page");
    expect(vmA.awaiting()).toEqual([]);

    // Only a write that fails: the saved cursor is used, and the pull is still done.
    w.cursors.set("vm-a", "laptop-host", { after: "qitem-a1", senderHostId: "host-a" });
    vmA.stage("qitem-a3", "laptop-host");
    w.deps.cursorStore = { get: (entry, receiver) => w.cursors.get(entry, receiver), set: () => { throw new Error("EROFS"); } };
    const again = await pull(w, vmA);
    expect(again.lists.map((l) => l.after)).toEqual(["qitem-a1"]);
    expect(again.e).toMatchObject({ outcome: "pulled", accepted: 1, acked: 1 });
    expect(again.e.error).toBeUndefined();
    expect(again.e.cursorNote).toBe("couldn't save where this pull stopped (EROFS); the next pull may start from an earlier page");
  });
});

describe("filePullCursorStore", () => {
  function tempPath(): { dir: string; path: string } {
    const dir = mkdtempSync(join(tmpdir(), "queue-pull-cursors-"));
    return { dir, path: join(dir, "home", "queue-pull-cursors.json") };
  }

  it("keeps the sender with each saved cursor, forgets it on undefined, and leaves no temp file", () => {
    const { dir, path } = tempPath();
    try {
      const store = filePullCursorStore(path);
      expect(store.get("vm-a", "laptop")).toBeUndefined();
      store.set("vm-a", "laptop", { after: "qitem-1", senderHostId: "host-a" });
      store.set("vm-b", "laptop", { after: "qitem-9", senderHostId: "host-a" });
      expect(filePullCursorStore(path).get("vm-a", "laptop")).toEqual({ after: "qitem-1", senderHostId: "host-a" });
      expect(store.get("vm-a", "other-name")).toBeUndefined();
      store.set("vm-a", "laptop", undefined);
      expect(store.get("vm-a", "laptop")).toBeUndefined();
      expect(store.get("vm-b", "laptop")).toEqual({ after: "qitem-9", senderHostId: "host-a" });
      expect(readdirSync(join(dir, "home"))).toEqual(["queue-pull-cursors.json"]);
      expect(JSON.parse(readFileSync(path, "utf-8"))).toEqual({ version: 1, cursors: { "vm-b": { receiver: "laptop", after: "qitem-9", senderHostId: "host-a" } } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("ignores a legacy cursor whose sender is unknown without discarding another entry", () => {
    const { dir, path } = tempPath();
    try {
      const store = filePullCursorStore(path);
      store.set("vm-a", "laptop", { after: "qitem-1", senderHostId: "host-a" });
      writeFileSync(path, JSON.stringify({ version: 1, cursors: {
        "vm-a": { receiver: "laptop", after: "qitem-1" },
        "vm-b": { receiver: "laptop", after: "qitem-9", senderHostId: "host-b" },
      } }));
      expect(store.get("vm-a", "laptop")).toBeUndefined();
      expect(store.get("vm-b", "laptop")).toEqual({ after: "qitem-9", senderHostId: "host-b" });
      store.set("vm-a", "laptop", { after: "qitem-2", senderHostId: "host-a" });
      expect(store.get("vm-a", "laptop")).toEqual({ after: "qitem-2", senderHostId: "host-a" });
      expect(store.get("vm-b", "laptop")).toEqual({ after: "qitem-9", senderHostId: "host-b" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a cursor map that is an array is refused on read, and the next write replaces it with a real map", () => {
    const { dir, path } = tempPath();
    try {
      const store = filePullCursorStore(path);
      store.set("vm-b", "laptop", { after: "qitem-1", senderHostId: "host-a" }); // creates the folder
      writeFileSync(path, JSON.stringify({ version: 1, cursors: [] }));
      expect(() => store.get("vm-a", "laptop")).toThrow(/not a pull cursor file/);
      store.set("vm-a", "laptop", { after: "qitem-9", senderHostId: "host-a" });
      expect(store.get("vm-a", "laptop")).toEqual({ after: "qitem-9", senderHostId: "host-a" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a file it can't parse throws on read, and the next write replaces it", () => {
    const { dir, path } = tempPath();
    try {
      const store = filePullCursorStore(path);
      store.set("vm-a", "laptop", { after: "qitem-1", senderHostId: "host-a" });
      writeFileSync(path, "{not json");
      expect(() => store.get("vm-a", "laptop")).toThrow();
      store.set("vm-a", "laptop", undefined);
      expect(existsSync(path)).toBe(true);
      expect(store.get("vm-a", "laptop")).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("rig queue pull: two entries that reach the same sender", () => {
  it("both get a configuration finding naming the shared sender id", async () => {
    const lan = new FakeSender("host-team");
    const vpn = new FakeSender("host-team");
    const other = new FakeSender("host-other");
    const w = world([
      sshEntry("team-lan", { queue_pull_as: "laptop" }), sshEntry("team-vpn", { queue_pull_as: "laptop" }), sshEntry("elsewhere", { queue_pull_as: "laptop" }),
    ], { "team-lan": lan, "team-vpn": vpn, elsewhere: other });
    const report = asReport(await runQueuePull(w.deps));
    expect(entryOf(report, "team-lan").configFinding).toBe("entries team-lan, team-vpn reached a sender reporting the same id 'host-team'; each lists that sender's items, which arrive once. Keep queue_pull on one of them");
    expect(entryOf(report, "team-vpn").configFinding).toMatch(/team-vpn, team-lan reached a sender reporting the same id 'host-team'/);
    expect(entryOf(report, "elsewhere").configFinding).toBeUndefined();
  });

  it("entries that collect for different receivers from one sender get no finding; the resolved receiver name counts", async () => {
    const lan = new FakeSender("host-team");
    const vpn = new FakeSender("host-team");
    const third = new FakeSender("host-team");
    // team-lan names this host's own id, team-third resolves to it, team-vpn collects for another receiver name.
    const w = world([
      sshEntry("team-lan", { queue_pull_as: "laptop-host" }), sshEntry("team-vpn", { queue_pull_as: "desk" }), sshEntry("team-third"),
    ], { "team-lan": lan, "team-vpn": vpn, "team-third": third });
    const report = asReport(await runQueuePull(w.deps));
    expect(entryOf(report, "team-lan").configFinding).toBe("entries team-lan, team-third reached a sender reporting the same id 'host-team'; each lists that sender's items, which arrive once. Keep queue_pull on one of them");
    expect(entryOf(report, "team-third").configFinding).toMatch(/^entries team-third, team-lan reached/);
    expect(entryOf(report, "team-vpn").configFinding).toBeUndefined();
  });
});

// A paired machine pulls from its home over http: the same two calls, made on the sender's pull routes with the entry's
// bearer (the home's operator token, which pairing gives) instead of `rig` run over ssh.
describe("rig queue pull over an http entry", () => {
  const TOKEN = "home-operator-token";
  /** The sender's routes in front of a FakeSender: they take the call only with its operator token, as the daemon does. */
  function httpSender(sender: FakeSender) {
    const seen: Array<{ method: string; path: string; auth: string | undefined }> = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      const auth = (init?.headers as Record<string, string> | undefined)?.Authorization;
      seen.push({ method: init?.method ?? "GET", path: url.pathname, auth });
      if (auth !== `Bearer ${TOKEN}`) {
        return new Response(JSON.stringify({ error: "pull_local_client_required" }), { status: 403 });
      }
      let result: CrossHostResult;
      if (url.pathname === "/api/queue/pull/staged") {
        const q = url.searchParams;
        result = await sender.run(["rig", "queue", "staged", "--for", q.get("for")!, "--limit", q.get("limit")!, ...(q.get("after") ? ["--after", q.get("after")!] : []), "--json"]);
      } else if (url.pathname === "/api/queue/pull/v2/ack" && init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as { for: string; acks: unknown[]; expectedSenderHostId: string };
        result = await sender.run(["rig", "queue", "staged-ack", "--for", body.for, "--sender", body.expectedSenderHostId, "--json"], { stdin: JSON.stringify({ acks: body.acks }) });
      } else {
        return new Response(JSON.stringify({ error: "not_found" }), { status: 404 });
      }
      const text = "stdout" in result ? result.stdout.trim() : "";
      return new Response(text || "{}", { status: result.ok ? 200 : 400 });
    }) as typeof fetch;
    return { fetchImpl, seen };
  }
  const httpEntry = (id: string, extra: Partial<HttpHostEntry> = {}): HttpHostEntry =>
    ({ id, transport: "http", url: `https://${id}.example:7433/`, bearer_env: "HOME_PULL_TOKEN", queue_pull: true, ...extra });

  it("lists, accepts and acknowledges with the entry's bearer, as over ssh; nothing runs over ssh", async () => {
    vi.stubEnv("HOME_PULL_TOKEN", TOKEN);
    try {
      const home = new FakeSender("host-home");
      home.stage("qitem-h1", "laptop-host");
      home.stage("qitem-h2", "laptop-host");
      home.stage("qitem-h-other", "phone");
      const http = httpSender(home);
      const w = world([httpEntry("home", { hostId: "host-home" })], {});
      const report = asReport(await runQueuePull({ ...w.deps, fetchImpl: http.fetchImpl }));
      expect(entryOf(report, "home")).toMatchObject({ outcome: "pulled", target: "https://home.example:7433/", receiver: "laptop-host",
        senderHostId: "host-home", listed: 2, accepted: 2, acked: 2 });
      expect(w.calls).toEqual([]);
      expect(http.seen.map((s) => [s.method, s.path, s.auth])).toEqual([
        ["GET", "/api/queue/pull/staged", `Bearer ${TOKEN}`],
        ["POST", "/api/queue/pull/v2/ack", `Bearer ${TOKEN}`],
      ]);
      expect(home.awaiting()).toEqual(["qitem-h-other"]);
      expect(w.local.rows.map((r) => [r.entry, r.remoteQitemId, r.senderHostId])).toEqual([["home", "qitem-h1", "host-home"], ["home", "qitem-h2", "host-home"]]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a bearer the sender doesn't take is reported plainly, and nothing is accepted or cleared", async () => {
    vi.stubEnv("HOME_PULL_TOKEN", "not-the-operator-token");
    try {
      const home = new FakeSender("host-home");
      home.stage("qitem-h1", "laptop-host");
      const http = httpSender(home);
      const w = world([httpEntry("home")], {});
      const entry = entryOf(asReport(await runQueuePull({ ...w.deps, fetchImpl: http.fetchImpl })), "home");
      expect(entry).toMatchObject({ outcome: "failed", accepted: 0, acked: 0 });
      expect(entry.error).toContain("operator token");
      expect(home.awaiting()).toEqual(["qitem-h1"]);
      expect(w.local.rows).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  /** The sender's routes, with its acknowledgement answered by `ack` instead (the listing is answered as usual). */
  function withAckAnswer(fetchImpl: typeof fetch, ack: (call: () => Promise<Response>) => Promise<Response>): typeof fetch {
    return (async (input: string | URL | Request, init?: RequestInit) =>
      new URL(String(input)).pathname === "/api/queue/pull/v2/ack" ? ack(() => fetchImpl(input, init)) : fetchImpl(input, init)) as typeof fetch;
  }

  it("the sender commits the acknowledgement and a gateway answers 502: reported as unknown; the next pull lists nothing and makes no row", async () => {
    vi.stubEnv("HOME_PULL_TOKEN", TOKEN);
    try {
      const home = new FakeSender("host-home");
      home.stage("qitem-h1", "laptop-host");
      const http = httpSender(home);
      const w = world([httpEntry("home", { hostId: "host-home" })], {});
      // The sender clears the item, then a proxy in front of it loses the answer.
      const lost = withAckAnswer(http.fetchImpl, async (call) => {
        await call();
        return new Response("<html>502 Bad Gateway</html>", { status: 502 });
      });

      const e1 = entryOf(asReport(await runQueuePull({ ...w.deps, fetchImpl: lost })), "home");
      expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
      expect(e1.error).toBe("accepted here, but the acknowledgement outcome is unknown (ssh-unreachable: HTTP 502 from https://home.example:7433, "
        + "with no acknowledgement in the answer); the next pull acknowledges again what the sender still lists, without a second row");
      expect(home.awaiting()).toEqual([]);

      const e2 = entryOf(asReport(await runQueuePull({ ...w.deps, fetchImpl: http.fetchImpl })), "home");
      expect(e2).toMatchObject({ outcome: "pulled", listed: 0, accepted: 0, alreadyAccepted: 0, acked: 0 });
      expect(w.local.rows).toHaveLength(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([
    ["a server failure before anything was cleared (503)", 503, { error: "internal" }, "outcome is unknown"],
    ["the sender refusing the acknowledgement (403)", 403, { error: "pull_local_client_required" }, "failed"],
  ])("%s: the first pull reports it unacknowledged; the next pull acknowledges it with no second row", async (_label, status, body, said) => {
    vi.stubEnv("HOME_PULL_TOKEN", TOKEN);
    try {
      const home = new FakeSender("host-home");
      home.stage("qitem-h1", "laptop-host");
      const http = httpSender(home);
      const w = world([httpEntry("home", { hostId: "host-home" })], {});
      // The sender's acknowledgement is never reached: it answers before clearing anything.
      const refused = withAckAnswer(http.fetchImpl, async () => new Response(JSON.stringify(body), { status }));

      const e1 = entryOf(asReport(await runQueuePull({ ...w.deps, fetchImpl: refused })), "home");
      expect(e1).toMatchObject({ outcome: "failed", accepted: 1, acked: 0 });
      expect(e1.error).toMatch(new RegExp(`^accepted here, but the acknowledgement ${said} \\(`));
      expect(e1.error).toContain(status === 403 ? "operator token" : `HTTP ${status} from https://home.example:7433`);
      expect(e1.items).toEqual([{ remoteQitemId: "qitem-h1", outcome: "accepted", localQitemId: "qitem-local-1", acked: false }]);
      expect(home.awaiting()).toEqual(["qitem-h1"]);

      const e2 = entryOf(asReport(await runQueuePull({ ...w.deps, fetchImpl: http.fetchImpl })), "home");
      expect(e2).toMatchObject({ outcome: "pulled", listed: 1, accepted: 0, alreadyAccepted: 1, acked: 1 });
      expect(w.local.rows).toHaveLength(1);
      expect(home.awaiting()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("only an entry with queue_pull is pulled: --host naming an http entry without it is refused", async () => {
    const w = world([httpEntry("home", { queue_pull: undefined }), sshEntry("vm-a")], { "vm-a": new FakeSender("host-a") });
    const refused = await runQueuePull(w.deps, { hosts: ["home"] });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("not an ssh or http entry with queue_pull: true: home") });
  });
});

describe("rig queue pull: an ssh entry's remote installation", () => {
  // #5755: both calls the pull runs over ssh go through the executor, so the entry's installation selects the CLI, home and
  // daemon on the sender for the listing and the acknowledgement alike. Here the real executor builds each line, and a stand-in
  // for ssh records it and answers with the fake sender, so the pull itself runs as it does over a connection.
  function throughExecutor(sender: FakeSender, lines: Array<{ line: string; stdin: string }>): QueuePullDeps["crossHostRun"] {
    return async (host, argv, runOpts) => {
      const answer = await sender.run(argv, runOpts);
      const spawn = ((_command: string, args: readonly string[]) => {
        const child = new EventEmitter() as ChildProcess;
        const record = { line: String(args[args.length - 1]), stdin: "" };
        lines.push(record);
        (child as unknown as { stdin: unknown }).stdin = { write: (text: string) => { record.stdin += text; }, end() {}, on() {} };
        const out = new EventEmitter(); const err = new EventEmitter();
        (child as unknown as { stdout: EventEmitter }).stdout = out;
        (child as unknown as { stderr: EventEmitter }).stderr = err;
        setImmediate(() => {
          if (answer.ok || answer.failedStep === "remote-command-failed") out.emit("data", answer.stdout);
          child.emit("close", answer.ok ? 0 : 1);
        });
        return child;
      }) as unknown as SpawnFn;
      return runCrossHostCommand(host, argv, { ...runOpts, spawn });
    };
  }

  it.each([
    { label: "an entry with all three settings", installation: { remote_home: "/srv/openrig-2/state", remote_cli: "/srv/openrig-2/bin/rig", remote_url: "http://127.0.0.1:7533" },
      prefix: `unset OPENRIG_URL RIGGED_URL OPENRIG_PORT RIGGED_PORT OPENRIG_HOST RIGGED_HOST OPENRIG_HEADERS_FILE OPENRIG_TERMINAL_BEARER_TOKEN OPENRIG_AUTH_BEARER_TOKEN OPENRIG_DB RIGGED_DB; OPENRIG_HOME=${shellQuote("/srv/openrig-2/state")} OPENRIG_URL=${shellQuote("http://127.0.0.1:7533")} OPENRIG_HOST_SELECTED=local `,
      program: "/srv/openrig-2/bin/rig" },
    { label: "an entry with a home alone", installation: { remote_home: "/srv/openrig-2/state" },
      prefix: `unset OPENRIG_URL RIGGED_URL OPENRIG_PORT RIGGED_PORT OPENRIG_HOST RIGGED_HOST OPENRIG_HEADERS_FILE OPENRIG_TERMINAL_BEARER_TOKEN OPENRIG_AUTH_BEARER_TOKEN OPENRIG_DB RIGGED_DB; OPENRIG_HOME=${shellQuote("/srv/openrig-2/state")} OPENRIG_HOST_SELECTED=local OPENRIG_REQUIRE_HOME_DAEMON=1 `,
      program: "rig" },
    { label: "an entry without settings (unchanged)", installation: {}, prefix: "", program: "rig" },
  ])("the listing (staged) and the acknowledgement (staged-ack) both use it: $label", async ({ installation, prefix, program }) => {
    const vmA = new FakeSender("host-a");
    vmA.stage("qitem-a1", "laptop-host");
    const lines: Array<{ line: string; stdin: string }> = [];
    const w = world([sshEntry("vm-a", installation)], {});
    const report = asReport(await runQueuePull({ ...w.deps, crossHostRun: throughExecutor(vmA, lines) }));

    expect(entryOf(report, "vm-a")).toMatchObject({ outcome: "pulled", listed: 1, accepted: 1, acked: 1 });
    const words = (argv: string[]) => [program, ...argv].map(shellQuote).join(" ");
    expect(lines.map((l) => l.line)).toEqual([
      `sh -lc ${shellQuote(`${prefix}${words(["queue", "staged", "--for", "laptop-host", "--limit", String(PULL_PAGE_LIMIT), "--json"])}`)}`,
      `sh -lc ${shellQuote(`${prefix}${words(["queue", "staged-ack", "--for", "laptop-host", "--sender", "host-a", "--json"])}`)}`,
    ]);
    // The acknowledgement still travels on stdin, never in the line.
    expect(lines[0]!.stdin).toBe("");
    expect(JSON.parse(lines[1]!.stdin)).toEqual({ acks: [{ qitemId: "qitem-a1", digest: "sha256:qitem-a1", localQitemId: w.local.rows[0]!.localQitemId }] });
  });
});
