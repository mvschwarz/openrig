// S02 (OPR.0.5.5.2) — STANDING STUCK SWEEP, RED-first. "queue overdue and queue undelivered
// are verbs someone must remember to run — nobody ran them." This slice makes the sweep a
// standing daemon loop: both halves swept on a config-keyed cadence, findings routed as rows
// to the owning seats, quiet sweeps cheap (one heartbeat, no rows), failures loud.
//
// The four finding kinds:
//   overdue-claim        — claimed-never-closed (the findOverdue half, verb unchanged);
//   undelivered-wake     — sender-believed-delivered-never-woken (the findUndelivered half),
//                          MINUS rows with a live S01 ladder (the seam: S01 makes its ladder
//                          legible on transitions exactly so this filter is derivable), PLUS
//                          the laddered-then-exhausted handback (exactly one finding);
//   unclaimed-obligation — the A1 net: created-with-destination rows carrying real
//                          obligations, unclaimed past a config-keyed age (parks excluded —
//                          state=blocked is S03 territory and legitimately waits);
//   dangling-closure     — internal compatibility key for the custody class: a terminal
//                          row whose successor cannot be verified in the local store. Its
//                          user-facing finding is verification-required/indeterminate, never
//                          a declaration of absence. Selection is by DESTINATION + obligation
//                          shape across ALL states, never by tag.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { QueueRepository, createLinkedSuccessorLookup, deriveCrossHostSuccessorId, hasLinkedSuccessor, type QueueItem } from "../src/domain/queue-repository.js";
import { EventBus } from "../src/domain/event-bus.js";
import { RigRepository } from "../src/domain/rig-repository.js";
import { ESCALATION_HOP_TAG, hasConsumedEscalationHop, resolveEscalationOwner } from "../src/domain/escalation-owner.js";
import { OutboxHandler } from "../src/domain/outbox-handler.js";
import { SettingsStore } from "../src/domain/user-settings/settings-store.js";
import { archiveAgedTerminalTransitions } from "../src/domain/queue-retention.js";
import type { HumanFragment } from "../src/domain/gateway/human-registry.js";
import { SeatIdentityStore } from "../src/domain/seat-identity-store.js";
import { nodeSessionConfirmedMissing } from "../src/domain/node-inventory.js";
import { noticeRosterReady, rosterReadyNoticeId } from "../src/domain/roster-ready-notice.js";
import { giveNetworkInstructions } from "../src/domain/network/network-instructions.js";
import type { NetworkBinding } from "../src/domain/network/network-bindings.js";
import type { HubSession } from "../src/domain/network/hub-client.js";
import { OPENRIG_SENDER } from "../src/lib/pane-envelope.js";
import { RELAY_FOR_PREFIX, RELAY_KEY_PREFIX, RELAY_TAG, relayTaskId } from "../src/domain/return-route.js";
import { lastMeaningfulTransition } from "../src/domain/queue-waiting.js";
import { recoveryTag } from "../src/domain/queue-recovery.js";
import { cloneAllMigrationsTestDb } from "./helpers/test-db-template.js";
import { expectSameBytes } from "./helpers/same-bytes.js";

const sweepMod = () => import("../src/domain/queue-stuck-sweep.js");

describe("S02 standing stuck sweep — both halves, routed findings, quiet-but-observable", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
    });
  });
  afterEach(() => {
    db.close();
  });

  async function mkRow(dest = "worker@r"): Promise<QueueItem> {
    return repo.create({ sourceSession: "sender@r", destinationSession: dest, body: "work" });
  }

  /** Fixture aging of EXISTING facts via SQL — product code never sees an injected clock. */
  function ageCreated(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, qitemId);
  }
  function ageClaim(qitemId: string, minutes: number): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    const beforePast = new Date(Date.now() - (minutes + 1) * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_created = ? WHERE qitem_id = ?").run(past, beforePast, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'").run(past, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'created'").run(beforePast, qitemId);
  }
  function makeOverdue(qitemId: string): void {
    const past = new Date(Date.now() - 60 * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET closure_required_at = ? WHERE qitem_id = ?").run(past, qitemId);
  }
  function failNudge(qitemId: string): void {
    setNudgeResult(qitemId, "failed:tmux session not found", new Date());
  }
  function setNudgeResult(qitemId: string, result: string, at: Date): void {
    db.prepare(
      "UPDATE queue_items SET last_nudge_attempt = ?, last_nudge_result = ? WHERE qitem_id = ?",
    ).run(at.toISOString(), result, qitemId);
  }

  async function runSweep(overrides: Record<string, unknown> = {}) {
    const mod = await sweepMod();
    const status = mod.createStuckSweepStatus();
    const result = await mod.runStuckSweep({
      db,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: () => {},
      // Hermetic default: no registered hosts. Tests that exercise the
      // proof-at-write trust arm inject their own registry view.
      isRegisteredHost: () => false,
      // Hermetic default: no operator agent configured, whatever this machine's settings say.
      resolveRecoveryAgentSeat: () => null,
      // Hermetic default: no operator seat either.
      resolveOperatorSeat: () => null,
      ...overrides,
    });
    return { mod, status, result };
  }

  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    const all = repo.list({ limit: 500 });
    return all.filter(
      (i) =>
        (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG) &&
        (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)),
    );
  }

  it.each(["issued", "issued-actor", "caller", "named", "inherited", null])(
    "routed recovery preserves its exact stored route and basis (%s)", async (basis) => {
      const route = "conversation-0123456789ab@kernel";
      const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work",
        returnRoute: route, returnRouteBasis: basis, nudge: false });
      expect(repo.getById(row.qitemId)).toMatchObject({ returnRoute: route, returnRouteBasis: basis });
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      ageClaim(row.qitemId, 60);
      await runSweep();
      const [finding] = await findingsFor(row.qitemId);
      expect(finding).toMatchObject({ destinationSession: "worker@r", returnRoute: route, returnRouteBasis: basis });
      expect(finding?.handedOffFrom ?? null).toBeNull(); // The sweep is not an ordinary handoff.
      expect(repo.getById(row.qitemId)?.returnRoute).toBe(route);
    },
  );

  it("routed recovery leaves a routeless source unchanged", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "worker@r", body: "work", nudge: false });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toBeDefined();
    expect(finding).not.toHaveProperty("returnRoute");
    expect(finding).not.toHaveProperty("returnRouteBasis");
  });

  it.each([
    { label: "project, mission and slice", scope: ["project:sample-app", "mission:qitem-sample-mission", "slice:queue-recovery"] },
    { label: "unscoped source", scope: [] as string[] },
  ])("#2758 newly created per-row recovery retains $label without copying unrelated tags", async ({ scope }) => {
    const unrelated = ["gate:spec-review", "priority:rush", "note:project:unrelated"];
    const row = await repo.create({
      sourceSession: "sender@r", destinationSession: "worker@r", body: "scoped work",
      tags: [...scope, ...unrelated], nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    expect(repo.getById(row.qitemId)!.pickup?.state).toBe("stalled-after-claim");

    const first = await runSweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toBeDefined();
    expect(first.result.findings).toContainEqual(expect.objectContaining({
      kind: "stalled-after-claim", qitemId: row.qitemId, findingQitemId: finding!.qitemId, action: "created",
    }));
    expect(finding).toMatchObject({ sourceSession: "sender@r", destinationSession: "worker@r", state: "pending" });
    expect(finding!.tags).toEqual(expect.arrayContaining([
      "stuck-sweep-finding", `stuck-sweep:stalled-after-claim:${row.qitemId}`, `recovery-for:${row.qitemId}`,
    ]));
    for (const tag of unrelated) expect(finding!.tags).not.toContain(tag);
    expect(finding!.tags).not.toContain(ESCALATION_HOP_TAG);
    expect(repo.getById(row.qitemId)!.tags).toEqual([...scope, ...unrelated]);

    const second = await runSweep();
    expect(second.result.findings).toContainEqual(expect.objectContaining({
      qitemId: row.qitemId, findingQitemId: finding!.qitemId, action: "refreshed",
    }));
    expect(await findingsFor(row.qitemId)).toEqual([expect.objectContaining({ qitemId: finding!.qitemId, state: "pending" })]);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed scoped work" });
    const progress = await runSweep();
    expect(progress.result.findings).toContainEqual(expect.objectContaining({
      qitemId: row.qitemId, findingQitemId: finding!.qitemId, action: "closed",
    }));
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    const actualScope = (finding!.tags ?? []).filter(tag => /^(project|mission|slice):/.test(tag));
    expect(actualScope).toEqual(scope);
  });

  it("#2758 new recovery uses the current source scope after the sweep awaits another row's wake", async () => {
    const beforeScope = ["project:before", "mission:qitem-before", "slice:before"];
    const currentScope = ["project:current", "mission:qitem-current", "slice:current"];
    const row = await repo.create({
      sourceSession: "sender@r", destinationSession: "worker@r", body: "work with changing scope",
      tags: beforeScope, nudge: false,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    const wake = await repo.create({
      sourceSession: "sender@r", destinationSession: "new-seat@r", body: "retry fixture wake", nudge: false,
    });
    setNudgeResult(wake.qitemId, "unroutable:no-pane", new Date(Date.now() - 10 * 60_000));
    let listedScope: string[] | undefined;
    // The row's first read in the pass is its listing (#331: a stall's route is its owner, so the orchestrator resolver
    // is no longer asked at listing and can't serve as this probe).
    const read = repo.getById.bind(repo);
    const listing = vi.spyOn(repo, "getById").mockImplementation(((id: string, opts?: never) => {
      const found = read(id, opts);
      if (id === row.qitemId) listedScope ??= found?.tags ?? [];
      return found;
    }) as never);
    const classify = vi.spyOn(repo, "classifyDestinationOf").mockReturnValue({
      class: "pane-bound",
    } as ReturnType<typeof repo.classifyDestinationOf>);
    // Only the external wake is fake; sweep selection, tag reads, creation and SQLite writes are real.
    const deliver = vi.spyOn(repo, "deliverWakeForSuccessor").mockImplementation(async (id) => {
      expect(id).toBe(wake.qitemId);
      await Promise.resolve();
      db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run(JSON.stringify(currentScope), row.qitemId);
      repo.recordNudgeAttempt(wake.qitemId, "ok");
    });
    try {
      const first = await runSweep();
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(listedScope, "the candidate was listed before the awaited scope update").toEqual(beforeScope);
      expect(repo.getById(row.qitemId)!.tags).toEqual(currentScope);
      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(1);
      const finding = findings[0]!;
      expect(first.result.findings).toContainEqual(expect.objectContaining({
        kind: "stalled-after-claim", qitemId: row.qitemId, findingQitemId: finding.qitemId, action: "created",
      }));
      expect(finding).toMatchObject({ sourceSession: "sender@r", destinationSession: "worker@r", state: "pending" });
      expect(finding.tags).toEqual(expect.arrayContaining([
        "stuck-sweep-finding", `stuck-sweep:stalled-after-claim:${row.qitemId}`, `recovery-for:${row.qitemId}`,
      ]));
      for (const tag of beforeScope) expect(finding.tags).not.toContain(tag);
      const actualScope = (finding.tags ?? []).filter(tag => /^(project|mission|slice):/.test(tag));
      expect(actualScope).toEqual(currentScope);
    } finally {
      deliver.mockRestore();
      classify.mockRestore();
      listing.mockRestore();
    }
  });

  it("updates the current reason of a retained recovery while preserving its original evidence", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep();
    const prior = (await findingsFor(row.qitemId))[0]!;
    expect(prior.body).toContain("STUCK SWEEP FINDING (stalled-after-claim)");
    makeOverdue(row.qitemId);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed work" });
    const result = await runSweep();
    expect(result.result.findings).toContainEqual(expect.objectContaining({
      kind: "overdue-claim", findingQitemId: prior.qitemId, action: "refreshed",
    }));
    const current = repo.getById(prior.qitemId)!;
    expect(current.summary).toMatch(new RegExp(`^Checked on ${row.qitemId}: it was picked up and is past its close-by time \\(\\d+ minutes?\\)$`));
    expect(current.body).toMatch(/^STUCK SWEEP FINDING \(overdue-claim\)/);
    expect(current.body).toContain(`--- Original finding (historical) ---\n${prior.body}`);
    await runSweep();
    expect(repo.getById(prior.qitemId)!.body).toBe(current.body);
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it.each(["unreadable", "empty"])("preserves a finding with %s title history and continues the sweep", async historyState => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep();
    const prior = (await findingsFor(row.qitemId))[0]!;
    makeOverdue(row.qitemId);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed work" });
    const other = await mkRow("another-worker@r");
    repo.claim({ qitemId: other.qitemId, destinationSession: "another-worker@r" });
    ageClaim(other.qitemId, 60);
    const read = repo.transitionLog.listForQitem.bind(repo.transitionLog);
    const history = vi.spyOn(repo.transitionLog, "listForQitem").mockImplementation(id => {
      if (id !== prior.qitemId) return read(id);
      if (historyState === "unreadable") throw new Error("title history unavailable");
      return [];
    });
    const log = vi.fn();
    let result: Awaited<ReturnType<typeof runSweep>>;
    try { result = await runSweep({ log }); } finally { history.mockRestore(); }
    expect(result!.result.outcome).not.toBe("failed");
    expect(repo.getById(prior.qitemId)).toMatchObject({ summary: prior.summary, body: prior.body });
    expect(await findingsFor(other.qitemId)).toHaveLength(1);
    if (historyState === "unreadable") expect(log).toHaveBeenCalledWith(expect.stringContaining("title history unavailable"));
    await runSweep(); // A healthy later pass can refresh the same untouched finding.
    expect(repo.getById(prior.qitemId)!.body).toMatch(/^STUCK SWEEP FINDING \(overdue-claim\)/);
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it.each(["usage receipt", "other daemon note", "owner claim", "owner note", "owner tag"])(
    "refreshes only unhandled findings after actual usage bookkeeping: %s", async handling => {
      const row = await mkRow();
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      ageClaim(row.qitemId, 60);
      await runSweep();
      const prior = (await findingsFor(row.qitemId))[0]!;
      repo.recordNudgeAttempt(prior.qitemId, "verified", { asOf: new Date().toISOString(),
        resetsAt: new Date(Date.now() + 60_000).toISOString(), sessionName: prior.destinationSession });
      if (handling === "other daemon note") repo.transitionLog.append({ qitemId: prior.qitemId, state: prior.state,
        actorSession: "daemon@system", transitionNote: "wake reached owner; preserve this finding" });
      if (handling === "owner claim") repo.claim({ qitemId: prior.qitemId, destinationSession: prior.destinationSession });
      if (handling === "owner note") await repo.update({ qitemId: prior.qitemId, actorSession: prior.sourceSession,
        transitionNote: "I am handling this finding" });
      if (handling === "owner tag") repo.addTags({ qitemId: prior.qitemId, actorSession: prior.sourceSession,
        tags: ["owner-handled"] });
      makeOverdue(row.qitemId);
      await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed work" });
      await runSweep();
      const current = repo.getById(prior.qitemId)!;
      if (handling === "usage receipt") {
        expect(current.summary).toContain("past its close-by time");
        expect(current.body).toMatch(/^STUCK SWEEP FINDING \(overdue-claim\)/);
        expect(current.body).toContain(`--- Original finding (historical) ---\n${prior.body}`);
      } else expect(current).toMatchObject({ summary: prior.summary, body: prior.body });
    });

  it("recognizes a finding an earlier version titled \"Stuck sweep: <kind> on <id>\", and rewrites it in place, not again", async () => {
    for (const keepKindLine of [true, false]) {
      const row = await mkRow();
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      ageClaim(row.qitemId, 60);
      await runSweep();
      const prior = (await findingsFor(row.qitemId))[0]!;
      // As an earlier version left it on a running install: the old title, and its evidence with or without the kind line.
      const oldBody = keepKindLine ? prior.body : prior.body.replace(/^STUCK SWEEP FINDING \(stalled-after-claim\)\n/, "");
      db.prepare("UPDATE queue_items SET summary = ?, body = ? WHERE qitem_id = ?")
        .run(`Stuck sweep: stalled-after-claim on ${row.qitemId} (60 min)`, oldBody, prior.qitemId);
      makeOverdue(row.qitemId);
      await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed work" });
      const result = await runSweep();
      expect(result.result.findings).toContainEqual(expect.objectContaining({ kind: "overdue-claim", findingQitemId: prior.qitemId, action: "refreshed" }));
      const current = repo.getById(prior.qitemId)!;
      expect(current.summary, String(keepKindLine)).toMatch(new RegExp(`^Checked on ${row.qitemId}: it was picked up and is past its close-by time`));
      expect(current.body).toMatch(/^STUCK SWEEP FINDING \(overdue-claim\)/);
      expect(await findingsFor(row.qitemId)).toHaveLength(1);
    }
  });

  it("does not rewrite a recovery presenting an unrelated finding kind", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep();
    const prior = (await findingsFor(row.qitemId))[0]!;
    // The kind a finding presents is its body's first line; its title follows it.
    const otherSummary = `Checked on ${row.qitemId}: its owner couldn't be woken (60 minutes)`;
    const otherBody = prior.body.replace("STUCK SWEEP FINDING (stalled-after-claim)", "STUCK SWEEP FINDING (undelivered-wake)");
    db.prepare("UPDATE queue_items SET summary = ?, body = ? WHERE qitem_id = ?").run(otherSummary, otherBody, prior.qitemId);
    makeOverdue(row.qitemId);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed work" });
    await runSweep();
    expect(repo.getById(prior.qitemId)).toMatchObject({ summary: otherSummary, body: otherBody });
  });

  it.each(["custom", "current prefix", "legacy prefix"])("leaves a finding retitled with --summary alone when its kind changes: %s", async titleKind => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep();
    const prior = (await findingsFor(row.qitemId))[0]!;
    // `rig queue update <finding> --summary "…"`: the title is its author's now, not the sweep's.
    const summary = titleKind === "custom" ? "Waiting on the build host; worker@r has it"
      : titleKind === "current prefix" ? `Checked on ${row.qitemId}: worker will resume after lunch`
        : `Stuck sweep: stalled-after-claim on ${row.qitemId} worker will resume after lunch`;
    await repo.update({ qitemId: prior.qitemId, actorSession: row.sourceSession, summary });
    const retitled = repo.getById(prior.qitemId)!;
    expect(retitled.summary).toBe(summary);
    makeOverdue(row.qitemId);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", transitionNote: "resumed work" });
    const result = await runSweep();
    expect(result.result.findings).toContainEqual(expect.objectContaining({ kind: "overdue-claim", findingQitemId: prior.qitemId, action: "refreshed" }));
    expect(repo.getById(prior.qitemId)).toMatchObject({ summary: retitled.summary, body: retitled.body });
  });

  it("#2278 keeps a local human decision on the attention surface without a false failed-wake finding", async () => {
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("kernel");
    rigs.addNode(rig.id, "operator.agent", { runtime: "terminal" });
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "human@kernel", body: "Decide", summary: "Decision", evidenceRef: "decision.md", humanIntent: "decision" });
    setNudgeResult(row.qitemId, "unroutable: 'human@kernel' has no terminal transport on this daemon and names no registered human", new Date(Date.now() - 10 * 60_000));
    expect(repo.classifyDestinationOf("human@kernel").class).toBe("unroutable");
    ageCreated(row.qitemId, 90);
    expect(repo.listAttention().some(item => item.qitemId === row.qitemId)).toBe(true);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toEqual([]);
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).toContain("local attention feed");
  });

  it("#2278 closes a prior failed-wake finding when the same decision is locally held", async () => {
    const rigs = new RigRepository(db);
    const rig = rigs.createRig("kernel");
    rigs.addNode(rig.id, "operator.agent", { runtime: "terminal" });
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "human@kernel", body: "Decide", summary: "Decision", evidenceRef: "decision.md", humanIntent: "decision" });
    setNudgeResult(row.qitemId, "unroutable: no transport", new Date(Date.now() - 10 * 60_000));
    ageCreated(row.qitemId, 90);
    const local = vi.spyOn(repo, "isLocalHumanDecisionWithoutGateway").mockReturnValue(false);
    await runSweep();
    const prior = (await findingsFor(row.qitemId)).find(item => item.state === "pending");
    expect(prior).toBeDefined();
    local.mockRestore();
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).toContain("local attention feed");
    await runSweep();
    expect(repo.getById(prior!.qitemId)?.state).toBe("done");
    expect(repo.getById(row.qitemId)?.state).toBe("pending");
  });

  it("#2278 does not suppress ordinary failures, external addresses, or an unreadable registry", async () => {
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "human@kernel", body: "Decide", summary: "Decision", evidenceRef: "decision.md", humanIntent: "decision" });
    vi.spyOn(repo, "classifyDestinationOf").mockReturnValue({ class: "unroutable", teaching: "no transport" });
    const candidate = { ...row, lastNudgeResult: "unroutable: no transport" };
    expect(repo.isLocalHumanDecisionWithoutGateway(candidate)).toBe(true);
    expect(repo.isLocalHumanDecisionWithoutGateway({ ...candidate, lastNudgeResult: "failed: connection reset" })).toBe(false);
    expect(repo.isLocalHumanDecisionWithoutGateway({ ...candidate, destinationSession: "person@external" })).toBe(false);
    expect(repo.isLocalHumanDecisionWithoutGateway({ ...candidate, humanIntent: "update" })).toBe(false);
    const broken = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: false, error: "unreadable" }) });
    expect(broken.isLocalHumanDecisionWithoutGateway(candidate)).toBe(false);
    const empty = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: false, error: "none", noHumans: true }) });
    vi.spyOn(empty, "classifyDestinationOf").mockReturnValue({ class: "unroutable", teaching: "no transport" });
    expect(empty.isLocalHumanDecisionWithoutGateway(candidate)).toBe(true);
    const registered = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [{} as HumanFragment] }) });
    expect(registered.isLocalHumanDecisionWithoutGateway(candidate)).toBe(false);
  });

  it("falls back to the source on an unknown_destination_rig refusal without stopping unrelated findings", async () => {
    // A historic row addressed to a rig that has since gone: admitted when it was created, refused now.
    let rigGone = false;
    repo = new QueueRepository(db, bus, {
      validateRig: (destination) => !(rigGone && destination === "legacy-worker"),
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
    });
    const orphan = await mkRow("legacy-worker");
    const valid = await mkRow("worker@r");
    ageCreated(orphan.qitemId, 130);
    ageCreated(valid.qitemId, 120);
    rigGone = true;

    const { status, result } = await runSweep();
    // The later, unrelated row is still recovered.
    const created = await findingsFor(valid.qitemId);
    expect(created).toEqual([expect.objectContaining({ destinationSession: "worker@r", state: "pending" })]);
    expect(result.findings).toContainEqual(expect.objectContaining({ qitemId: valid.qitemId, action: "created" }));
    expect(result.outcome).toBe("findings");
    expect(status.snapshot()).toMatchObject({ lastOutcome: "findings", consecutiveFailures: 0, findingsRouted: 2 });
    expect(await findingsFor(orphan.qitemId)).toEqual([expect.objectContaining({ destinationSession: "sender@r", state: "pending" })]);
    // The orphan row itself is left as it was.
    expect(repo.getById(orphan.qitemId)).toMatchObject({ state: "pending", destinationSession: "legacy-worker" });

    // The next pass refreshes both findings rather than duplicating them.
    const again = (await runSweep()).result;
    expect(again.outcome).toBe("findings");
    expect(await findingsFor(valid.qitemId)).toEqual([expect.objectContaining({ qitemId: created[0]!.qitemId })]);
    expect(again.findings).toHaveLength(2);
    expect(again.findings).toContainEqual(expect.objectContaining({ qitemId: valid.qitemId, action: "refreshed" }));
  });

  it("OVERDUE HALF: a claimed-never-closed row past closure_required_at yields exactly one finding row to the claimant, evidence inline", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    const { result } = await runSweep();
    expect(result.outcome).toBe("findings");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    const f = findings[0]!;
    expect(f.destinationSession).toBe("worker@r"); // the seat holding the stuck obligation
    expect(f.body).toContain(row.qitemId); // row id
    expect(f.body).toMatch(/overdue|claimed/i);
    expect(f.body).toMatch(/\d+\s*min/i); // age
  });

  it("OVERDUE EVENT: standing sweep emits qitem.closure_overdue on first observation, deduplicates on subsequent sweeps, and re-emits on re-claim", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);

    const emitted: Array<{ type: string; [k: string]: unknown }> = [];
    bus.subscribe((e) => emitted.push(e));

    // First sweep emits qitem.closure_overdue and records transition note
    await runSweep();
    const overdueEvents1 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents1).toHaveLength(1);
    expect(overdueEvents1[0]).toMatchObject({
      type: "qitem.closure_overdue",
      qitemId: row.qitemId,
      destinationSession: "worker@r",
    });

    const transitions1 = db.prepare(
      "SELECT * FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'",
    ).all(row.qitemId);
    expect(transitions1).toHaveLength(1);

    // Second sweep deduplicates: no duplicate event or transition note
    await runSweep();
    const overdueEvents2 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents2).toHaveLength(1);
    const transitions2 = db.prepare(
      "SELECT * FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'",
    ).all(row.qitemId);
    expect(transitions2).toHaveLength(1);

    // Unclaim and re-claim: new claim episode allows a new closure_overdue when past deadline again
    repo.unclaim(row.qitemId, "worker@r", "reassign");
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);

    await runSweep();
    const overdueEvents3 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents3).toHaveLength(2);
    expect(overdueEvents3[1]).toMatchObject({
      type: "qitem.closure_overdue",
      qitemId: row.qitemId,
      destinationSession: "worker@r",
    });

    // If the transition is archived into queue_transitions_archive, deduplication still holds
    db.prepare(`
      INSERT INTO queue_transitions_archive (
        transition_id, qitem_id, ts, state, transition_note,
        actor_session, closure_reason, closure_target, archived_at
      )
      SELECT transition_id, qitem_id, ts, state, transition_note,
             actor_session, closure_reason, closure_target, ?
        FROM queue_transitions WHERE qitem_id = ?
    `).run(new Date().toISOString(), row.qitemId);
    db.prepare("DELETE FROM queue_transitions WHERE qitem_id = ? AND transition_note = 'closure-overdue'").run(row.qitemId);

    await runSweep();
    const overdueEvents4 = emitted.filter((e) => e.type === "qitem.closure_overdue");
    expect(overdueEvents4).toHaveLength(2);
  });

  it("OVERDUE FINDING LAST TRANSITION: shows claimant's last transition, skipping daemon closure-overdue note", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      transitionNote: "investigating edge case",
    });
    makeOverdue(row.qitemId);

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain("last transition: investigating edge case at");
    expect(findings[0]!.body).not.toContain("last transition: closure-overdue");
  });

  it("OVERDUE SWEEP ERROR RESILIENCE: recordClosureOverdue write failure does not crash sweep or drop findings", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);

    const logLines: string[] = [];
    const origRecord = repo.recordClosureOverdue.bind(repo);
    repo.recordClosureOverdue = () => {
      throw new Error("SQLITE_BUSY: database is locked");
    };

    try {
      const { result } = await runSweep({ log: (msg: string) => logLines.push(msg) });
      expect(result.outcome).toBe("findings");
      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(1);
      expect(logLines.some((l) => l.includes("failed to record closure-overdue") && l.includes("SQLITE_BUSY"))).toBe(true);
    } finally {
      repo.recordClosureOverdue = origRecord;
    }
  });

  it("S04 PICKUP SEAM: stalled-after-claim routes one finding to the claimant and later motion auto-closes it", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    expect(repo.getById(row.qitemId)!.pickup?.state).toBe("stalled-after-claim");

    const first = await runSweep();
    expect(first.result.findings).toContainEqual(expect.objectContaining({
      kind: "stalled-after-claim",
      qitemId: row.qitemId,
      action: "created",
    }));
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.destinationSession).toBe("worker@r");

    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      transitionNote: "resumed work",
    });
    // A fresh ladder marker on the row must not keep this finding open: this condition
    // never went through ladder suppression, so a marker is not the reason it is gone.
    const mod = await sweepMod();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    expect(repo.getById(row.qitemId)!.pickup?.state).toBe("working");
    const second = await runSweep();
    expect(second.result.findings).toContainEqual(expect.objectContaining({
      kind: "stalled-after-claim",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
  });

  // A dead owner with no delegates_to edge: the orchestrator resolves to nobody and the owner's session is gone. The
  // ladder covers handed-off batons only, so a finding addressed to the dead seat would reach nobody.
  function seedMissingSession(session: string): void {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-dead', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-dead', 'rig-dead', 'worker', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-dead', 'node-dead', ?, 'running', '2026-07-02 12:00:00')").run(session);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-dead', 'node-dead', 'tmux', ?, '%1')").run(session);
    // The reconciler found the tmux session gone, against this session and binding.
    new SeatIdentityStore(db).upsert({
      nodeId: "node-dead", verdict: "pane_missing", evidenceSource: "tmux_session", reason: "session_missing",
      evidence: { registeredPane: "%1", observedPid: null, observedCommand: null, matchedLayer: null },
      sessionName: session, observedAt: "2026-07-02T12:00:00.000Z",
    });
  }

  it("a stalled claim whose claimant's session is confirmed missing goes to the row's creator, and says why", async () => {
    seedMissingSession("worker@r");
    expect(nodeSessionConfirmedMissing(db, "node-dead")).toBe(true);
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ resolveOperatorSeat: () => null });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("sender@r");
    expect(finding!.body).toContain("worker@r is confirmed missing (session_missing), so this finding goes to sender@r, the row's creator");
  });

  it("a retained exited pane sends its finding to the existing live recovery floor and preserves the original work", async () => {
    seedMissingSession("worker@r");
    const store = new SeatIdentityStore(db);
    store.upsert({ ...store.getForNode("node-dead")!, evidenceSource: "pane_process", reason: "pane_exited" as never });
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId,60);
    await runSweep({ resolveOperatorSeat: () => "operator@kernel" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("operator@kernel");
    expect(repo.getById(row.qitemId)).toMatchObject({ qitemId:row.qitemId, body:"work", destinationSession:"worker@r", state:"in-progress" });
    expect(finding!.body).toContain("pane_exited");
  });

  it("with an operator seat set, a dead claimant's finding goes there, as the ladder's floor does", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ sessionConfirmedMissing: (s: string) => s === "worker@r", resolveOperatorSeat: () => "operator-admin@kernel" });
    expect((await findingsFor(row.qitemId))[0]!.destinationSession).toBe("operator-admin@kernel");
  });

  // workspace.operator_seat_name is the person approvals reach; agents.operator_session is the operator agent. Recovery
  // reaches the agent when one is configured, without repointing the setting approvals use.
  it("an operator agent, when configured, takes a dead claimant's finding before the operator seat", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ sessionConfirmedMissing: (s: string) => s === "worker@r",
      resolveRecoveryAgentSeat: () => "operator-admin@kernel", resolveOperatorSeat: () => "approver@r" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("operator-admin@kernel");
    expect(finding!.body).toContain("so this finding goes to operator-admin@kernel, the operator agent (agents.operator_session)");
  });

  it("an operator agent whose own session is confirmed missing is passed over for the operator seat", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ sessionConfirmedMissing: (s: string) => s === "worker@r" || s === "operator-admin@kernel",
      resolveRecoveryAgentSeat: () => "operator-admin@kernel", resolveOperatorSeat: () => "approver@r" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("approver@r");
    expect(finding!.body).toContain("so this finding goes to approver@r, the operator seat (workspace.operator_seat_name)");
  });

  it.each([
    ["operator-admin@kernel", "operator-admin@kernel"],
    ["  operator-admin@kernel  ", "operator-admin@kernel"],
    ["", null],
    ["human-person@external", null],
    ["human@kernel", null],
    ["not a session", null],
  ])("the operator agent setting %j resolves to %j", async (value, expected) => {
    const prior = process.env.OPENRIG_AGENTS_OPERATOR_SESSION;
    process.env.OPENRIG_AGENTS_OPERATOR_SESSION = value;
    try {
      const { resolveRecoveryAgentSeat } = await import("../src/domain/queue-owner.js");
      expect(resolveRecoveryAgentSeat()).toBe(expected);
    } finally {
      if (prior === undefined) delete process.env.OPENRIG_AGENTS_OPERATOR_SESSION;
      else process.env.OPENRIG_AGENTS_OPERATOR_SESSION = prior;
    }
  });

  it("an undelivered wake to a dead destination with no orchestrator goes to the row's creator", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep({ sessionConfirmedMissing: (s: string) => s === "worker@r", resolveOperatorSeat: () => null });
    expect((await findingsFor(row.qitemId))[0]!.destinationSession).toBe("sender@r");
  });

  // #2151: a row created before its seat's pane was bound records an unroutable wake. Once the binding exists, the sweep
  // sends that wake instead of reporting it.
  it("re-sends a wake recorded unroutable once the seat's terminal binding exists, and raises no finding for it", async () => {
    // Real topology, so the repository's pre-topology transport shortcut doesn't apply.
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('late-node','fixture-rig','late','codex','none')").run();
    const sent: string[] = [];
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (destination) => { sent.push(destination); return { ok: true, verified: true }; } },
    });
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "late@r", body: "work" });
    expect(row.lastNudgeResult).toMatch(/^unroutable:/);
    expect(sent).toEqual([]);
    // The seat's pane comes up: its tmux binding is written.
    db.prepare("INSERT INTO bindings(id,node_id,tmux_session) VALUES ('late-binding','late-node','late@r')").run();
    await runSweep();
    expect(sent).toEqual(["late@r"]);
    expect(repo.getById(row.qitemId)!.lastNudgeResult).not.toMatch(/^unroutable:/);
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  // The repository records the prefix in lowercase and its undelivered listing matches it exactly; the sweep's retry
  // matches it the same way, so a listed row whose result only resembles it is not taken for an unbound pane and re-sent.
  it("does not re-send a wake whose result only matches 'unroutable:' ignoring case", async () => {
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('late-node','fixture-rig','late','codex','none')").run();
    const sent: string[] = [];
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (destination) => { sent.push(destination); return { ok: true, verified: true }; } },
    });
    const row = await repo.create({ sourceSession: "sender@r", destinationSession: "late@r", body: "work" });
    expect(row.lastNudgeResult).toMatch(/^unroutable:/);
    const failedAt = new Date(Date.now() - 10 * 60_000);
    setNudgeResult(row.qitemId, "Unroutable: no pane yet", failedAt);
    // Offer the row to the sweep as undelivered, whatever the listing's own prefix filter says.
    vi.spyOn(repo, "undeliveredCandidateIds").mockResolvedValue([row.qitemId]);
    vi.spyOn(repo, "findUndelivered").mockImplementation(((opts?: { qitemId?: string }) =>
      !opts?.qitemId || opts.qitemId === row.qitemId ? [repo.getById(row.qitemId)!] : []) as typeof repo.findUndelivered);
    db.prepare("INSERT INTO bindings(id,node_id,tmux_session) VALUES ('late-binding','late-node','late@r')").run();
    // The row's finding goes to the orchestrator, so only a wake retry could reach the seat.
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(sent).not.toContain("late@r");
    expect(repo.getById(row.qitemId)!.lastNudgeResult).toBe("Unroutable: no pane yet");
    expect(repo.getById(row.qitemId)!.lastNudgeAttempt).toBe(failedAt.toISOString());
  });

  // With the durable wake intents in place (the production path), the re-send goes through the row's own intent: it's
  // claimed and settled, so a later startup drain doesn't wake the seat a second time.
  async function lateSeatWithOutbox(extra: Partial<ConstructorParameters<typeof QueueRepository>[2]> = {}) {
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('late-node','fixture-rig','late','codex','none')").run();
    const sent: string[] = [];
    repo = new QueueRepository(db, new EventBus(db), {
      ...extra,
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (destination) => { sent.push(destination); return { ok: true, verified: true }; } },
    });
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    const created = await repo.create({ sourceSession: "sender@r", destinationSession: "late@r", body: "work" });
    // With an outbox, the create's wake runs after its commit: read the row back once that wake has settled.
    await vi.waitFor(() => expect(outbox.getById(`wake-intent-${created.qitemId}`)?.deliveryState).not.toMatch(/^(pending|sending)$/));
    const row = repo.getById(created.qitemId)!;
    expect(row.lastNudgeResult).toMatch(/^unroutable:/);
    expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("failed");
    expect(sent).toEqual([]);
    db.prepare("INSERT INTO bindings(id,node_id,tmux_session) VALUES ('late-binding','late-node','late@r')").run();
    return { sent, outbox, row };
  }

  // #2789: the seat needn't wait for the sweep's next tick. Seen running or idle once bound, it gets the wake at once,
  // through the same intent, and the sweep after it has nothing left to send or report.
  it("re-sends a wake recorded unroutable as soon as its bound seat is seen idle, leaving the sweep nothing to do", async () => {
    const { sent, outbox, row } = await lateSeatWithOutbox();
    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toEqual(["late@r"]);
    expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("delivered");
    expect(repo.getById(row.qitemId)!.lastNudgeResult).not.toMatch(/^unroutable:/);
    await runSweep();
    await repo.drainPendingWakeIntents();
    expect(sent).toEqual(["late@r"]);
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("doesn't re-send an unroutable wake while the seat waits at a prompt, or for another seat's activity", async () => {
    const { sent, row } = await lateSeatWithOutbox();
    await repo.retryUnroutableWakesOnReachable("late@r", "needs_input");
    await repo.retryUnroutableWakesOnReachable("sender@r", "idle");
    expect(sent).toEqual([]);
    expect(repo.getById(row.qitemId)!.lastNudgeResult).toMatch(/^unroutable:/);
  });

  it("doesn't re-send an unroutable wake while the seat's compaction restore is still owed", async () => {
    let restoreOwed = true;
    const { sent } = await lateSeatWithOutbox({ hasPendingPostCompactStage: (session: string) => restoreOwed && session === "late@r" });
    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toEqual([]);
    restoreOwed = false;
    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toEqual(["late@r"]);
  });

  it("re-sends an un-parked row's blocker wake recorded unroutable, not its already delivered own wake", async () => {
    const { sent, outbox, row } = await lateSeatWithOutbox();
    await repo.retryUnroutableWakesOnReachable("late@r", "idle"); // the row's own wake lands
    expect(sent).toEqual(["late@r"]);
    // The seat goes away; the row is parked on a blocker, which then closes and un-parks it while the seat is unbound.
    db.prepare("DELETE FROM bindings WHERE id = 'late-binding'").run();
    const blocker = await repo.create({ sourceSession: "sender@r", destinationSession: "sender@r", body: "blocker" });
    repo.update({ qitemId: row.qitemId, actorSession: "late@r", state: "blocked", blockedOn: blocker.qitemId });
    repo.claim({ qitemId: blocker.qitemId, destinationSession: "sender@r" });
    repo.update({ qitemId: blocker.qitemId, actorSession: "sender@r", state: "done", closureReason: "no-follow-on" });
    expect(repo.getById(row.qitemId)!.state).toBe("pending");
    const blockerWake = () => db.prepare("SELECT outbox_id, delivery_state FROM outbox_entries WHERE audit_pointer = ? AND outbox_id LIKE 'wake-intent-blocker-%'")
      .get(row.qitemId) as { outbox_id: string; delivery_state: string } | undefined;
    await vi.waitFor(() => expect(blockerWake()?.delivery_state).toBe("failed"));
    expect(repo.getById(row.qitemId)!.lastNudgeResult).toMatch(/^unroutable:/);

    db.prepare("INSERT INTO bindings(id,node_id,tmux_session) VALUES ('late-binding','late-node','late@r')").run();
    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toEqual(["late@r", "late@r"]);
    expect(blockerWake()!.delivery_state).toBe("delivered");
    expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("delivered");
  });

  it("sends related rows' wakes once per pass when the seat refuses, and a later pass still delivers them", async () => {
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('late-node','fixture-rig','late','codex','none')").run();
    const sent: string[] = [];
    let atPrompt = true;
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (_destination, text) => { sent.push(text);
        return atPrompt ? { ok: false, sent: false, reason: "target_needs_input" } : { ok: true, verified: true }; } },
    });
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    // A returned result and its resume: both created before the seat is bound, their wakes correlated.
    const rows = [];
    for (const body of ["result", "resume"]) {
      const created = await repo.create({ sourceSession: "sender@r", destinationSession: "late@r", body });
      await vi.waitFor(() => expect(outbox.getById(`wake-intent-${created.qitemId}`)?.deliveryState).toBe("failed"));
      db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = ?").run(JSON.stringify(["queue:return:common"]), `wake-intent-${created.qitemId}`);
      rows.push(created);
    }
    db.prepare("INSERT INTO bindings(id,node_id,tmux_session) VALUES ('late-binding','late-node','late@r')").run();

    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toHaveLength(1); // one combined send, refused at the prompt, and not sent again for the second row
    for (const row of rows) expect(repo.getById(row.qitemId)!.lastNudgeResult).toBe("failed:target_needs_input");

    atPrompt = false;
    await repo.retryPromptWakesOnClear("late@r", "needs_input");
    await repo.retryPromptWakesOnClear("late@r", "idle");
    expect(sent).toHaveLength(2);
    for (const row of rows) expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("delivered");
  });

  // A correlated peer is claimed only if it qualifies for this retry itself: one that may already have been written,
  // or whose wake failed for another reason, isn't sent with the row that does.
  async function correlatedLateRows() {
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('late-node','fixture-rig','late','codex','none')").run();
    const sent: string[] = [];
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (_destination, text) => { sent.push(text); return { ok: true, verified: true }; } },
    });
    const outbox = new OutboxHandler(db);
    repo.attachOutbox(outbox);
    const [failed, peer] = [await repo.create({ sourceSession: "sender@r", destinationSession: "late@r", body: "result" }),
      await repo.create({ sourceSession: "sender@r", destinationSession: "late@r", body: "resume" })];
    for (const row of [failed, peer]) {
      await vi.waitFor(() => expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("failed"));
      db.prepare("UPDATE outbox_entries SET tags = ? WHERE outbox_id = ?").run(JSON.stringify(["queue:return:common"]), `wake-intent-${row.qitemId}`);
    }
    db.prepare("INSERT INTO bindings(id,node_id,tmux_session) VALUES ('late-binding','late-node','late@r')").run();
    return { sent, outbox, failed, peer };
  }

  it("doesn't replay a correlated peer that may already have been written, sending only the failed row's wake", async () => {
    const { sent, outbox, failed, peer } = await correlatedLateRows();
    db.prepare("UPDATE outbox_entries SET delivery_state = 'indeterminate' WHERE outbox_id = ?").run(`wake-intent-${peer.qitemId}`);
    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(failed.qitemId);
    expect(sent[0]).not.toContain(peer.qitemId);
    expect(outbox.getById(`wake-intent-${failed.qitemId}`)?.deliveryState).toBe("delivered");
    expect(outbox.getById(`wake-intent-${peer.qitemId}`)?.deliveryState).toBe("indeterminate");
  });

  it("doesn't send a correlated peer whose wake failed for another reason with the row this retry re-sends", async () => {
    const { sent, outbox, failed, peer } = await correlatedLateRows();
    // The peer's wake was refused at a prompt: the prompt-clear retry's to re-send, not this one's.
    db.prepare("UPDATE queue_items SET last_nudge_result = 'failed:target_needs_input' WHERE qitem_id = ?").run(peer.qitemId);
    await repo.retryUnroutableWakesOnReachable("late@r", "idle");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(failed.qitemId);
    expect(sent[0]).not.toContain(peer.qitemId);
    expect(outbox.getById(`wake-intent-${failed.qitemId}`)?.deliveryState).toBe("delivered");
    expect(outbox.getById(`wake-intent-${peer.qitemId}`)?.deliveryState).toBe("failed");
  });

  it("re-sends through the row's wake intent: the intent reads delivered, and a later drain sends nothing", async () => {
    const { sent, outbox, row } = await lateSeatWithOutbox();
    await runSweep();
    expect(sent).toEqual(["late@r"]);
    expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("delivered");
    expect(repo.getById(row.qitemId)!.lastNudgeResult).not.toMatch(/^unroutable:/);
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
    await repo.drainPendingWakeIntents();
    expect(sent).toEqual(["late@r"]);
  });

  // The row still raises the sweep's finding here; it goes to the orchestrator, so only the row's own wake could reach the seat.
  it.each(["sending", "delivered"])("doesn't send again when the row's wake intent is already %s", async (state) => {
    const { sent, outbox, row } = await lateSeatWithOutbox();
    db.prepare("UPDATE outbox_entries SET delivery_state = ? WHERE outbox_id = ?").run(state, `wake-intent-${row.qitemId}`);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(sent).not.toContain("late@r");
    expect(outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe(state);
    expect(repo.getById(row.qitemId)!.lastNudgeAttempt).toBe(row.lastNudgeAttempt);
  });

  // With no live recovery seat, the finding goes to the registered person, as a compaction recovery notice does (#5110).
  it("a dead seat's own row with no operator agent or seat goes to its person, and its why says no live recovery seat is available", async () => {
    const row = await repo.create({ sourceSession: "worker@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ sessionConfirmedMissing: (s: string) => s === "worker@r", resolveOperatorSeat: () => null, resolvePerson: () => "human@kernel" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("human@kernel");
    expect(finding!.body).toContain("worker@r is confirmed missing (session_missing) and no live recovery seat is available");
    expect(finding!.body).toContain("so this finding goes to the registered person, human@kernel");
  });

  // With no person that resolves either, the finding is still created (it's owed work) to the missing session, and says so.
  it("a dead seat's own row with no operator agent, seat or person stays with it, and says why", async () => {
    const row = await repo.create({ sourceSession: "worker@r", destinationSession: "worker@r", body: "work" });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ sessionConfirmedMissing: (s: string) => s === "worker@r", resolveOperatorSeat: () => null,
      resolvePerson: () => { throw new Error("no person is registered"); } });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("worker@r");
    expect(finding!.body).toContain("worker@r is confirmed missing (session_missing) and no live recovery seat is available");
    expect(finding!.body).toContain("and the registered person couldn't be resolved (no person is registered), so this finding stays addressed to it");
  });

  it("when the operator agent, the operator seat, the creator and the person are all unavailable, the finding stays and says so", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 60);
    const dead = new Set(["worker@r", "operator-admin@kernel", "approver@r", "sender@r"]);
    await runSweep({ sessionConfirmedMissing: (s: string) => dead.has(s),
      resolveRecoveryAgentSeat: () => "operator-admin@kernel", resolveOperatorSeat: () => "approver@r",
      resolvePerson: () => { throw new Error("no person is registered"); } });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("worker@r");
    expect(finding!.body).toContain("no live recovery seat is available");
  });

  // A hosted member (no terminal, not a person) can't be woken, so its finding addressed to it would reach nobody.
  // Real topology: rig r with one bound seat, lead@r, that hands grok@r (no node) its work.
  function seedLeadSeat(): void {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-r', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-lead', 'rig-r', 'lead', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-lead', 'node-lead', 'lead@r', 'running', '2026-07-02 12:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-lead', 'node-lead', 'tmux', 'lead@r', '%1')").run();
    expect(repo.classifyDestinationOf("lead@r").class).toBe("pane-bound");
  }
  async function mkUnroutableRow(): Promise<QueueItem> {
    seedLeadSeat();
    const row = await repo.create({ sourceSession: "lead@r", destinationSession: "grok@r", body: "work" });
    const recorded = repo.classifyDestinationOf("grok@r");
    expect(recorded.class).toBe("unroutable");
    if (recorded.class === "unroutable") setNudgeResult(row.qitemId, recorded.teaching, new Date());
    return row;
  }

  // A bound terminal seat (a shell or a TUI, not an agent): the queue wake types nothing into it and nothing there can
  // claim work, so its finding goes where an unroutable address's does, never to the seat itself.
  it("work for a terminal seat is told to the person, not the seat, and says why", async () => {
    seedLeadSeat();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-log', 'rig-r', 'logger', 'terminal', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-log', 'node-log', 'logger@r', 'running', '2026-07-02 12:00:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-log', 'node-log', 'tmux', 'logger@r', '%2')").run();
    expect(repo.classifyDestinationOf("logger@r").class).toBe("pane-bound");
    const row = await repo.create({ sourceSession: "lead@r", destinationSession: "logger@r", body: "work" });
    setNudgeResult(row.qitemId, "failed:terminal-seat: 'logger@r' is a terminal seat (runtime: terminal), not an agent, so no wake was typed into it", new Date());
    await runSweep({ resolveOperatorSeat: () => "person@external", resolveRecoveryAgentSeat: () => "operator-admin@kernel" });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.destinationSession).toBe("person@external");
    expect(findings[0]!.body).toContain("logger@r is a terminal seat; nothing there can claim this work, and no wake is typed into it. Route the work to an agent seat. This finding goes to person@external");
  });

  // The creator is a terminal seat too, so it can't take the finding either; with no person or operator agent, it stays.
  it("work for a terminal seat with no person, agent creator or operator agent keeps its finding, and says why", async () => {
    seedLeadSeat();
    for (const [id, name, pane] of [["log", "logger", "%2"], ["mon", "monitor", "%3"]]) {
      db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES (?, 'rig-r', ?, 'terminal', '/tmp')").run(`node-${id}`, name);
      db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES (?, ?, ?, 'running', '2026-07-02 12:00:00')").run(`sess-${id}`, `node-${id}`, `${name}@r`);
      db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES (?, ?, 'tmux', ?, ?)").run(`bind-${id}`, `node-${id}`, `${name}@r`, pane);
    }
    const row = await repo.create({ sourceSession: "monitor@r", destinationSession: "logger@r", body: "work" });
    setNudgeResult(row.qitemId, "failed:terminal-seat: 'logger@r' is a terminal seat (runtime: terminal), not an agent, so no wake was typed into it", new Date());
    await runSweep({ resolveOperatorSeat: () => null, resolveRecoveryAgentSeat: () => null });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.destinationSession).toBe("logger@r");
    expect(findings[0]!.body).toContain("logger@r is a terminal seat; nothing there can claim this work, and no wake is typed into it. Route the work to an agent seat. No person, creator or operator agent that can be reached is available, so this finding stays addressed to it");
  });

  it("work for an address with no wake route (a hosted member) is told to the person, and says why", async () => {
    const row = await mkUnroutableRow();
    await runSweep({ resolveOperatorSeat: () => "person@external", resolveRecoveryAgentSeat: () => "operator-admin@kernel" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("person@external");
    expect(finding!.body).toContain("grok@r has no wake route on this daemon (no terminal, not a person). If it's a hosted member, it sees this work only when it next checks, so ask it to; otherwise fix the address. This finding goes to person@external, the operator seat (workspace.operator_seat_name), a person");

    // Once the member checks in and claims it, the sweep closes the finding itself.
    repo.claim({ qitemId: row.qitemId, destinationSession: "grok@r" });
    await runSweep({ resolveOperatorSeat: () => "person@external" });
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("done");
  });

  it("with no person as the operator seat, the finding for an address with no wake route goes to the row's creator", async () => {
    const row = await mkUnroutableRow();
    await runSweep({ resolveOperatorSeat: () => "approver@r", resolveRecoveryAgentSeat: () => "operator-admin@kernel" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("lead@r");
    expect(finding!.body).toContain("This finding goes to lead@r, the row's creator");
  });

  it("a seat launched after its wake found no route keeps its own finding, and its wake", async () => {
    const row = await mkUnroutableRow();
    // The member was added before it launched; now it has a terminal.
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-grok', 'rig-r', 'grok', 'claude-code', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-grok', 'node-grok', 'grok@r', 'running', '2026-07-02 12:05:00')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-grok', 'node-grok', 'tmux', 'grok@r', '%2')").run();
    expect(repo.classifyDestinationOf("grok@r").class).toBe("pane-bound");
    await runSweep({ resolveOperatorSeat: () => "person@external" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("grok@r");
    expect(finding!.body).not.toContain("has no wake route");
  });

  // A hosted member with a trigger is rung (wake accepted is the trigger's receipt, not pickup). Work it hasn't claimed by
  // the unclaimed age goes to the person, like a member with no trigger; a claimed-and-stalled row keeps its own finding.
  const GROK_WAKE = { webhook: { url_ref: "GROK_WAKE_URL" } };
  const ACCEPTED = "wake-accepted:webhook (GROK_WAKE_URL) answered 202; pickup is the member's claim on this row";
  function rungRepo(): void {
    repo = new QueueRepository(db, bus, { validateRig: () => true, loadHumanRegistry: () => ({ ok: true, entities: [] }),
      hostedWake: (destination) => destination === "grok@r" ? GROK_WAKE : null });
  }

  it("a hosted member rung for work it hasn't claimed by the unclaimed age is told to the person, and says it was rung", async () => {
    rungRepo();
    seedLeadSeat();
    expect(repo.classifyDestinationOf("grok@r").class).toBe("hosted");
    const row = await repo.create({ sourceSession: "lead@r", destinationSession: "grok@r", body: "work" });
    setNudgeResult(row.qitemId, ACCEPTED, new Date());
    ageCreated(row.qitemId, 61);
    await runSweep({ resolveOperatorSeat: () => "person@external" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("person@external");
    expect(finding!.body).toContain(`grok@r is a hosted member. OpenRig rang its trigger (${ACCEPTED}), and it hasn't claimed this work. It sees work only when it checks, so ask it to. This finding goes to person@external`);

    // Once it claims the work, the sweep closes the finding itself; the ring stays recorded beside the claim.
    repo.claim({ qitemId: row.qitemId, destinationSession: "grok@r" });
    await runSweep({ resolveOperatorSeat: () => "person@external" });
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("done");
    expect(repo.getById(row.qitemId)!.lastNudgeResult).toBe(ACCEPTED);
  });

  it("a hosted member that claimed work and stalled keeps its own finding, which rings it", async () => {
    rungRepo();
    seedLeadSeat();
    const row = await repo.create({ sourceSession: "lead@r", destinationSession: "grok@r", body: "work" });
    setNudgeResult(row.qitemId, ACCEPTED, new Date());
    repo.claim({ qitemId: row.qitemId, destinationSession: "grok@r" });
    ageClaim(row.qitemId, 60);
    await runSweep({ resolveOperatorSeat: () => "person@external" });
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.destinationSession).toBe("grok@r");
    expect(finding!.body).not.toContain("OpenRig rang its trigger");
  });

  it("a verdict from before the seat's relaunch, or no verdict, doesn't count as missing", () => {
    expect(nodeSessionConfirmedMissing(db, "node-dead")).toBe(false);
    seedMissingSession("worker@r");
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-new', 'node-dead', 'worker@r', 'running', '2026-07-02 13:00:00')").run();
    expect(nodeSessionConfirmedMissing(db, "node-dead")).toBe(false);
  });

  // A stalled claim's age is the stall's own: minutes since the latest meaningful change, floored as the "why" counts
  // them. The claim time alone would count time spent parked, and rounding would drift a minute from the "why".
  function ageTransitions(qitemId: string, minutesAgo: number[]): void {
    const ids = db.prepare("SELECT transition_id FROM queue_transitions WHERE qitem_id = ? ORDER BY transition_id").all(qitemId) as Array<{ transition_id: number }>;
    expect(ids).toHaveLength(minutesAgo.length);
    ids.forEach(({ transition_id }, i) => db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?")
      .run(new Date(Date.now() - minutesAgo[i]! * 60_000).toISOString(), transition_id));
  }

  it("claimed, parked, resumed, then quiet: the finding's headline and body count minutes since the resume, not since the claim", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "blocked", blockedOn: "external:vendor" } as never);
    await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "in-progress" } as never);
    ageClaim(row.qitemId, 77);
    ageTransitions(row.qitemId, [78, 77, 76, 20]); // created, claimed, parked, resumed
    expect(repo.getById(row.qitemId)!.pickup?.state).toBe("stalled-after-claim");
    await runSweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.summary).toBe(`Checked on ${row.qitemId}: it stalled after it was picked up (20 minutes)`);
    expect(finding!.body).toContain("\nage: 20 min\n");
    expect(finding!.body).toContain("no meaningful queue change for 20 min");
  });

  it("a stall of 30 min 40 s reads 30 min in the headline, the body and the why alike", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    ageClaim(row.qitemId, 30 + 40 / 60);
    await runSweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.summary).toBe(`Checked on ${row.qitemId}: it stalled after it was picked up (30 minutes)`);
    expect(finding!.body).toContain("\nage: 30 min\n");
    expect(finding!.body).toMatch(/why: (claimed|no meaningful queue change for) 30 min/);
  });

  it("UNDELIVERED HALF: a pending row whose nudge failed yields exactly one finding routed to the destination's orchestrator", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    const { result } = await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(result.outcome).toBe("findings");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    // Nobody holds an undelivered obligation — it routes to the owner's orchestrator.
    expect(findings[0]!.destinationSession).toBe("orch@r");
    expect(findings[0]!.body).toContain(row.qitemId);
    expect(findings[0]!.evidenceRef).toBe(`rig queue show ${row.qitemId}`);
  });

  it.each(["human@host", "human-owner@kernel"])("a finding for %s carries real source evidence, stays unroutable, dedupes, and resolves", async (destinationSession) => {
    // Disable the repository's pre-topology transport shortcut. Resolution is
    // real; the injected transport must never receive these unknown addresses.
    db.prepare("INSERT INTO rigs(id,name) VALUES ('fixture-rig','r')").run();
    db.prepare("INSERT INTO nodes(id,rig_id,logical_id,runtime,profile) VALUES ('fixture-node','fixture-rig','worker','codex','none')").run();
    const sent: string[] = [];
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
      transport: { send: async (destination) => { sent.push(destination); return { ok: true, verified: true }; } },
    });
    const source = await mkRow();
    const row = await repo.create({
      sourceSession: "sender@r", destinationSession, body: "An actual work row awaits a decision",
      summary: "Fixture decision", evidenceRef: `rig queue show ${source.qitemId}`,
    });
    expect(row.lastNudgeResult).toMatch(/^unroutable:/);
    const first = await runSweep();
    expect(first.result.outcome).toBe("findings");
    expect(first.status.snapshot()).toMatchObject({ lastOutcome: "findings", lastError: null });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    const finding = findings[0]!;
    expect(finding.evidenceRef).toBe(`rig queue show ${row.qitemId}`);
    expect(repo.getById(finding.evidenceRef!.slice("rig queue show ".length))?.body).toBe(row.body);
    expect(finding.destinationSession).toBe(destinationSession);
    // Its creator can't be reached either, so the finding stays, and says so.
    expect(finding.body).toContain("No person, creator or operator agent that can be reached is available");
    expect(finding.lastNudgeResult).toMatch(/^unroutable:/);
    expect(sent).toEqual([]);

    expect((await runSweep()).result.findings).toContainEqual(expect.objectContaining({ findingQitemId: finding.qitemId, action: "refreshed" }));
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
    await repo.update({ qitemId: row.qitemId, actorSession: row.sourceSession, state: "done", closureReason: "no-follow-on", transitionNote: "fixture resolved" });
    expect((await runSweep()).result.findings).toContainEqual(expect.objectContaining({ findingQitemId: finding.qitemId, action: "closed" }));
    expect(repo.getById(finding.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });

    await expect(repo.create({ sourceSession: "sender@r", destinationSession, body: "Missing evidence", summary: "Decision" }))
      .rejects.toMatchObject({ code: "human_route_fields_required" });
  });

  it("DESTINATION-NOT-TAG: a completely tagless stuck row is found (the 0.5.3 lesson's exact shape)", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    db.prepare("UPDATE queue_items SET tags = ? WHERE qitem_id = ?").run("[]", row.qitemId);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("LOCAL-MISS HONEST: an unresolved local successor is verification-required, never declared dead or paired with a history-mutation instruction", async () => {
    const unresolved = await mkRow();
    repo.claim({ qitemId: unresolved.qitemId, destinationSession: "worker@r" });
    const missing = "qitem-20990101000000-deadbeef";
    repo.update({
      qitemId: unresolved.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
      transitionNote: "handed off to a successor not visible in this local store",
    });

    await runSweep();
    const findings = await findingsFor(unresolved.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(missing);
    expect(findings[0]!.body).toMatch(/verification.required|indeterminate/i);
    expect(findings[0]!.body).toContain("OPENRIG_URL=<registered-host> rig queue show");
    expect(findings[0]!.body).not.toMatch(/does not exist|dangling/i);
    expect(findings[0]!.body).not.toMatch(/Resolve the underlying row|rewrite the historical row/i);

    const successor = await repo.create({
      qitemId: "qitem-20990101000000-livefeed",
      sourceSession: "worker@r",
      destinationSession: "next@r",
      body: "successor",
    });
    const resolved = await mkRow();
    repo.claim({ qitemId: resolved.qitemId, destinationSession: "worker@r" });
    repo.update({
      qitemId: resolved.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: successor.qitemId,
      transitionNote: "handed off to a locally visible successor",
    });
    await runSweep();
    expect(await findingsFor(resolved.qitemId)).toHaveLength(0);
  });

  it("says each finding is a diagnostic about its row, not a second assignment, in words true for its kind", async () => {
    const stalled = await mkRow();
    repo.claim({ qitemId: stalled.qitemId, destinationSession: stalled.destinationSession });
    ageClaim(stalled.qitemId, 60);
    const closed = await mkRow();
    repo.claim({ qitemId: closed.qitemId, destinationSession: closed.destinationSession });
    repo.update({
      qitemId: closed.qitemId,
      actorSession: closed.destinationSession,
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: "qitem-20990101000000-feedface",
      transitionNote: "handed off to a successor not visible in this local store",
    });
    await runSweep();
    const [generic] = await findingsFor(stalled.qitemId);
    expect(generic!.body).toContain(`\nThis is a diagnostic about ${stalled.qitemId}, not a second assignment. Read ${stalled.qitemId} and act on it: pick it up, resume, route or park it, as fits; `
      + `the sweep closes this finding itself once ${stalled.qitemId} is no longer stuck. Closing this finding alone doesn't complete ${stalled.qitemId}.`);
    const [custody] = await findingsFor(closed.qitemId);
    expect(custody!.body).toContain(`\nThis is a diagnostic about ${closed.qitemId}, not a second assignment: the checks and notes above settle it, `
      + "and closing this finding alone doesn't.");
  });

  it("COMMA SPLIT: fully local fan-out is clean; a partial local miss names only the member requiring verification", async () => {
    const a = await repo.create({ qitemId: "qitem-local-a", sourceSession: "worker@r", destinationSession: "a@r", body: "a" });
    const b = await repo.create({ qitemId: "qitem-local-b", sourceSession: "worker@r", destinationSession: "b@r", body: "b" });
    const complete = await mkRow();
    repo.update({
      qitemId: complete.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${a.qitemId},${b.qitemId}`,
    });
    const partial = await mkRow();
    const missing = "qitem-local-missing";
    repo.update({
      qitemId: partial.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${a.qitemId},${missing}`,
    });

    await runSweep();
    expect(await findingsFor(complete.qitemId)).toHaveLength(0);
    const findings = await findingsFor(partial.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(missing);
    expect(findings[0]!.body).not.toContain(a.qitemId);
  });

  it("HOST-QUALIFIED KEY: a foreign successor is classified without a local lookup, for closed source rows", async () => {
    const row = await mkRow();
    const foreign = "qitem-xh-0123456789abcdef@vps-b";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: foreign,
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(foreign);
    expect(findings[0]!.body).toMatch(/verification.required|indeterminate/i);
  });

  it("IDEMPOTENT REFRESH: three consecutive sweeps over an unresolved finding keep ONE open finding row without manufacturing progress", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    await runSweep();
    await runSweep();
    const { result } = await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(result.findings.some((f) => f.action === "refreshed")).toBe(true);
    const transitions = db
      .prepare("SELECT transition_note FROM queue_transitions WHERE qitem_id = ? ORDER BY ts")
      .all(findings[0]!.qitemId) as Array<{ transition_note: string | null }>;
    expect(transitions.some((t) => /refresh/i.test(t.transition_note ?? ""))).toBe(false);
  });

  it("REMINT PINNED: closing a finding while its evidence is unchanged suppresses the next sweep", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep();
    const first = (await findingsFor(row.qitemId))[0]!;
    repo.update({
      qitemId: first.qitemId,
      actorSession: first.destinationSession,
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "verified and closed",
    });

    const next = await runSweep();
    expect(next.result.findings).not.toContainEqual(expect.objectContaining({ qitemId: row.qitemId, action: "created" }));
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("NEW EVIDENCE + RECUR AFTER AUTO-CLOSE: a newer nudge row-field timestamp mints exactly one successor finding without any underlying transition", async () => {
    const row = await mkRow();
    const initial = new Date(Date.now() - 60_000);
    setNudgeResult(row.qitemId, "failed:first", initial);
    await runSweep();

    setNudgeResult(row.qitemId, "verified", new Date());
    await runSweep();
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("done");

    const futureEvidence = new Date(Date.now() + 60_000);
    setNudgeResult(row.qitemId, "failed:recurred", futureEvidence);
    const beforeTransitions = repo.transitionLog.listForQitem(row.qitemId).length;
    const recur = await runSweep();
    expect(recur.result.findings).toContainEqual(expect.objectContaining({
      kind: "undelivered-wake",
      qitemId: row.qitemId,
      action: "created",
    }));
    expect(await findingsFor(row.qitemId)).toHaveLength(2);
    expect(repo.transitionLog.listForQitem(row.qitemId)).toHaveLength(beforeTransitions);
  });

  it("OPEN FINDING WINS: an open finding is refreshed even when an older closed watermark exists for the same row and kind", async () => {
    const row = await mkRow();
    setNudgeResult(row.qitemId, "failed:first", new Date(Date.now() - 120_000));
    await runSweep();
    const closed = (await findingsFor(row.qitemId))[0]!;
    repo.update({
      qitemId: closed.qitemId,
      actorSession: closed.destinationSession,
      state: "done",
      closureReason: "no-follow-on",
    });
    setNudgeResult(row.qitemId, "failed:new", new Date(Date.now() + 60_000));
    await runSweep();
    const open = (await findingsFor(row.qitemId)).find((f) => f.state === "pending")!;

    const again = await runSweep();
    expect(again.result.findings).toContainEqual(expect.objectContaining({
      findingQitemId: open.qitemId,
      action: "refreshed",
    }));
    expect((await findingsFor(row.qitemId)).filter((f) => f.state === "pending")).toHaveLength(1);
  });

  // #4489: on a long-running install, old rows for seats that weren't running came back to every pass long after their
  // findings were settled: each was judged again and took one of the pass's places under the row cap, so new stuck work
  // waited behind them. gone@r isn't running, so its rows' findings go to their creator, who settles them.
  const notRunning = { sessionConfirmedMissing: (s: string) => s === "gone@r" };
  /** An old row for gone@r whose wake its draft-aware delivery held long ago, as most such rows on that install. */
  async function heldRow(ageMinutes: number): Promise<QueueItem> {
    const row = await mkRow("gone@r");
    ageCreated(row.qitemId, ageMinutes);
    setNudgeResult(row.qitemId, "retained:draft_aware", new Date(Date.now() - ageMinutes * 60_000));
    return row;
  }
  function settle(findingQitemId: string): void {
    repo.update({ qitemId: findingQitemId, actorSession: "sender@r", state: "done", closureReason: "no-follow-on", transitionNote: "seen" });
  }
  async function reportAndSettle(row: QueueItem, deps: Record<string, unknown>): Promise<void> {
    const { result } = await runSweep(deps);
    const reported = result.findings.find((f) => f.qitemId === row.qitemId && f.action === "created");
    expect(reported).toBeDefined();
    expect(repo.getById(reported!.findingQitemId)?.destinationSession).toBe("sender@r");
    settle(reported!.findingQitemId);
  }

  it("#4489 an old row its settled finding still covers takes no place under the row cap; new and changed rows are still found", async () => {
    const capped = { ...notRunning, maxRowsPerPass: 1 };
    const old = await heldRow(54 * 24 * 60);
    await reportAndSettle(old, capped);

    // The old row stays as it was. New work for the same seat waits past the unclaimed age, and is found at once.
    const fresh = await heldRow(120);
    const second = await runSweep(capped);
    expect(second.result.findings).toContainEqual(expect.objectContaining({ qitemId: fresh.qitemId, action: "created" }));
    expect(second.result.deferredCount).toBeUndefined();
    expect(second.result.findings.filter((f) => f.qitemId === old.qitemId)).toEqual([]);

    // That finding is settled too. Then the old row changes (a newer failed wake): it alone is found again.
    settle(second.result.findings.find((f) => f.qitemId === fresh.qitemId)!.findingQitemId);
    setNudgeResult(old.qitemId, "failed:tmux session not found", new Date(Date.now() + 60_000));
    const third = await runSweep(capped);
    expect(third.result.findings).toContainEqual(expect.objectContaining({ qitemId: old.qitemId, action: "created" }));
    expect(third.result.findings.filter((f) => f.qitemId === fresh.qitemId)).toEqual([]);
    expect(third.result.deferredCount).toBeUndefined();
  });

  it("#4489 an old row its settled finding still covers isn't judged again; once someone notes on it, it is", async () => {
    const old = await heldRow(54 * 24 * 60);
    await reportAndSettle(old, notRunning);
    const reads = vi.spyOn(repo, "getById");
    try {
      await runSweep(notRunning);
      expect(reads.mock.calls.filter(([id]) => id === old.qitemId)).toEqual([]);
      await repo.update({ qitemId: old.qitemId, actorSession: "sender@r", transitionNote: "still needed; gone@r's person will start it" });
      reads.mockClear(); // the update reads the row itself: count only the next pass's reads
      await runSweep(notRunning);
      expect(reads.mock.calls.filter(([id]) => id === old.qitemId).length).toBeGreaterThan(0);
    } finally { reads.mockRestore(); }
  });

  it("#4489 a coverage read that fails leaves its row a candidate, says so, and the pass goes on", async () => {
    const unclaimed = await heldRow(54 * 24 * 60); // its first coverage read is in the unclaimed loop
    const failedWake = await mkRow("gone@r"); // a new failed wake: its first coverage read is just before the cap
    failNudge(failedWake.qitemId);
    const readable = await heldRow(120);
    // Each of the two rows' recovery lookups fails once; every other read, theirs included afterwards, works.
    const unreadable = new Set([recoveryTag(unclaimed.qitemId), recoveryTag(failedWake.qitemId)]);
    const prepare = db.prepare;
    db.prepare = ((sql: string) => {
      const statement = prepare.call(db, sql);
      if (!sql.includes("FROM queue_item_tags WHERE tag = ?")) return statement;
      return new Proxy(statement, { get: (target, key) => key === "get"
        ? (...args: unknown[]) => {
          if (unreadable.delete(args[0] as string)) throw new Error("SQLITE_BUSY: database is locked");
          return target.get(...args);
        }
        : typeof Reflect.get(target, key) === "function" ? Reflect.get(target, key).bind(target) : Reflect.get(target, key) });
    }) as typeof db.prepare;
    const log = vi.fn();
    let result: Awaited<ReturnType<typeof runSweep>>["result"] | undefined;
    try { ({ result } = await runSweep({ ...notRunning, log })); } finally { db.prepare = prepare; }
    expect(result!.outcome).toBe("findings");
    for (const row of [unclaimed, failedWake, readable]) {
      expect(result!.findings).toContainEqual(expect.objectContaining({ qitemId: row.qitemId, action: "created" }));
    }
    expect(unreadable.size).toBe(0);
    for (const row of [unclaimed, failedWake]) {
      expect(log).toHaveBeenCalledWith(expect.stringContaining(`recovery unreadable for ${JSON.stringify(row.qitemId)}; keeping it a candidate`));
    }
  });

  it("EXACTLY-ONCE UNDER CONCURRENCY: two overlapping sweeps mint one finding row", async () => {
    const row = await mkRow();
    failNudge(row.qitemId);
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>((resolve) => { release = resolve; });
    const gatedRepo = new Proxy(repo, {
      get(target, prop, receiver) {
        if (prop === "create") {
          return async (...args: Parameters<QueueRepository["create"]>) => {
            arrivals += 1;
            if (arrivals === 2) release();
            await barrier;
            return target.create(...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });

    await Promise.all([
      runSweep({ queueRepo: gatedRepo }),
      runSweep({ queueRepo: gatedRepo }),
    ]);
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it.each(["pending", "in-progress"] as const)("#1419 RESOLUTION ACTOR: closes a %s finding as the sweep while preserving its ownership", async (findingState) => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    await runSweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toBeDefined();
    if (findingState === "in-progress") {
      repo.claim({ qitemId: finding!.qitemId, destinationSession: "worker@r" });
    }
    const before = repo.getById(finding!.qitemId)!;
    expect(before).toMatchObject({ state: findingState, sourceSession: "sender@r", destinationSession: "worker@r" });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "finished the work",
    });
    const sourceAfterWork = repo.getById(row.qitemId);
    const { result } = await runSweep();
    expect(result.findings).toContainEqual({ kind: "overdue-claim", qitemId: row.qitemId, findingQitemId: before.qitemId, action: "closed" });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({
      state: "done", closureReason: "no-follow-on",
      sourceSession: before.sourceSession, destinationSession: before.destinationSession,
      claimedAt: before.claimedAt, evidenceRef: before.evidenceRef,
    });
    expect(repo.getById(row.qitemId)).toEqual(sourceAfterWork);
    expect(repo.transitionLog.listForQitem(before.qitemId).at(-1)).toMatchObject({
      state: "done", actorSession: "stuck-sweep@system", closureReason: "no-follow-on",
      transitionNote: `stuck-sweep resolved: overdue-claim on ${row.qitemId} no longer detected`,
    });
    const closingEvents = () => (db.prepare(
      "SELECT payload FROM events WHERE type = 'queue.updated' AND json_extract(payload, '$.qitemId') = ? AND json_extract(payload, '$.toState') = 'done'",
    ).all(before.qitemId) as Array<{ payload: string }>).map((event) => JSON.parse(event.payload));
    expect(closingEvents()).toEqual([expect.objectContaining({
      qitemId: before.qitemId, fromState: findingState, toState: "done", actorSession: "stuck-sweep@system",
    })]);
    await runSweep();
    expect(repo.transitionLog.listForQitem(before.qitemId).filter((t) => t.state === "done")).toHaveLength(1);
    expect(closingEvents()).toHaveLength(1);
  });

  it("QUIET IS CHEAP: a clean sweep creates zero rows and records one observable heartbeat", async () => {
    const before = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    const { status, result } = await runSweep();
    expect(result.outcome).toBe("clean");
    const after = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(after).toBe(before);
    const snap = status.snapshot();
    expect(snap.lastSweepAt).toBeTruthy();
    expect(snap.lastOutcome).toBe("clean");
  });

  it("FAILURE IS LOUD: a sweep that cannot run records a named error on the status surface, never a silent skip", async () => {
    const brokenDb = new Database(":memory:"); // no migrations — the sweep's own queries fail
    const mod = await sweepMod();
    const status = mod.createStuckSweepStatus();
    const loud: string[] = [];
    const result = await mod.runStuckSweep({
      db: brokenDb,
      queueRepo: repo, // the repo works; the sweep's db leg is what breaks
      status,
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: (line: string) => loud.push(line),
    });
    brokenDb.close();
    expect(result.outcome).toBe("failed");
    expect(result.error).toBeTruthy();
    const snap = status.snapshot();
    expect(snap.lastOutcome).toBe("failed");
    expect(snap.lastError).toBeTruthy();
    expect(loud.length).toBeGreaterThan(0); // the loudness is emitted, not just stored
  });

  it("S01 SEAM — LIVE LADDER SKIPPED: an undelivered row whose transitions carry a live ladder marker produces no finding (S01 owns it)", async () => {
    const mod = await sweepMod();
    expect(mod.LADDER_ATTEMPT_PREFIX).toBe("wake-attempt:");
    expect(mod.LADDER_EXHAUSTED_PREFIX).toBe("ladder-exhausted:");
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("S01 SEAM — EXHAUSTED HANDBACK CAUGHT: a laddered-then-exhausted row is the sweep's net again — exactly one finding", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 3 failed:tmux session not found`,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_EXHAUSTED_PREFIX} cap reached after 3 attempts`,
    });
    await runSweep();
    await runSweep(); // handback still dedups: never double-reported
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("#1419 SUPPRESSION IS NOT RESOLUTION: a fresh wake-attempt after a finding exists keeps reporting suppressed WITHOUT closing the open finding", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep();
    const open = await findingsFor(row.qitemId);
    expect(open).toHaveLength(1);
    expect(repo.getById(open[0]!.qitemId)?.state).toBe("pending");
    // The ladder retries without claiming or delivering anything (issue step 2).
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    // Issue step 3: the source is excluded from candidates, and the resolution pass used
    // to read that exclusion as "condition resolved" and close the finding as done /
    // no-follow-on. Suppression must leave the finding open; delivery evidence closes it.
    const suppressed = await runSweep();
    // #2939: the pass reports no action on it, but the finding is still open, and healthz says so
    expect(suppressed.result.findings).toEqual([]);
    expect(suppressed.status.snapshot()).toMatchObject({ findingsRouted: 0, findingsOpen: 1 });
    const after = await findingsFor(row.qitemId);
    expect(after).toHaveLength(1);
    expect(repo.getById(after[0]!.qitemId)?.state).toBe("pending");
    expect(repo.getById(after[0]!.qitemId)?.closureReason ?? null).not.toBe("no-follow-on");
    // No duplicate is minted while the fresh marker suppresses.
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("#1419 STALE SUPPRESSION EXPIRES: a wake-attempt older than the TTL stops suppressing so reporting fails open again", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    // Issue step 5: the marker's time was never read, so suppression never expired.
    // Age the marker past the bound: the row must be reportable again.
    const stale = new Date(Date.now() - (mod.resolveLadderSuppressionMinutes() + 1) * 60_000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?")
      .run(stale, row.qitemId, `${mod.LADDER_ATTEMPT_PREFIX}%`);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("#1419 FUTURE/INVALID MARKER FAILS OPEN: a marker with an unusable timestamp suppresses nothing", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?")
      .run("not-a-timestamp", row.qitemId, `${mod.LADDER_ATTEMPT_PREFIX}%`);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("#1419 CADENCE BOUND: a ladder running on a long retry interval is not reported between its own attempts", async () => {
    const mod = await sweepMod();
    const prior = process.env.OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS;
    process.env.OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS = "3600"; // an hour between attempts
    try {
      const row = await mkRow();
      failNudge(row.qitemId);
      repo.update({
        qitemId: row.qitemId,
        actorSession: "sender@r",
        transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
      });
      // 45 minutes old: past a flat half hour, well inside two of the ladder's own
      // retry intervals, so the ladder still owns the item.
      const now = new Date();
      const aged = new Date(now.getTime() - 45 * 60_000).toISOString();
      db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?")
        .run(aged, row.qitemId, `${mod.LADDER_ATTEMPT_PREFIX}%`);
      await runSweep({ now });
      expect(await findingsFor(row.qitemId)).toHaveLength(0);
    } finally {
      if (prior === undefined) delete process.env.OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS;
      else process.env.OPENRIG_QUEUE_WAKE_RETRY_INTERVAL_SECONDS = prior;
    }
  });

  it("#1419 RESOLUTION BEATS SUPPRESSION: a fresh marker does not keep a finding open after the source is claimed", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep();
    const open = await findingsFor(row.qitemId);
    expect(open).toHaveLength(1);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    await runSweep();
    const after = await findingsFor(row.qitemId);
    expect(after).toHaveLength(1);
    expect(repo.getById(after[0]!.qitemId)?.state).toBe("done");
  });

  it("#1419 RESOLUTION BEATS SUPPRESSION: a fresh marker does not keep a finding open after the source is completed", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep();
    const open = await findingsFor(row.qitemId);
    expect(open).toHaveLength(1);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "no-follow-on",
      transitionNote: "fixture resolved",
    });
    await runSweep();
    const after = await findingsFor(row.qitemId);
    expect(after).toHaveLength(1);
    expect(repo.getById(after[0]!.qitemId)?.state).toBe("done");
  });

  it("#1419 RESOLUTION BEATS SUPPRESSION: a verified delivery closes the finding even while the marker is fresh", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    await runSweep();
    const open = await findingsFor(row.qitemId);
    expect(open).toHaveLength(1);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    repo.recordNudgeAttempt(row.qitemId, "verified");
    await runSweep();
    const after = await findingsFor(row.qitemId);
    expect(after).toHaveLength(1);
    expect(repo.getById(after[0]!.qitemId)?.state).toBe("done");
  });

  it.each([
    ["undelivered-wake", 3_000, 0],
    ["undelivered-wake", 25_000, 0],
    ["unclaimed-obligation", 25_000, 0],
    ["wake-retry", 25_000, 0],
    ["undelivered-wake", 25_000, 5 * 60_000],
  ] as const)("#1419 in-pass marker: %s, elapsed %ims, clock skew %ims", async (kind, elapsedMs, skewMs) => {
    const mod = await sweepMod();
    const late = kind === "wake-retry" ? await lateSeatWithOutbox() : null;
    const row = late?.row ?? await mkRow();
    if (kind === "undelivered-wake") failNudge(row.qitemId);
    if (kind === "unclaimed-obligation") ageCreated(row.qitemId, 120);
    const started = new Date();
    const readIds = repo.undeliveredCandidateIds.bind(repo);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(started);
    // This awaited listing lets the dispatcher run after the pass has taken its time snapshot.
    const listing = vi.spyOn(repo, "undeliveredCandidateIds").mockImplementationOnce(async () => {
      const ids = await readIds();
      vi.setSystemTime(started.getTime() + elapsedMs);
      repo.update({ qitemId: row.qitemId, actorSession: "sender@r",
        transitionNote: `${mod.LADDER_RUNG_PREFIX} 1: retry just escalated` });
      if (skewMs) db.prepare("UPDATE queue_transitions SET ts=? WHERE qitem_id=? AND transition_note LIKE ?")
        .run(new Date(Date.now() + skewMs).toISOString(), row.qitemId, `${mod.LADDER_RUNG_PREFIX}%`);
      const marker = db.prepare("SELECT ts FROM queue_transitions WHERE qitem_id=? AND transition_note LIKE ?")
        .get(row.qitemId, `${mod.LADDER_RUNG_PREFIX}%`) as { ts: string };
      expect(Date.parse(marker.ts)).toBe(started.getTime() + elapsedMs + skewMs);
      return ids;
    });
    try {
      const { result } = await runSweep();
      expect(result.outcome).not.toBe("failed");
      if (late) {
        expect(late.sent).toEqual([]);
        expect(late.outbox.getById(`wake-intent-${row.qitemId}`)?.deliveryState).toBe("failed");
      }
      const findings = await findingsFor(row.qitemId);
      expect(findings).toHaveLength(skewMs ? 1 : 0);
      if (skewMs) expect(result.findings).toContainEqual(expect.objectContaining({ kind: "undelivered-wake", qitemId: row.qitemId, action: "created" }));
    } finally {
      listing.mockRestore();
      vi.useRealTimers();
    }
  });

  it("#1419 FAIL OPEN: a marker dated in the future suppresses nothing", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    const ahead = new Date(Date.now() + 5 * 60_000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?")
      .run(ahead, row.qitemId, `${mod.LADDER_ATTEMPT_PREFIX}%`);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("#1419 FAIL OPEN: a marker with no usable time suppresses nothing", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    // queue_transitions.ts is NOT NULL, so a marker that carries no usable time is
    // stored as an empty string: the reader must treat it as unknown, not as fresh.
    db.prepare("UPDATE queue_transitions SET ts = '' WHERE qitem_id = ? AND transition_note LIKE ?")
      .run(row.qitemId, `${mod.LADDER_ATTEMPT_PREFIX}%`);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("#1419 BOUNDARY: a marker exactly at the bound still suppresses", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    const now = new Date();
    const bound = mod.resolveLadderSuppressionMinutes();
    const atBound = new Date(now.getTime() - bound * 60_000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note LIKE ?")
      .run(atBound, row.qitemId, `${mod.LADDER_ATTEMPT_PREFIX}%`);
    await runSweep({ now });
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("S01 SEAM — LATEST MARKER WINS: attempt → exhausted → attempt is live again and skipped", async () => {
    const mod = await sweepMod();
    const row = await mkRow();
    failNudge(row.qitemId);
    for (const transitionNote of [
      `${mod.LADDER_ATTEMPT_PREFIX} 1`,
      `${mod.LADDER_EXHAUSTED_PREFIX} old cycle exhausted`,
      `${mod.LADDER_ATTEMPT_PREFIX} 1 new cycle`,
    ]) {
      repo.update({ qitemId: row.qitemId, actorSession: "sender@r", transitionNote });
    }
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("A1 NET — UNCLAIMED OBLIGATION: a created-with-destination row unclaimed past the age threshold is found; a fresh one and a parked one are not", async () => {
    const stale = await mkRow();
    ageCreated(stale.qitemId, 120);
    const fresh = await mkRow();
    const parked = await mkRow();
    repo.update({
      qitemId: parked.qitemId,
      actorSession: "sender@r",
      state: "blocked",
      blockedOn: stale.qitemId,
      transitionNote: "parked on blocker",
    });
    ageCreated(parked.qitemId, 120);
    const { result } = await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(result.outcome).toBe("findings");
    const staleFindings = await findingsFor(stale.qitemId);
    expect(staleFindings).toHaveLength(1);
    expect(staleFindings[0]!.destinationSession).toBe("orch@r");
    expect(await findingsFor(fresh.qitemId)).toHaveLength(0);
    expect(await findingsFor(parked.qitemId)).toHaveLength(0); // parks legitimately wait (S03 territory)
  });

  it("NO CASCADE: finding rows never themselves produce findings — a re-sweep after routing mints zero new rows", async () => {
    const row = await mkRow();
    repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
    makeOverdue(row.qitemId);
    await runSweep();
    const afterFirst = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    // Age the finding row itself past the unclaimed threshold — still not swept (self-exclusion).
    const findings = await findingsFor(row.qitemId);
    ageCreated(findings[0]!.qitemId, 120);
    await runSweep();
    const afterSecond = (db.prepare("SELECT COUNT(*) AS n FROM queue_items").get() as { n: number }).n;
    expect(afterSecond).toBe(afterFirst);
  });

  // OpenRig's roster-ready notice (#3849) is information about the team, not work: no finding nags a seat into acting on
  // it, pending, claimed or with a failed wake, and its waiting view promises no sweep. An ordinary row beside it is the control.
  async function rosterNotice(dest = "worker@r"): Promise<string> {
    expect(await noticeRosterReady(repo, "rig-1", [dest])).toEqual([]);
    return rosterReadyNoticeId("rig-1", dest);
  }

  it("the roster-ready notice, unclaimed past the age, gets no finding and no promised sweep; an ordinary row does", async () => {
    const notice = await rosterNotice();
    const control = await mkRow();
    ageCreated(notice, 120);
    ageCreated(control.qitemId, 120);
    expect(repo.waitingView(control.qitemId)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(notice)).toHaveLength(0);
    expect(await findingsFor(control.qitemId)).toHaveLength(1);
    expect(repo.waitingView(notice)!.nextBackstop).toMatchObject({ owner: "worker@r", dueAt: null, intervalSeconds: null });
    expect(repo.waitingView(notice)!.nextBackstop.mechanism).toMatch(/^none \(OpenRig's team notice: information only/);
  });

  it("a claimed roster-ready notice left idle gets no stalled-after-claim finding; an ordinary claimed row does", async () => {
    const notice = await rosterNotice();
    const control = await mkRow();
    for (const id of [notice, control.qitemId]) {
      repo.claim({ qitemId: id, destinationSession: "worker@r" });
      ageClaim(id, 60);
    }
    expect(repo.getById(control.qitemId)!.pickup?.state).toBe("stalled-after-claim");
    const { result } = await runSweep();
    expect(await findingsFor(notice)).toHaveLength(0);
    expect(await findingsFor(control.qitemId)).toEqual([expect.objectContaining({ state: "pending" })]);
    expect(result.findings).not.toContainEqual(expect.objectContaining({ qitemId: notice }));
    expect(repo.waitingView(notice)!.nextBackstop.mechanism).not.toContain("queue-stuck-sweep");
  });

  it("a roster-ready notice whose wake failed gets no undelivered finding; an ordinary row does", async () => {
    const notice = await rosterNotice();
    const control = await mkRow();
    failNudge(notice);
    failNudge(control.qitemId);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(notice)).toHaveLength(0);
    expect(await findingsFor(control.qitemId)).not.toHaveLength(0);
  });

  it("an unclaimed finding filed about a roster-ready notice before this change closes, naming why", async () => {
    // Before the exemption the sweep treated the notice as work. Model that state: file the finding while the row's
    // source isn't OpenRig, then give it OpenRig's source as the real notice has.
    const id = rosterReadyNoticeId("rig-1", "worker@r");
    await repo.create({ qitemId: id, sourceSession: "sender@r", destinationSession: "worker@r", body: "notice", tags: ["roster-ready"] });
    ageCreated(id, 120);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    const [finding] = await findingsFor(id);
    expect(finding).toMatchObject({ state: "pending" });
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run(OPENRIG_SENDER, id);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    const closing = repo.transitionLog.listForQitem(finding!.qitemId).at(-1)!;
    expect(closing.transitionNote).toContain("OpenRig's roster-ready notice: information about the team, not work");
  });

  // The other finding paths (verification of #3973): an overdue claim and a close handed to a successor this store can't
  // find file nothing about the notice either; an ordinary row beside it is the control. Its wake is still retried:
  // exempt from findings, not from delivery.
  it("a claimed roster-ready notice past a closure deadline gets no overdue-claim finding; an ordinary row does", async () => {
    const notice = await rosterNotice();
    const control = await mkRow();
    for (const id of [notice, control.qitemId]) {
      repo.claim({ qitemId: id, destinationSession: "worker@r" });
      makeOverdue(id);
    }
    const { result } = await runSweep();
    expect(await findingsFor(notice)).toHaveLength(0);
    expect(result.findings).toContainEqual(expect.objectContaining({ kind: "overdue-claim", qitemId: control.qitemId }));
    expect(result.findings).not.toContainEqual(expect.objectContaining({ qitemId: notice }));
  });

  it("a roster-ready notice closed as handed to a successor this store can't find gets no custody finding; an ordinary row does", async () => {
    const notice = await rosterNotice();
    const control = await mkRow();
    for (const id of [notice, control.qitemId]) {
      repo.claim({ qitemId: id, destinationSession: "worker@r" });
      repo.update({ qitemId: id, actorSession: "worker@r", state: "done", closureReason: "handed_off_to",
        closureTarget: "qitem-20990101000000-deadbeef", transitionNote: "handed off to a successor not in this store" });
    }
    const { result } = await runSweep();
    expect(await findingsFor(notice)).toHaveLength(0);
    expect(await findingsFor(control.qitemId)).toHaveLength(1);
    expect(result.findings).not.toContainEqual(expect.objectContaining({ qitemId: notice }));
  });

  it("a roster-ready notice's wake recorded unroutable before its seat's pane was bound is still retried, and files no finding", async () => {
    const notice = await rosterNotice();
    setNudgeResult(notice, "unroutable:no-pane", new Date(Date.now() - 10 * 60_000));
    const classify = vi.spyOn(repo, "classifyDestinationOf").mockReturnValue({ class: "pane-bound" } as ReturnType<typeof repo.classifyDestinationOf>);
    // Only the external wake is fake; the sweep's selection and its writes are real.
    const deliver = vi.spyOn(repo, "deliverWakeForSuccessor").mockImplementation(async (id) => {
      repo.recordNudgeAttempt(id, "ok");
    });
    try {
      const { result } = await runSweep({ resolveOrchestrator: () => "orch@r" });
      expect(deliver).toHaveBeenCalledWith(notice, "worker@r", true, OPENRIG_SENDER);
      expect(repo.getById(notice)!.lastNudgeResult).toBe("ok");
      expect(await findingsFor(notice)).toHaveLength(0);
      expect(result.findings).not.toContainEqual(expect.objectContaining({ qitemId: notice }));
    } finally {
      deliver.mockRestore();
      classify.mockRestore();
    }
  });

  // OpenRig's standing instructions for a network, the notice a seat gets when it joins one, are information to read, as
  // the roster-ready notice is: no finding is filed about them, their waiting view promises no sweep, and the sweep
  // leaves them as they are, given or read. A row that only looks like them is work like any other.
  /** The notice as the connector gives it (giveNetworkInstructions), from a hub that doesn't offer the network's guidance. */
  async function networkNotice(dest = "worker@r"): Promise<string> {
    const binding = { id: "netb-00000000000000000001", nodeId: "node-1", connectionId: "con_01", networkId: "net01",
      hubSeat: "member@net01", installationId: null } as unknown as NetworkBinding;
    const given = await giveNetworkInstructions({ db, queueRepo: repo }, binding, {} as HubSession, dest);
    expect(given).toEqual({ id: expect.stringMatching(/^qitem-network-instructions-[0-9a-f]{16}-[0-9a-f]{8}$/) });
    return given.id!;
  }

  it("OpenRig's network instructions, unclaimed past the age, get no finding and no promised sweep; an ordinary row does", async () => {
    const notice = await networkNotice();
    const control = await mkRow();
    ageCreated(notice, 120);
    ageCreated(control.qitemId, 120);
    expect(repo.waitingView(control.qitemId)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(notice)).toHaveLength(0);
    expect(await findingsFor(control.qitemId)).toHaveLength(1);
    expect(repo.waitingView(notice)!.nextBackstop).toMatchObject({ owner: "worker@r", dueAt: null, intervalSeconds: null,
      mechanism: expect.stringMatching(/^none \(OpenRig's standing instructions for a network: information to read/) });
    // Still given, not read: the sweep neither claims nor closes them.
    expect(repo.getById(notice)!.state).toBe("pending");
    expect(repo.getById(notice)!.claimedAt ?? null).toBeNull();
  });

  it("a row that only looks like OpenRig's network instructions still gets its finding", async () => {
    const real = repo.getById(await networkNotice())!;
    const words = { destinationSession: "worker@r", summary: real.summary, body: real.body, tags: real.tags ?? [] };
    const lookAlikes = [
      // Their id's shape, from another sender: any seat can choose a row's id.
      await repo.create({ ...words, qitemId: "qitem-network-instructions-0123456789abcdef-01234567", sourceSession: "sender@r" }),
      // Their tags and words on another sender's row.
      await repo.create({ ...words, sourceSession: "sender@r" }),
      // From OpenRig, with their tags and words, under an id they're never given.
      await repo.create({ ...words, qitemId: "qitem-network-instructions-unrecognized", sourceSession: OPENRIG_SENDER }),
    ];
    for (const id of [real.qitemId, ...lookAlikes.map((row) => row.qitemId)]) ageCreated(id, 120);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(real.qitemId)).toHaveLength(0);
    for (const row of lookAlikes) expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("an unclaimed finding filed about OpenRig's network instructions before this change closes, naming why", async () => {
    const id = await networkNotice();
    // Before the exemption the sweep treated the notice as work. Model that state as the roster-ready case does: file the
    // finding while the row's source isn't OpenRig, then give it back OpenRig's source.
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run("sender@r", id);
    ageCreated(id, 120);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    const [finding] = await findingsFor(id);
    expect(finding).toMatchObject({ state: "pending" });
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run(OPENRIG_SENDER, id);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    const closing = repo.transitionLog.listForQitem(finding!.qitemId).at(-1)!;
    expect(closing.transitionNote).toContain("OpenRig's standing instructions for a network: information to read, not work");
  });

  // #5310: OpenRig's relay to a person's conversation, telling it that work it handed over is stuck at a seat, is read on the
  // person's next turn: no finding is filed about it, its waiting view promises no sweep, and it retires once that work ends.
  /** A relay as the operator rung raises it (operator-delivery-engine.ts): OpenRig's, at its episode's id, with its tags. */
  async function relayFor(work: string, episode = "1", dest = "worker@r"): Promise<string> {
    const key = `${work}|${episode}`;
    const relay = await repo.create({ qitemId: relayTaskId(key), sourceSession: OPENRIG_SENDER, destinationSession: dest, nudge: false,
      summary: "The work you handed over is stuck at dev@r", body: "relay", tags: [RELAY_TAG, `${RELAY_FOR_PREFIX}${work}`, `${RELAY_KEY_PREFIX}${key}`] });
    return relay.qitemId;
  }
  const relayNotes = (id: string) => repo.listTransitions(id).map((t) => t.transitionNote ?? "").filter((note) => note.includes("retired:"));

  it("OpenRig's relay to a person's conversation, unclaimed past the age, gets no finding and no promised sweep; an ordinary row does", async () => {
    const work = await mkRow("dev@r");
    const relay = await relayFor(work.qitemId);
    const control = await mkRow();
    ageCreated(relay, 120);
    ageCreated(control.qitemId, 120);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(relay)).toHaveLength(0);
    expect(await findingsFor(control.qitemId)).toHaveLength(1);
    expect(repo.waitingView(relay)!.nextBackstop).toMatchObject({ owner: "worker@r", dueAt: null, intervalSeconds: null,
      mechanism: expect.stringMatching(/^none \(OpenRig's relay to a person's conversation/) });
    // Its work is still open, so it stays as it was.
    expect(repo.getById(relay)!.state).toBe("pending");
  });

  it("a row that only looks like OpenRig's relay still gets its finding", async () => {
    const work = await mkRow("dev@r");
    const real = repo.getById(await relayFor(work.qitemId))!;
    const words = { destinationSession: "worker@r", summary: real.summary, body: real.body, tags: real.tags ?? [] };
    const lookAlikes = [
      // Its tags and words on another sender's row.
      await repo.create({ ...words, sourceSession: "sender@r" }),
      // From OpenRig, with its tags and words, under an id its episode doesn't give.
      await repo.create({ ...words, qitemId: "qitem-route-relay-0123456789abcdef01234567", sourceSession: OPENRIG_SENDER }),
    ];
    for (const id of [real.qitemId, ...lookAlikes.map((row) => row.qitemId)]) ageCreated(id, 120);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(await findingsFor(real.qitemId)).toHaveLength(0);
    for (const row of lookAlikes) expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("a relay whose work has ended retires, naming that work; one whose work is open, missing or a prompt's stays; a claimed one keeps its custody", async () => {
    const [done, handed, crossHost, mismatched, unrecorded, open, prompt] = [await mkRow("dev@r"), await mkRow("dev@r"), await mkRow("dev@r"),
      await mkRow("dev@r"), await mkRow("dev@r"), await mkRow("dev@r"), await mkRow("dev@r")];
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'no-follow-on' WHERE qitem_id = ?").run(done.qitemId);
    // A handoff records its successor; a generic update can write handed-off with none, which isn't a handoff the relay can trust.
    db.prepare("UPDATE queue_items SET state = 'handed-off', handed_off_to = 'next@r', closure_reason = 'handed_off_to', closure_target = 'next@r' WHERE qitem_id = ?")
      .run(handed.qitemId);
    // Across hosts the close records the successor id it derives, on that host.
    repo.closeCrossHostHandoffSource({ qitemId: crossHost.qitemId, fromSession: "dev@r", toSession: "next@r2", terminalState: "handed-off",
      closureTarget: `${deriveCrossHostSuccessorId(crossHost.qitemId, "next@r2", "mock-parent")}@mock-parent` });
    // A recorded next owner this closure doesn't name is left from an earlier handoff, not this one.
    db.prepare("UPDATE queue_items SET state = 'handed-off', handed_off_to = 'next@r', closure_reason = 'handed_off_to', closure_target = 'other@r' WHERE qitem_id = ?")
      .run(mismatched.qitemId);
    db.prepare("UPDATE queue_items SET state = 'handed-off' WHERE qitem_id = ?").run(unrecorded.qitemId);
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'no-follow-on', tags = ? WHERE qitem_id = ?")
      .run(JSON.stringify(["wake-prompt-refusal"]), prompt.qitemId);
    const relays = { done: await relayFor(done.qitemId), handed: await relayFor(handed.qitemId), crossHost: await relayFor(crossHost.qitemId),
      mismatched: await relayFor(mismatched.qitemId), unrecorded: await relayFor(unrecorded.qitemId),
      open: await relayFor(open.qitemId), prompt: await relayFor(prompt.qitemId), missing: await relayFor("qitem-no-such-work"),
      claimed: await relayFor(done.qitemId, "2") };
    db.prepare("UPDATE queue_items SET state = 'in-progress', claimed_at = ? WHERE qitem_id = ?").run(new Date().toISOString(), relays.claimed);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    for (const [relay, work, state] of [[relays.done, done.qitemId, "done"], [relays.handed, handed.qitemId, "handed-off"],
      [relays.crossHost, crossHost.qitemId, "handed-off"]] as const) {
      expect(repo.getById(relay)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
      expect(relayNotes(relay)).toEqual([expect.stringContaining(`the work it was raised for, ${work}, has ended (${state})`)]);
    }
    for (const relay of [relays.mismatched, relays.unrecorded, relays.open, relays.prompt, relays.missing]) {
      expect(repo.getById(relay)!.state).toBe("pending");
      expect(relayNotes(relay)).toEqual([]);
    }
    expect(repo.getById(relays.claimed)!.state).toBe("in-progress");
    expect(relayNotes(relays.claimed)).toHaveLength(1);
    // A second pass neither notes the held one again nor touches the rest.
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(relayNotes(relays.claimed)).toHaveLength(1);
    expect(repo.getById(relays.open)!.state).toBe("pending");
  });

  it("a relay noted while claimed, then put back unclaimed, retires on the next pass", async () => {
    const work = await mkRow("dev@r");
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'no-follow-on' WHERE qitem_id = ?").run(work.qitemId);
    const relay = await relayFor(work.qitemId);
    repo.claim({ qitemId: relay, destinationSession: "worker@r" });
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(relay)!.state).toBe("in-progress");
    expect(relayNotes(relay)).toHaveLength(1);
    repo.unclaim(relay, "worker@r", "returned unanswered");
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(relay)).toMatchObject({ state: "done", closureReason: "no-follow-on", closureTarget: "work-ended" });
    // The close is recorded with its reason and target, without the words again; nothing else is noted, then or on a later pass.
    expect(repo.listTransitions(relay).filter((t) => t.state === "done"))
      .toEqual([expect.objectContaining({ closureReason: "no-follow-on", closureTarget: "work-ended", transitionNote: null })]);
    expect(relayNotes(relay)).toHaveLength(1);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(relayNotes(relay)).toHaveLength(1);
  });

  it("a relay whose work went to another host under that host's own id retires once the close recorded that host's answer", async () => {
    // The cross-host close takes the id the other host answers with, which is its own when the derived one is held there by
    // other work, and records that answer as custody-verified with the close (routes/queue.ts). With no such record, the
    // same target confirms nothing, so its relay stays.
    const [confirmed, unconfirmed] = [await mkRow("dev@r"), await mkRow("dev@r")];
    for (const [work, successor, answered] of [[confirmed, "qitem-20990101000000-ownid001@mock-parent", true],
      [unconfirmed, "qitem-20990101000000-ownid002@mock-parent", false]] as const) {
      repo.closeCrossHostHandoffSource({ qitemId: work.qitemId, fromSession: "dev@r", toSession: "next@r2", terminalState: "handed-off",
        closureTarget: successor,
        ...(answered ? { preCloseNote: `custody-verified: ${successor} (the successor mock-parent answered with, under its own id there)` } : {}) });
    }
    const relays = { confirmed: await relayFor(confirmed.qitemId), unconfirmed: await relayFor(unconfirmed.qitemId) };
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(relays.confirmed)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(relayNotes(relays.confirmed)).toEqual([expect.stringContaining(`${confirmed.qitemId}, has ended (handed-off)`)]);
    expect(repo.getById(relays.unconfirmed)!.state).toBe("pending");
    expect(relayNotes(relays.unconfirmed)).toEqual([]);
  });

  it("a relay whose work was reopened after the other host's answer, then closed toward that target again by a plain update, stays until an answer for this close", async () => {
    // That answer confirmed the earlier close. A generic update that closes the work handed-off again, toward the same
    // target and naming no next owner, keeps the earlier owner, so nothing confirms this close until a new note does.
    const work = await mkRow("dev@r");
    const successor = "qitem-20990101000000-ownid003@mock-parent";
    repo.closeCrossHostHandoffSource({ qitemId: work.qitemId, fromSession: "dev@r", toSession: "next@r2", terminalState: "handed-off",
      closureTarget: successor, preCloseNote: `custody-verified: ${successor} (the successor mock-parent answered with, under its own id there)` });
    await repo.update({ qitemId: work.qitemId, actorSession: "dev@r", state: "in-progress", reopen: true, transitionNote: "reopened" });
    await repo.update({ qitemId: work.qitemId, actorSession: "dev@r", state: "handed-off", closureReason: "handed_off_to", closureTarget: successor });
    expect(repo.getById(work.qitemId)).toMatchObject({ state: "handed-off", closureTarget: successor });
    const relay = await relayFor(work.qitemId);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(relay)!.state).toBe("pending");
    expect(relayNotes(relay)).toEqual([]);
    // An answer recorded for this close retires it.
    await repo.update({ qitemId: work.qitemId, actorSession: "dev@r", transitionNote: `custody-verified: ${successor} confirmed again` });
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(relay)).toMatchObject({ state: "done", closureReason: "no-follow-on", closureTarget: "work-ended" });
  });

  it("a held relay's retirement note isn't its holder's response: the wait and timer checks still read the holder's last move", async () => {
    const work = await mkRow("dev@r");
    db.prepare("UPDATE queue_items SET state = 'done', closure_reason = 'no-follow-on' WHERE qitem_id = ?").run(work.qitemId);
    const relay = await relayFor(work.qitemId);
    repo.claim({ qitemId: relay, destinationSession: "worker@r" });
    await repo.update({ qitemId: relay, actorSession: "worker@r", state: "blocked", blockedOn: "external:vendor" } as never);
    const parked = lastMeaningfulTransition(db, relay);
    expect(parked).not.toBeNull();
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(relay)!.state).toBe("blocked");
    expect(relayNotes(relay)).toHaveLength(1);
    // The unconsumed-wait check and the wake ladder read this as the holder's latest response.
    expect(lastMeaningfulTransition(db, relay)).toEqual(parked);
  });

  it("an unclaimed finding filed about OpenRig's relay before this change closes, naming why", async () => {
    const work = await mkRow("dev@r");
    const id = await relayFor(work.qitemId);
    // Before the exemption the sweep treated the relay as work: file the finding while the row's source isn't OpenRig, as the
    // network-instructions case does, then give it back OpenRig's source.
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run("sender@r", id);
    ageCreated(id, 120);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    const [finding] = await findingsFor(id);
    expect(finding).toMatchObject({ state: "pending" });
    db.prepare("UPDATE queue_items SET source_session = ? WHERE qitem_id = ?").run(OPENRIG_SENDER, id);
    await runSweep({ resolveOrchestrator: () => "orch@r" });
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
  });

  it("OpenRig's network instructions whose wake was recorded unroutable before their seat's pane was bound are still woken", async () => {
    const notice = await networkNotice();
    setNudgeResult(notice, "unroutable:no-pane", new Date(Date.now() - 10 * 60_000));
    const classify = vi.spyOn(repo, "classifyDestinationOf").mockReturnValue({ class: "pane-bound" } as ReturnType<typeof repo.classifyDestinationOf>);
    // Only the external wake is fake; the sweep's selection and its writes are real.
    const deliver = vi.spyOn(repo, "deliverWakeForSuccessor").mockImplementation(async (id) => {
      repo.recordNudgeAttempt(id, "ok");
    });
    try {
      await runSweep({ resolveOrchestrator: () => "orch@r" });
      expect(deliver).toHaveBeenCalledWith(notice, "worker@r", true, OPENRIG_SENDER);
      expect(repo.getById(notice)!.lastNudgeResult).toBe("ok");
      expect(await findingsFor(notice)).toHaveLength(0);
    } finally {
      deliver.mockRestore();
      classify.mockRestore();
    }
  });

  it("DEFAULT ORCHESTRATOR RESOLUTION: production identity shapes resolve through the durable session binding — dotted logical ids, dash-form canonical sessions, no string derivation", async () => {
    // The live-fleet shape (a review fix round): `orch-lead@r` binds a node whose
    // logical_id is `orch.lead` — the two forms are defined independently; the durable
    // link is the sessions-table binding, never a string transform.
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig1', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-orch', 'rig1', 'orch.lead')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id) VALUES ('n-worker', 'rig1', 'worker.b2')").run();
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-orch', 'n-orch', 'orch-lead@r', 'running')",
    ).run();
    db.prepare(
      "INSERT INTO sessions (id, node_id, session_name, status) VALUES ('s-worker', 'n-worker', 'worker-b2@r', 'running')",
    ).run();
    db.prepare(
      "INSERT INTO edges (id, rig_id, source_id, target_id, kind) VALUES ('e1', 'rig1', 'n-orch', 'n-worker', 'delegates_to')",
    ).run();
    const row = await mkRow("worker-b2@r");
    failNudge(row.qitemId);
    await runSweep({ resolveOrchestrator: undefined }); // exercise the default
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    // The parent's CURRENT canonical session binding — never a synthesized logical_id@rig.
    expect(findings[0]!.destinationSession).toBe("orch-lead@r");
  });

  it("keeps a handoff-and-complete verifiable through successive seat moves and retention (#5093)", async () => {
    const { qitemId } = await mkRow();
    const { created } = await repo.handoffAndComplete({ qitemId, fromSession: "worker@r", toSession: "next@r", nudge: false });
    const check = async () => {
      expect(hasLinkedSuccessor(db, qitemId, "next@r")).toBe(true);
      expect(createLinkedSuccessorLookup(db, [qitemId]).has(qitemId, "next@r")).toBe(true);
      expect(repo.getById(qitemId)?.closureTarget).toBe("next@r");
      expect(repo.getById(qitemId)?.handoffAdvisory).toBeUndefined();
      expect((await runSweep()).result.outcome).toBe("clean");
      expect(await findingsFor(qitemId)).toHaveLength(0);
    };
    for (const [moveId, sourceSession, destinationSession] of [["move:1", "next@r", "other@r"], ["move:2", "other@r", "last@r"]] as const) {
      const moved = repo.moveSeatWorkMembers({ moveId, sourceSession, destinationSession,
        reason: "seat retired", ...repo.planSeatMove(sourceSession) });
      expect(moved).toMatchObject({ outcomes: [{ qitemId: created.qitemId, outcome: "moved" }] });
      await check();
    }
    await repo.update({ qitemId: created.qitemId, actorSession: "last@r", state: "done", closureReason: "no-follow-on" });
    const aged = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(aged, created.qitemId);
    expect(archiveAgedTerminalTransitions(db, { nowIso: new Date().toISOString() }).archivedRows).toBeGreaterThan(0);
    await check();

    // A later move cannot fill in a missing or inconsistent outcome for the first one.
    db.prepare("UPDATE seat_move_outcomes SET detail_json = json_set(detail_json, '$.outcome', 'skipped') WHERE move_id = 'move:1'").run();
    expect(hasLinkedSuccessor(db, qitemId, "next@r")).toBe(false);
    expect(createLinkedSuccessorLookup(db, [qitemId]).has(qitemId, "next@r")).toBe(false);
  });

  it("a moved handoff proves its own closure only, even when row keys collide (#5093)", async () => {
    const { qitemId } = await mkRow();
    const { created } = await repo.handoffAndComplete({ qitemId, fromSession: "worker@r", toSession: "next@r", nudge: false });
    await repo.create({ qitemId: `row:${created.qitemId}`, sourceSession: "sender@r", destinationSession: "next@r",
      body: "another task", nudge: false });
    repo.moveSeatWorkMembers({ moveId: "m1", sourceSession: "next@r", destinationSession: "other@r",
      reason: "seat retired", ...repo.planSeatMove("next@r") });
    expect(repo.getById(created.qitemId)?.destinationSession).toBe("other@r");
    expect(hasLinkedSuccessor(db, qitemId, "next@r")).toBe(true);
    await repo.update({ qitemId, actorSession: "worker@r", state: "in-progress", reopen: true, transitionNote: "check again" });
    await repo.update({ qitemId, actorSession: "worker@r", state: "done", closureReason: "handed_off_to", closureTarget: "next@r" });
    expect(hasLinkedSuccessor(db, qitemId, "next@r")).toBe(false);
    expect(createLinkedSuccessorLookup(db, [qitemId]).has(qitemId, "next@r")).toBe(false);
    expect(repo.getById(qitemId)?.handoffAdvisory?.reason).toBe("no-live-local-successor");
  });

  it("a fallback with a move-like reason after a real seat move still needs a custody check (#5093)", async () => {
    const { qitemId } = await mkRow();
    const { created } = await repo.handoffAndComplete({ qitemId, fromSession: "worker@r", toSession: "next@r", nudge: false });
    repo.moveSeatWorkMembers({ moveId: "m1", sourceSession: "next@r", destinationSession: "other@r",
      reason: "seat retired", ...repo.planSeatMove("next@r") });
    expect(repo.getById(created.qitemId)?.destinationSession).toBe("other@r");
    repo.routeToFallback(created.qitemId, "last@r", "move m1: seat retired");
    expect(hasLinkedSuccessor(db, qitemId, "next@r")).toBe(false);
    expect(createLinkedSuccessorLookup(db, [qitemId]).has(qitemId, "next@r")).toBe(false);
    expect(repo.getById(qitemId)?.handoffAdvisory?.reason).toBe("no-live-local-successor");
    await runSweep();
    expect(await findingsFor(qitemId)).toHaveLength(1);
  });

  // ——— S02 detector-family continuation (row c2172d32): a host-qualified target written by
  // the cross-host close is proof-at-write (routes/queue.ts creates the successor on the
  // registered host FIRST and closes second), and a manual registered-host read earns a
  // durable custody-verified disposition. Both silence the eternal verification-required
  // refresh; unregistered hosts and unverified local misses stay the honest indeterminate
  // class, and true local dangling detection plus auto-close are preserved.

  it("TRUSTED HOST-QUALIFIED: the real cross-host close's derived key on a REGISTERED host is custody evidence at write time — no finding", async () => {
    // The exact write the forwarding route performs AFTER its successor-create
    // succeeded (routes/queue.ts: forwardQueueWrite first, close second): the
    // deterministic derived successor id + the host qualifier + handed_off_to.
    const row = await mkRow();
    const derived = deriveCrossHostSuccessorId(row.qitemId, "next@r2", "mock-parent");
    repo.closeCrossHostHandoffSource({
      qitemId: row.qitemId,
      fromSession: "worker@r",
      toSession: "next@r2",
      closureTarget: `${derived}@mock-parent`,
      terminalState: "handed-off",
    });
    await runSweep({ isRegisteredHost: (h: string) => h === "mock-parent" });
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("FORGED HOST-QUALIFIED IS NOT TRUSTED: a generic close writing a registered-host-shaped target without the derived key stays verification-required", async () => {
    // The generic update route accepts arbitrary closureTarget — a registered
    // host SUFFIX alone is syntax, not forward provenance. Only the id the
    // cross-host close derives from (source row, handed_off_to, host) counts.
    const row = await mkRow();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: "qitem-xh-0123456789abcdef@mock-parent",
    });
    await runSweep({ isRegisteredHost: (h: string) => h === "mock-parent" });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain("qitem-xh-0123456789abcdef@mock-parent");
    expect(findings[0]!.body).toMatch(/verification.required|indeterminate/i);
  });

  it.each(["done", "handed-off"] as const)("DISPOSITION SURVIVES RETENTION: verified custody remains quiet after archiving (%s)", async (state) => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon04";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state,
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${missing} confirmed on the parent host`,
    });
    // Age every transition past the 30-day window and run the SHIPPED archiver —
    // the actual retention mechanism, not a simulation of it.
    const aged = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(aged, row.qitemId);
    const archived = archiveAgedTerminalTransitions(db, { nowIso: new Date().toISOString() });
    expect(archived.archivedRows).toBeGreaterThan(0);
    const activeLeft = db
      .prepare("SELECT COUNT(*) AS n FROM queue_transitions WHERE qitem_id = ?")
      .get(row.qitemId) as { n: number };
    expect(activeLeft.n).toBe(0); // the disposition is GONE from the active table

    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("UNREGISTERED HOST STAYS INDETERMINATE: an unknown host qualifier still earns a verification-required finding with honest wording", async () => {
    const row = await mkRow();
    const foreign = "qitem-xh-fedcba9876543210@vps-unknown";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: foreign,
    });
    await runSweep({ isRegisteredHost: (h: string) => h === "mock-parent" });
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(foreign);
    expect(findings[0]!.body).toMatch(/verification.required|indeterminate/i);
    expect(findings[0]!.body).not.toMatch(/does not exist|dangling/i);
    expect(findings[0]!.summary).toMatch(new RegExp(`^Custody not checked on host vps-unknown for ${row.qitemId} \\(\\d+ min\\)$`));
  });

  it("CUSTODY-VERIFIED DISPOSITION: a durable custody-verified note on the closed row silences the bare-id local miss", async () => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon01";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${missing} confirmed on the parent host via OPENRIG_URL read`,
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it.each(["", ".", ",", ";", ":", ")"])("CUSTODY PUNCTUATION: a closing note accepts the exact target followed by %j", async (punctuation) => {
    const row = await mkRow();
    const target = "qitem-20990101000000-punctuation@remote-host";
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done",
      closureReason: "handed_off_to", closureTarget: target,
      transitionNote: `custody-verified: ${target}${punctuation} registered-host read confirmed the successor` });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it.each(["x.", ".other.", ":123)"])("CUSTODY PUNCTUATION: extra target characters %j do not verify a prefix", async (suffix) => {
    const row = await mkRow();
    const target = "qitem-20990101000000-punctuation@remote-host";
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done",
      closureReason: "handed_off_to", closureTarget: target,
      transitionNote: `custody-verified: ${target}${suffix} registered-host read confirmed another successor` });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("CUSTODY PUNCTUATION: a shortened target is not an exact target", async () => {
    const row = await mkRow();
    const target = "qitem-20990101000000-punctuation@remote-host";
    repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "done",
      closureReason: "handed_off_to", closureTarget: target,
      transitionNote: `custody-verified: ${target.slice(0, -1)}. checked elsewhere` });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("DISPOSITION CLOSES THE OPEN FINDING: verification landing after the finding minted auto-closes it on the next sweep, and the finding taught the recipe", async () => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon02";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await runSweep();
    const open = (await findingsFor(row.qitemId))[0]!;
    expect(open.state).toBe("pending");
    // The finding body teaches how to record the verification durably.
    expect(open.body).toContain("custody-verified:");

    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${missing} confirmed on the parent host`,
    });
    // A fresh ladder marker on the closed row must not keep this finding open either: the
    // custody disposition, not a ladder marker, is what resolved it.
    const mod = await sweepMod();
    repo.update({
      qitemId: row.qitemId,
      actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found`,
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
  });

  it("MIXED COMMA MEMBER TRUST: a fan-out with one disposition-verified member and one local miss names only the unresolved member", async () => {
    // The realistic legacy shape: a comma fan-out whose verified member earned a
    // durable disposition (comma lists come from legacy/generic closes; the
    // cross-host close path writes exactly one derived target, never a list).
    const row = await mkRow();
    const missing = "qitem-local-missing2";
    const verified = "qitem-local-verified1";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${missing},${verified}`,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${verified} confirmed on the parent host`,
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    // The verification-targets checklist renders each member as "- <target>"; the
    // verified member must be absent THERE. (The body's last-transition line echoes
    // the custody-verified note verbatim, so a bare not-contains on the id would
    // fail on the disposition's own honest echo.)
    expect(findings[0]!.body).toContain(`- ${missing}`);
    expect(findings[0]!.body).not.toContain(`- ${verified}`);
  });

  it("DISPOSITION IS EXACT: a custody-verified note naming a DIFFERENT target silences nothing", async () => {
    const row = await mkRow();
    const missing = "qitem-20990101000000-precon03";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: qitem-20990101000000-otherrow confirmed elsewhere",
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(missing);
  });

  it("DISPOSITION NAMED ANYWHERE: a custody-verified note that names the target later in its prose silences it (#2841)", async () => {
    const row = await mkRow();
    const missing = "qitem-29990101000000-precon04";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: return-channel create echoed ${missing} pending at next@r`,
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("DISPOSITION IS PER NOTE: only the note's first target-naming word counts, so a later mention of another target keeps its finding (#2841)", async () => {
    const row = await mkRow();
    const verifiedTarget = "qitem-29990101000000-precon06";
    const pendingTarget = "qitem-29990101000000-precon07";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${verifiedTarget},${pendingTarget}`,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: ${verifiedTarget} ok; ${pendingTarget} still pending`,
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(`- ${pendingTarget}\n`);
    expect(findings[0]!.body).not.toContain(`- ${verifiedTarget}\n`);
  });

  it("DISPOSITION COMMA WORD: a first target-naming word that is a comma list verifies every member (#2841)", async () => {
    const row = await mkRow();
    const first = "qitem-29990101000000-precon08";
    const second = "qitem-29990101000000-precon09";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: `${first},${second}`,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: `custody-verified: checked ${first},${second} on the parent host`,
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("DISPOSITION RECIPE IS EXACT: the finding prints each target's own note, ready to record (#2841)", async () => {
    const row = await mkRow();
    const missing = "qitem-29990101000000-precon05";
    repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "done",
      closureReason: "handed_off_to",
      closureTarget: missing,
    });
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(`rig queue update ${row.qitemId} --note "custody-verified: ${missing} <how verified>"`);
  });

  it("SHIPPED DEFAULTS: cadence 300s, unclaimed age 60min, and maxRowsPerPass 200 on the daemon config surface, twinned in the module constants", async () => {
    const mod = await sweepMod();
    expect(mod.DEFAULT_STUCK_SWEEP_INTERVAL_SECONDS).toBe(300);
    expect(mod.DEFAULT_STUCK_SWEEP_UNCLAIMED_AGE_MINUTES).toBe(60);
    expect(mod.DEFAULT_STUCK_SWEEP_MAX_ROWS_PER_PASS).toBe(200);
    const missingConfig = `/tmp/openrig-s02-missing-${process.pid}-${Date.now()}.json`;
    const store = new SettingsStore(missingConfig);
    expect(store.resolveOne("queue.stuck_sweep_interval_seconds" as never)).toMatchObject({
      value: 300,
      source: "default",
    });
    expect(store.resolveOne("queue.stuck_sweep_unclaimed_age_minutes" as never)).toMatchObject({
      value: 60,
      source: "default",
    });
    expect(store.resolveOne("queue.stuck_sweep_max_rows_per_pass" as never)).toMatchObject({
      value: 200,
      source: "default",
    });
  });
});

// #318: a generic close to a seat address (e.g. state=done closure_reason=handed_off_to
// closure_target=next@r) without a linked local successor must be swept as a dangling closure.
// Transactional handoffs (which atomically create linked successors) and explicit repairs
// (creating a linked successor or reopening) are respected and not flagged / auto-close the finding.
describe.each(["done", "handed-off"] as const)("#318 seat-target closure without successor (%s)", (closureState) => {
  let db: Database.Database;
  let repo: QueueRepository;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
    });
  });
  afterEach(() => {
    db.close();
  });

  async function mkRow(dest = "worker@r"): Promise<QueueItem> {
    return repo.create({ sourceSession: "sender@r", destinationSession: dest, body: "work" });
  }

  async function runSweep(overrides: Record<string, unknown> = {}) {
    const mod = await sweepMod();
    const status = mod.createStuckSweepStatus();
    const result = await mod.runStuckSweep({
      db,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60,
      log: () => {},
      isRegisteredHost: () => false,
      ...overrides,
    });
    return { mod, status, result };
  }

  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    const all = repo.list({ limit: 500 });
    return all.filter(
      (i) =>
        (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG) &&
        (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)),
    );
  }

  it("GENERIC SEAT-TARGET CLOSE WITHOUT SUCCESSOR: swept as dangling-closure with successor-verification-required", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("findings");
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!).toMatchObject({
      state: "pending",
      destinationSession: "worker@r",
    });
    expect(findings[0]!.summary).toMatch(new RegExp(`^Custody not checked: no successor of ${row.qitemId} in this store \\(\\d+ min\\)$`));
    expect(findings[0]!.body).toContain("- next@r");
    expect(findings[0]!.body).toContain("OPENRIG_URL=<registered-host> rig queue list --destination next@r");
    expect(findings[0]!.body).toContain(`--note "custody-verified: next@r <how verified>"`);
    expect(findings[0]!.tags).toContain(`stuck-sweep:dangling-closure:${row.qitemId}`);
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
    expect(repo.getById(row.qitemId)?.state).toBe(closureState);
    expect(repo.list({ destinationSession: "next@r" })).toHaveLength(0);
  });

  it("TRANSACTIONAL HANDOFF: repo.handoff to a seat target creates linked successor in same txn — zero findings", async () => {
    const row = await mkRow();
    await repo.handoff({
      qitemId: row.qitemId,
      fromSession: "worker@r",
      toSession: "next@r",
      nudge: false,
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("TRANSACTIONAL HANDOFF-AND-COMPLETE: repo.handoffAndComplete to a seat target creates linked successor in same txn — zero findings", async () => {
    const row = await mkRow();
    await repo.handoffAndComplete({
      qitemId: row.qitemId,
      fromSession: "worker@r",
      toSession: "next@r",
      nudge: false,
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("EXPLICIT SUCCESSOR WITH LINEAGE: successor created with chainOfRecord before generic close is not flagged", async () => {
    const row = await mkRow();
    await repo.create({
      sourceSession: "worker@r",
      destinationSession: "next@r",
      body: "follow-on",
      chainOfRecord: [row.qitemId],
      nudge: false,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("UNRELATED ITEM FOR SAME SEAT DOES NOT SUPPRESS: row for next@r without lineage to source leaves it flagged", async () => {
    const row = await mkRow();
    await repo.create({
      sourceSession: "other@r",
      destinationSession: "next@r",
      body: "unrelated obligation",
      nudge: false,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain("- next@r");
  });

  it("SELF TARGET DOES NOT SUPPRESS: closureTarget = row.qitemId leaves it flagged", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: row.qitemId,
    });

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain(`- ${row.qitemId}`);
  });

  it("EXPLICIT SUCCESSOR TARGETED BY QITEM ID: successor targeted by qitemId is not flagged", async () => {
    const row = await mkRow();
    const successor = await repo.create({
      sourceSession: "worker@r",
      destinationSession: "next@r",
      body: "follow-on",
      chainOfRecord: [row.qitemId],
      nudge: false,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: successor.qitemId,
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("REMOTE CUSTODY NOTE SILENCES SEAT TARGET: custody-verified note on source row prevents finding", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: next@r confirmed on parent host via OPENRIG_URL read",
    });

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("DISPOSITION AUTO-CLOSES OPEN FINDING: remote verification note appended after finding mints auto-resolves on next sweep", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await runSweep();
    const open = (await findingsFor(row.qitemId))[0]!;
    expect(open.state).toBe("pending");

    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: next@r confirmed on remote host",
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]).toMatchObject({
      state: "done",
      closureReason: "no-follow-on",
    });
  });

  it("LOCAL REPAIR BY CREATING SUCCESSOR: creating linked successor auto-resolves open finding on next sweep", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);

    await repo.create({
      sourceSession: "worker@r",
      destinationSession: "next@r",
      chainOfRecord: [row.qitemId],
      body: "repaired successor",
      nudge: false,
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("done");
  });

  it("LOCAL REPAIR BY REOPEN: reopening source row auto-resolves open finding on next sweep", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    await runSweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);

    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: "in-progress",
      reopen: true,
      transitionNote: "reopened to repair missing successor",
    });
    const next = await runSweep();
    expect(next.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("done");
  });

  it("MIXED COMMA FAN-OUT WITH SEAT TARGET: reports only unresolved seat member when one member has successor", async () => {
    const row = await mkRow();
    await repo.create({
      sourceSession: "worker@r",
      destinationSession: "local-valid@r",
      chainOfRecord: [row.qitemId],
      body: "local valid",
      nudge: false,
    });
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "local-valid@r,missing-seat@r",
    });

    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.body).toContain("- missing-seat@r");
    expect(findings[0]!.body).not.toContain("- local-valid@r");
  });

  it("SKIP RECORDED HANDOFF: an internal handoff owner keeps the successor-history fast path", async () => {
    const row = await mkRow();
    db.prepare(
      "UPDATE queue_items SET state = 'handed-off', handed_off_to = 'next@r', closure_reason = 'handed_off_to', closure_target = 'next@r' WHERE qitem_id = ?"
    ).run(row.qitemId);

    const { result } = await runSweep();
    expect(result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);
  });

  it("bounds custody candidates with the existing time and row-id indexes", async () => {
    const prepare = vi.spyOn(db, "prepare");
    try {
      await runSweep();
      const sql = prepare.mock.calls.find(([query]) => query.includes("WITH custody_candidates"))?.[0];
      expect(sql).toBeDefined();
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(new Date().toISOString(), "[]") as Array<{ detail: string }>;
      expect(plan.some(row => row.detail.includes("idx_queue_items_ts_updated (ts_updated>?)"))).toBe(true);
      expect(plan.some(row => row.detail.includes("(qitem_id=?)"))).toBe(true);
      expect(plan.some(row => row.detail.startsWith("SCAN queue_items"))).toBe(false);
    } finally { prepare.mockRestore(); }
  });

  it("UPGRADE / RECENT WINDOW: closure outside the custody window gives no finding; closure inside window is flagged", async () => {
    const oldRow = await mkRow();
    await repo.update({
      qitemId: oldRow.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    // Age oldRow to 48 hours ago (outside 24h window)
    const oldTime = new Date(Date.now() - 48 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(oldTime, oldRow.qitemId);

    const recentRow = await mkRow();
    await repo.update({
      qitemId: recentRow.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    // Age recentRow to 2 hours ago (inside 24h window)
    const recentTime = new Date(Date.now() - 2 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(recentTime, recentRow.qitemId);

    const { result } = await runSweep();
    expect(result.outcome).toBe("findings");
    expect(await findingsFor(oldRow.qitemId)).toHaveLength(0);
    expect(await findingsFor(recentRow.qitemId)).toHaveLength(1);
  });

  it("processes deferred custody rows after they age out of the collection window", async () => {
    const now = new Date();
    const first = await mkRow();
    const second = await mkRow();
    const historical = await mkRow();
    const updateTime = db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?");
    for (const [row, minutesAgo] of [[first, 1439], [second, 1438], [historical, 1441]] as const) {
      await repo.update({
        qitemId: row.qitemId,
        actorSession: "worker@r",
        state: closureState,
        closureReason: "handed_off_to",
        closureTarget: "next@r",
      });
      updateTime.run(new Date(now.getTime() - minutesAgo * 60_000).toISOString(), row.qitemId);
    }

    const { result: firstPass } = await runSweep({ now, maxRowsPerPass: 1 });
    expect(firstPass.deferredCount).toBe(1);
    expect(await findingsFor(first.qitemId)).toHaveLength(1);
    expect(await findingsFor(second.qitemId)).toHaveLength(0);

    await runSweep({ now: new Date(now.getTime() + 5 * 60_000), maxRowsPerPass: 1 });
    expect(await findingsFor(second.qitemId)).toHaveLength(1);
    expect(await findingsFor(historical.qitemId)).toHaveLength(0);
  });

  it("UPGRADE / RECENT WINDOW: custodyWindowHours in deps overrides the 24h window", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    const pastTime = new Date(Date.now() - 36 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(pastTime, row.qitemId);

    // Outside 24h window -> clean
    const sweepDefault = await runSweep();
    expect(sweepDefault.result.outcome).toBe("clean");
    expect(await findingsFor(row.qitemId)).toHaveLength(0);

    // Inside overridden 48h window -> flagged
    const sweepCustom = await runSweep({ custodyWindowHours: 48 });
    expect(sweepCustom.result.outcome).toBe("findings");
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("UPGRADE / RECENT WINDOW: open finding remains active and monitored after window elapses until resolved", async () => {
    const row = await mkRow();
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "worker@r",
      state: closureState,
      closureReason: "handed_off_to",
      closureTarget: "next@r",
    });
    // First sweep within window creates finding
    await runSweep();
    const findings = await findingsFor(row.qitemId);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.state).toBe("pending");

    // Age row past window (e.g. 30 hours ago)
    const pastTime = new Date(Date.now() - 30 * 3_600_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_updated = ? WHERE qitem_id = ?").run(pastTime, row.qitemId);

    // Finding is NOT closed simply because time passed; it is refreshed
    const secondSweep = await runSweep();
    expect(secondSweep.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "refreshed",
    }));
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("pending");

    // Once resolved, it closes
    await repo.update({
      qitemId: row.qitemId,
      actorSession: "verifier@r",
      transitionNote: "custody-verified: next@r confirmed",
    });
    const thirdSweep = await runSweep();
    expect(thirdSweep.result.findings).toContainEqual(expect.objectContaining({
      kind: "dangling-closure",
      qitemId: row.qitemId,
      action: "closed",
    }));
    expect((await findingsFor(row.qitemId))[0]!.state).toBe("done");
  });

  it("RECIPE COMMAND: verificationCommand generates --destination for seat targets", async () => {
    const { mod } = await runSweep();
    expect(mod.verificationCommand("next@r")).toBe("OPENRIG_URL=<registered-host> rig queue list --destination next@r");
    expect(mod.verificationCommand("qitem-123")).toBe("OPENRIG_URL=<registered-host> rig queue show qitem-123");
    expect(mod.verificationCommand("(unspecified)")).toBe("OPENRIG_URL=<registered-host> rig queue list");
  });
});

// #514: an ask already POSTED to a registered human in its current delivery episode is waiting on
// that human, not stuck. The unclaimed net must not raise a finding for it (which would post the
// human a second time), and the waiting view must not promise that sweep.
describe("#514 unclaimed sweep and a pending ask posted to a registered human", () => {
  const OWNER = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external",
    connectorBindings: [{ connector: "slack", ref: "U0OWNER", primary: true }], prefs: {} } as unknown as HumanFragment;
  // Each is reached in Slack, as a posted receipt needs: nothing is posted to a person with no connector binding.
  const human = (entityId: string) => ({ entityId, class: "human", displayName: entityId, address: `${entityId}@external`,
    connectorBindings: [{ connector: "slack", ref: `U-${entityId}`, primary: true }], prefs: {} }) as unknown as HumanFragment;
  const ALPHA = human("human-alpha");
  const BETA = human("human-beta");
  // A registered human whose id has no human- prefix: its canonical alias (owner@kernel) cannot carry an intent.
  const PLAIN = human("owner");
  // Feed-only correspondence owes no Slack post; a missing delivery must not obscure the unclaimed net.
  const READER: HumanFragment = { entityId: "human-reader", class: "human", displayName: "Reader",
    address: "human-reader@external", connectorBindings: [], prefs: {} };
  let db: Database.Database;
  let repo: QueueRepository;
  let registeredHumans: HumanFragment[];
  let registryAvailable: boolean;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    registeredHumans = [OWNER, ALPHA, BETA, PLAIN, READER];
    registryAvailable = true;
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => registryAvailable
        ? { ok: true as const, entities: registeredHumans }
        : { ok: false as const, error: "fixture registry outage" },
      transport: { send: async () => ({ ok: true, verified: true }) },
    });
  });
  afterEach(() => { db.close(); });

  async function ask(destinationSession = "human-owner@external"): Promise<QueueItem> {
    return repo.create({ sourceSession: "asker@r", destinationSession, body: "Pick option A or B", summary: "A or B?",
      evidenceRef: "rig queue show qitem-fixture", humanIntent: "decision", humanAlert: true } as never);
  }
  const currentKey = (id: string) => `${id}:${repo.transitionLog.latestOwnerNotificationForQitem(id)!.transitionId}`;
  const receipt = (id: string, kind: "posted" | "transport-failed", key = currentKey(id)) => repo.update({
    qitemId: id, actorSession: "daemon@kernel",
    transitionNote: `slack-owner-notification-${kind} notification_key=${key} level=ALERT ${kind === "posted" ? "message_ts=1.2" : "detail=http-500"}`,
  });
  /** Fixture aging of existing facts: the row and every transition move back by `minutes`. */
  function age(id: string, minutes = 61): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, id);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, id);
  }
  async function sweep() {
    const mod = await sweepMod();
    return mod.runStuckSweep({ db, queueRepo: repo, status: mod.createStuckSweepStatus(), resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
  }
  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    return repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG)
      && (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)));
  }

  it.each([
    ["park", "never-posted"], ["park", "transport-failed"],
    ["direct", "never-posted"], ["direct", "transport-failed"],
  ] as const)("#1679 %s %s identifies the human notice and routes its recovery to the asking agent", async (shape, outcome) => {
    repo.attachTransport({ send: async () => ({ ok: true, verified: false }) }); // recorded unconfirmed wake becomes claimed on pickup
    const row = shape === "direct" ? await ask() : await repo.create({
      sourceSession: "asker@r", destinationSession: "worker@r", body: "work",
    });
    if (shape === "park") {
      repo.claim({ qitemId: row.qitemId, destinationSession: "worker@r" });
      await repo.update({ qitemId: row.qitemId, actorSession: "worker@r", state: "blocked",
        blockedOn: "human-owner@kernel", summary: "Owner decision", evidenceRef: "rig queue show qitem-fixture" });
    }
    if (shape === "park" && outcome === "transport-failed") await repo.update({ qitemId: row.qitemId, actorSession: "worker@r",
      transitionNote: "wake-attempt: 1 prior agent wake" }); // an old wake ladder cannot hide the human notice
    if (outcome === "transport-failed") receipt(row.qitemId, "transport-failed");
    // Age the notice alone: no unrelated unclaimed/overdue condition is introduced.
    const episode = repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)!;
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE transition_id = ?")
      .run(new Date(Date.now() - 5 * 60_000).toISOString(), episode.transitionId);
    expect(repo.findUndelivered().find((r) => r.qitemId === row.qitemId)?.deliveryOutcome).toBe(outcome);
    const before = repo.getById(row.qitemId)!;
    const storedBefore = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    if (shape === "park") expect(before.lastNudgeResult).toBe("claimed");
    await sweepMod().then((mod) => mod.runStuckSweep({ db, queueRepo: repo,
      resolveOrchestrator: () => "advisor@r", unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false }));
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toMatchObject({ destinationSession: shape === "park" ? "worker@r" : "asker@r" });
    expect(finding!.body).toContain("undelivered-human-notice");
    expect(finding!.body).toContain(`human notice ${outcome}`);
    expect(finding!.body).toContain(shape === "park" ? "human-owner@kernel" : "human-owner@external");
    expect(finding!.body).not.toContain("wake failed");
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(storedBefore);
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
    receipt(row.qitemId, "posted");
    await sweep();
    expect(repo.getById(finding!.qitemId)?.state).toBe("done");
    expect(repo.getById(row.qitemId)?.state).toBe(shape === "park" ? "blocked" : "pending");
  });

  // human-owner@kernel is the registry alias form (canonical member name = entity id).
  it.each(["human-owner@external", "human-owner@kernel"])("a %s ask with a POSTED receipt for its current episode gets no finding and stays the human's open decision", async (destination) => {
    const row = await ask(destination);
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    await sweep();
    expect(await findingsFor(row.qitemId)).toEqual([]);
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", sourceSession: "asker@r", destinationSession: destination });
    expect(repo.listAttention({ destinationSession: destination }).map((i) => i.qitemId)).toContain(row.qitemId);
  });

  it.each(["human-owner@external", "human-owner@kernel"])("the waiting view of a POSTED %s ask does not promise the unclaimed sweep", async (destination) => {
    const row = await ask(destination);
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    const backstop = repo.waitingView(row.qitemId)!.nextBackstop;
    expect(backstop.mechanism).not.toContain("queue-stuck-sweep:unclaimed");
    expect(backstop).toMatchObject({ owner: destination, dueAt: null, intervalSeconds: null });
  });

  it("an agent's unclaimed row still gets its finding, and its waiting view still names the sweep", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "work" });
    age(row.qitemId);
    expect(repo.waitingView(row.qitemId)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("an unclaimed finding says when the seat can't be read, and doesn't when it can", async () => {
    const unread = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "work" });
    age(unread.qitemId);
    await sweep();
    expect((await findingsFor(unread.qitemId))[0]!.body).toContain("; owner activity unknown (can't read the seat)");

    repo.attachActivityReader(() => ({ activity: "idle", needsInput: { count: 0, reason: null } } as never));
    const read = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "more work" });
    age(read.qitemId);
    await sweep();
    const [finding] = await findingsFor(read.qitemId);
    expect(finding!.body).toContain("actionable with a destination and unclaimed for");
    expect(finding!.body).not.toContain("can't read the seat");
  });

  it("a person's unposted ask gets its unclaimed finding without the seat clause: a person has no seat to read", async () => {
    const row = await ask();
    age(row.qitemId);
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding!.body).toContain("actionable with a destination and unclaimed for");
    expect(finding!.body).not.toContain("can't read the seat");
  });

  it.each(["never-posted", "transport-failed"] as const)("a %s human ask keeps its existing finding", async (outcome) => {
    const row = await ask();
    if (outcome === "transport-failed") receipt(row.qitemId, "transport-failed");
    age(row.qitemId);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
    expect(repo.waitingView(row.qitemId)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("a posted-looking note on an ask with no current human episode (unregistered @external) does not suppress the finding", async () => {
    const row = await ask("stranger@external");
    expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)).toBeFalsy();
    receipt(row.qitemId, "posted", `${row.qitemId}:0`);
    age(row.qitemId);
    // deliveryOutcomeFor keeps its legacy row-scoped fallback; that is not a current human episode.
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("posted");
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("a POSTED receipt for an earlier episode cannot suppress a newer, unposted one (the predicate and view pin it; the finding may be either half's)", async () => {
    const row = await ask();
    receipt(row.qitemId, "posted");
    const firstKey = currentKey(row.qitemId);
    await repo.update({ qitemId: row.qitemId, actorSession: "asker@r", state: "blocked", blockedOn: "human-owner@external",
      transitionNote: "parked on the owner" } as never);
    await repo.update({ qitemId: row.qitemId, actorSession: "asker@r", state: "pending", transitionNote: "back to pending" } as never);
    expect(currentKey(row.qitemId)).not.toBe(firstKey);
    age(row.qitemId);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("never-posted");
    // The finding below may come from the undelivered half; the episode scoping itself is pinned here.
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    expect(repo.waitingView(row.qitemId)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("an open finding for an ask that is later POSTED closes through the normal path; the ask stays open", async () => {
    const row = await ask();
    age(row.qitemId);
    await sweep();
    const [finding] = await findingsFor(row.qitemId);
    expect(finding).toBeDefined();
    receipt(row.qitemId, "posted");
    const second = await sweep();
    expect(second.findings).toContainEqual(expect.objectContaining({ findingQitemId: finding!.qitemId, action: "closed" }));
    expect(repo.getById(finding!.qitemId)).toMatchObject({ state: "done", closureReason: "no-follow-on" });
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", destinationSession: "human-owner@external" });
    expect(repo.transitionLog.listForQitem(finding!.qitemId).at(-1)).toMatchObject({
      state: "done", actorSession: "stuck-sweep@system", closureReason: "no-follow-on",
    });
  });

  const unclaimedFinding = async (qitemId: string) => (await findingsFor(qitemId))
    .filter((f) => (f.tags ?? []).includes(`stuck-sweep:unclaimed-obligation:${qitemId}`));

  function bindHumanPane(destination: string): void {
    // Isolated topology fixture, as in seedLeadSeat: no native session or pane is contacted.
    const member = destination.split("@")[0]!;
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-reader', 'kernel')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-reader', 'rig-reader', ?, 'terminal', '/tmp')").run(member);
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status, created_at) VALUES ('sess-reader', 'node-reader', ?, 'running', '2026-11-05 00:00:00')").run(destination);
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-reader', 'node-reader', 'tmux', ?, '%1')").run(destination);
    // Distinguish explicit fixture binding from the empty-topology legacy fallback.
    expect(repo.classifyDestinationOf("unbound-fixture@kernel").class).toBe("unroutable");
    expect(repo.classifyDestinationOf(destination).class).toBe("pane-bound");
  }

  function bindAskingAgentPane(): void {
    db.prepare("INSERT INTO rigs (id, name) VALUES ('rig-asker', 'r')").run();
    db.prepare("INSERT INTO nodes (id, rig_id, logical_id, runtime, cwd) VALUES ('node-asker', 'rig-asker', 'asker', 'codex', '/tmp')").run();
    db.prepare("INSERT INTO sessions (id, node_id, session_name, status) VALUES ('sess-asker', 'node-asker', 'asker@r', 'running')").run();
    db.prepare("INSERT INTO bindings (id, node_id, attachment_type, tmux_session, tmux_pane) VALUES ('bind-asker', 'node-asker', 'tmux', 'asker@r', '%2')").run();
    expect(repo.classifyDestinationOf("asker@r").class).toBe("pane-bound");
  }

  const recoveriesFor = (id: string) => repo.list({ limit: 500 })
    .filter((item) => item.tags?.includes(`recovery-for:${id}`));

  it.each([
    { destination: "human-reader@external", transport: "gateway-routable" },
    { destination: "human-reader@kernel", transport: "pane-bound" },
  ])("keeps an aged informational update readable at $destination without creating recovery work", async ({ destination, transport }) => {
    if (transport === "pane-bound") bindHumanPane(destination);
    expect(repo.classifyDestinationOf(READER.address)).toMatchObject({ class: "gateway-routable", resolvedHuman: READER.address });
    expect(repo.classifyDestinationOf(destination).class).toBe(transport);
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: destination,
      body: "The requested build finished. No action or decision is needed.", summary: "Build finished",
      evidenceRef: "https://example.test/build", humanIntent: "update", nudge: false });
    age(row.qitemId);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(before).toBeDefined();
    // This person uses the Feed, so there is no missing Slack delivery to recover.
    expect(repo.deliveryOutcomeFor(row.qitemId)).toBeNull();
    const result = await sweep();
    expect(result.outcome, result.error).not.toBe("failed");
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(before);
    expect(repo.list({ destinationSession: destination }).find((item) => item.qitemId === row.qitemId))
      .toMatchObject({ body: row.body, state: "pending", humanIntent: "update" });
    expect(await findingsFor(row.qitemId)).toEqual([]);
  });

  it.each([
    { destination: "human-reader@external", interruption: "removed" },
    { destination: "human-reader@kernel", interruption: "removed" },
    { destination: "human-reader@external", interruption: "outage" },
    { destination: "human-reader@kernel", interruption: "outage" },
  ])("PR5-F1 closes only obsolete claim work after $interruption registration recovers at $destination", async ({ destination, interruption }) => {
    if (destination.endsWith("@kernel")) bindHumanPane(destination);
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: destination,
      body: "Build finished; no action needed.", summary: "Build status", evidenceRef: "https://example.test/build",
      humanIntent: "update", nudge: false });
    age(row.qitemId);
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(stored).toBeDefined();
    if (interruption === "removed") registeredHumans = registeredHumans.filter((person) => person.entityId !== READER.entityId);
    else registryAvailable = false;
    const initial = await sweep();
    expect(initial.outcome, initial.error).not.toBe("failed");
    const [finding] = await unclaimedFinding(row.qitemId);
    expect(finding).toMatchObject({ state: "pending" });
    // Reading an unresolved or subsequently registered source cannot close recovery work.
    repo.waitingView(row.qitemId);
    expect(repo.getById(finding!.qitemId)?.state).toBe("pending");
    registeredHumans = [OWNER, ALPHA, BETA, PLAIN, READER];
    registryAvailable = true;
    const beforeRead = db.serialize();
    expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", humanIntent: "update" });
    expect(repo.list({ destinationSession: destination }).map((item) => item.qitemId)).toContain(row.qitemId);
    repo.waitingView(row.qitemId);
    expectSameBytes(db.serialize(), beforeRead);
    expect(repo.getById(finding!.qitemId)?.state).toBe("pending");
    const second = await sweep();
    expect(second.outcome, second.error).not.toBe("failed");
    expect.soft(second.findings, "F1: sweep closes obsolete unclaimed finding").toContainEqual(
      expect.objectContaining({ kind: "unclaimed-obligation", findingQitemId: finding!.qitemId, action: "closed" }));
    expect.soft(repo.getById(finding!.qitemId), "F1: recovery is terminal without claiming correspondence")
      .toMatchObject({ state: "done", closureReason: "no-follow-on" });
    const resolution = repo.listTransitions(finding!.qitemId).at(-1)?.transitionNote ?? "";
    expect.soft(resolution, "F1: resolution names informational correspondence").toMatch(/informational|update/i);
    expect.soft(resolution).not.toMatch(/source claimed|human (ask|notification) posted|wake verified/i);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(stored);
    expect(repo.list({ destinationSession: destination }).find((item) => item.qitemId === row.qitemId))
      .toMatchObject({ body: row.body, state: "pending", humanIntent: "update", claimedAt: null });
    expect(repo.deliveryOutcomeFor(row.qitemId)).toBeNull();
  });

  it.each([
    { destination: "human-owner@external", interruption: "removed", outcome: "never-posted" },
    { destination: "human-owner@kernel", interruption: "removed", outcome: "never-posted" },
    { destination: "human-owner@external", interruption: "outage", outcome: "transport-failed" },
    { destination: "human-owner@kernel", interruption: "outage", outcome: "transport-failed" },
  ] as const)("PR2586 represents $outcome delivery after $interruption registration returns at $destination", async ({ destination, interruption, outcome }) => {
    bindAskingAgentPane();
    if (destination.endsWith("@kernel")) bindHumanPane(destination);
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: destination,
      body: "Build finished; no decision needed.", summary: "Build status", evidenceRef: "https://example.test/build",
      humanIntent: "update", nudge: false });
    const notification = repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)!;
    expect(notification).toMatchObject({ ownerNotificationKind: "human-update", ownerNotificationLevel: "NOTICE" });
    const key = currentKey(row.qitemId);
    if (outcome === "transport-failed") await receipt(row.qitemId, "transport-failed", key);
    // An unrelated receipt is not evidence that this current episode reached its person.
    const staleKey = `${row.qitemId}:0`;
    expect(staleKey).not.toBe(key);
    await receipt(row.qitemId, "posted", staleKey);
    age(row.qitemId);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
    if (interruption === "removed") registeredHumans = registeredHumans.filter((person) => person.entityId !== OWNER.entityId);
    else registryAvailable = false;
    expect(repo.deliveryOutcomeFor(row.qitemId)).toBeNull();
    const first = await sweep();
    expect(first.outcome, first.error).not.toBe("failed");
    const initial = recoveriesFor(row.qitemId);
    expect(initial).toHaveLength(1);
    const prior = initial[0]!;
    expect(prior).toMatchObject({ state: "pending", tags: expect.arrayContaining([`stuck-sweep:unclaimed-obligation:${row.qitemId}`]) });
    const originalHistory = repo.listTransitions(prior.qitemId);
    registeredHumans = [OWNER, ALPHA, BETA, PLAIN, READER];
    registryAvailable = true;
    expect(currentKey(row.qitemId)).toBe(key);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(stored).toBeDefined();
    let current: QueueItem | undefined;
    for (const pass of [1, 2]) {
      const result = await sweep();
      expect(result.outcome, result.error).not.toBe("failed");
      const open = recoveriesFor(row.qitemId).filter((item) => ["pending", "in-progress", "blocked"].includes(item.state));
      expect(open, "one live recovery still owns the unresolved delivery").toHaveLength(1);
      const next = open[0]!;
      if (pass === 1) expect(next).toMatchObject({ qitemId: prior.qitemId,
        destinationSession: prior.destinationSession, state: prior.state });
      if (current) expect(next).toMatchObject({ qitemId: current.qitemId, state: current.state,
        destinationSession: current.destinationSession, body: current.body, summary: current.summary });
      current = next;
      expect.soft(current.body, `delivery pass ${pass}: current condition is visible`).toMatch(/^STUCK SWEEP FINDING \(undelivered-human-notice\)/);
      expect.soft(current.summary, `delivery pass ${pass}: its title says so`).toMatch(new RegExp(`^Checked on ${row.qitemId}: notification to its person is unconfirmed \\(\\d+ minutes?\\)$`));
      expect.soft(current.body, `delivery pass ${pass}: current recipient and failure are visible`)
        .toContain(`human notice ${outcome} to ${destination}`);
      expect(repo.getById(row.qitemId)!.waiting!.nextBackstop).toMatchObject({ owner: current.destinationSession,
        mechanism: "queue-recovery:delegated", recovery: { qitemId: current.qitemId, state: current.state } });
      expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
      expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(stored);
      expect(repo.list({ destinationSession: destination }).find((item) => item.qitemId === row.qitemId))
        .toMatchObject({ body: row.body, state: "pending", humanIntent: "update", claimedAt: null });
      const history = repo.getById(prior.qitemId)!;
      if (history.body !== prior.body) expect(history.body).toContain(prior.body);
      expect(repo.listTransitions(prior.qitemId).slice(0, originalHistory.length)).toEqual(originalHistory);
    }
    console.info("PR2586_DELIVERY_TRANSITION", { destination, interruption, outcome, priorOwner: prior.destinationSession,
      currentOwner: current!.destinationSession, currentSummary: current!.summary, currentState: current!.state });
    // Only a real current-episode post ends the notice; registration and stale receipts did not.
    await receipt(row.qitemId, "posted", key);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("posted");
    const posted = await sweep();
    expect(posted.outcome, posted.error).not.toBe("failed");
    expect(recoveriesFor(row.qitemId).filter((item) => ["pending", "in-progress", "blocked"].includes(item.state))).toEqual([]);
    expect(repo.getById(prior.qitemId)).toMatchObject({ state: "done" });
    expect(repo.listTransitions(prior.qitemId).at(-1)).toMatchObject({ state: "done",
      transitionNote: expect.stringContaining("current human ask posted") });
    expect(repo.getById(row.qitemId)).toMatchObject({ body: row.body, state: "pending", humanIntent: "update", claimedAt: null });
  });

  it.each([
    { origin: "sweep", state: "pending" },
    { origin: "sweep", state: "in-progress" },
    { origin: "sweep", state: "blocked" },
    { origin: "authored", state: "pending" },
    { origin: "authored", state: "in-progress" },
    { origin: "authored", state: "blocked" },
  ] as const)("PR2586 preserves $origin recovery custody in $state during the delivery transition", async ({ origin, state }) => {
    bindAskingAgentPane();
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: OWNER.address,
      body: "Build status", summary: "Build status", evidenceRef: "https://example.test/build", humanIntent: "update", nudge: false });
    age(row.qitemId);
    registryAvailable = false;
    if (origin === "authored") await repo.create({ sourceSession: "asker@r", destinationSession: "recovery-owner@r",
      body: "Keep this investigation and its author evidence.", summary: "Investigate delivery", nudge: false,
      tags: [`recovery-for:${row.qitemId}`] });
    const initial = await sweep();
    expect(initial.outcome, initial.error).not.toBe("failed");
    expect(recoveriesFor(row.qitemId)).toHaveLength(1);
    const prior = recoveriesFor(row.qitemId)[0]!;
    if (origin === "sweep") expect(prior.tags).toContain(`stuck-sweep:unclaimed-obligation:${row.qitemId}`);
    else expect(prior.tags).not.toContain("stuck-sweep-finding");
    if (state !== "pending") repo.claim({ qitemId: prior.qitemId, destinationSession: prior.destinationSession });
    if (state === "blocked") await repo.update({ qitemId: prior.qitemId, actorSession: prior.destinationSession,
      state: "blocked", blockedOn: "external:delivery-investigation", transitionNote: "Waiting for the transport investigation" });
    const owned = repo.getById(prior.qitemId)!;
    expect(owned.state).toBe(state);
    const history = repo.listTransitions(prior.qitemId);
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    registryAvailable = true;
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe("never-posted");
    for (const pass of [1, 2]) {
      const result = await sweep();
      expect(result.outcome, result.error).not.toBe("failed");
      const open = recoveriesFor(row.qitemId).filter((item) => ["pending", "in-progress", "blocked"].includes(item.state));
      expect(open, `custody pass ${pass}`).toHaveLength(1);
      expect(open[0]).toMatchObject({ qitemId: owned.qitemId, sourceSession: owned.sourceSession,
        destinationSession: owned.destinationSession, state: owned.state, claimedAt: owned.claimedAt, blockedOn: owned.blockedOn });
      if (origin === "authored") expect(open[0]).toMatchObject({ body: owned.body, summary: owned.summary });
      else if (open[0]!.body !== owned.body) expect(open[0]!.body).toContain(owned.body);
      expect(repo.listTransitions(prior.qitemId).slice(0, history.length)).toEqual(history);
      expect(repo.getById(row.qitemId)!.waiting!.nextBackstop).toMatchObject({ owner: owned.destinationSession,
        recovery: { qitemId: owned.qitemId, state: owned.state } });
      expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(stored);
    }
  });

  it.each([
    { destination: "human-reader@external", delivery: "feed-only" },
    { destination: "human-reader@kernel", delivery: "feed-only" },
    { destination: "human-owner@external", delivery: "posted" },
    { destination: "human-owner@kernel", delivery: "posted" },
  ])("PR5-F2 shows $delivery informational correspondence at $destination without claim or decision promises", async ({ destination, delivery }) => {
    if (destination.endsWith("@kernel")) bindHumanPane(destination);
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: destination,
      body: "Build finished; no decision requested.", summary: "Build status", evidenceRef: "https://example.test/build",
      humanIntent: "update", nudge: false });
    if (delivery === "posted") receipt(row.qitemId, "posted");
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome ?? null).toBe(delivery === "posted" ? "posted" : null);
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(stored).toBeDefined();
    for (const phase of ["before sweep", "after sweep"]) {
      if (phase === "after sweep") {
        const result = await sweep();
        expect(result.outcome, result.error).not.toBe("failed");
      }
      const beforeRead = db.serialize();
      const shown = repo.getById(row.qitemId)!;
      const listed = repo.list({ destinationSession: destination }).find((item) => item.qitemId === row.qitemId)!;
      for (const [surface, view] of [["show", shown.waiting], ["list", listed.waiting], ["waitingView", repo.waitingView(row.qitemId)]] as const) {
        expect(view, `${phase} ${surface}`).toBeDefined();
        expect.soft(view!.nextBackstop, `F2: ${phase} ${surface} has no claim deadline`)
          .toMatchObject({ dueAt: null, intervalSeconds: null });
        expect.soft(view!.nextBackstop.mechanism, `F2: ${phase} ${surface} is correspondence`)
          .not.toMatch(/unclaimed|decision/i);
        expect.soft(view!.laterBackstop?.mechanism ?? "", `F2: ${phase} ${surface} has no later claim promise`).not.toMatch(/unclaimed|decision/i);
      }
      expect(db.serialize().equals(beforeRead), `${phase}: reads must not change any database byte`).toBe(true);
      expect(shown).toMatchObject({ body: row.body, state: "pending", humanIntent: "update", claimedAt: null });
      expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(stored);
      expect(await findingsFor(row.qitemId)).toEqual([]);
    }
  });

  it("keeps a registered informational update visibly held by its canonical seat's typing guard", async () => {
    bindHumanPane("human-reader@kernel");
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "human-reader@kernel",
      body: "Build status", summary: "Build status", evidenceRef: "https://example.test/build", humanIntent: "update", nudge: false });
    repo.recordNudgeAttempt(row.qitemId, "retained:typing_guard");
    age(row.qitemId);
    const stored = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(repo.getById(row.qitemId)!.waiting!.nextBackstop).toMatchObject({ owner: "human-reader@kernel", held: true,
      mechanism: "held by the seat's typing guard", dueAt: null });
    await sweep();
    expect(await findingsFor(row.qitemId)).toEqual([]);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(stored);
  });

  // A request, unlike an update, is an obligation: one to a person reached in Slack with no receipt yet stays eligible.
  it.each(["decision", undefined] as const)("keeps an unclaimed human request eligible with intent %s", async (humanIntent) => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: ALPHA.address,
      body: "Choose option A or B.", summary: "A or B?", evidenceRef: "https://example.test/decision",
      humanIntent, humanAlert: true, nudge: false });
    age(row.qitemId);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(before).toBeDefined();
    const result = await sweep();
    expect(result.outcome, result.error).not.toBe("failed");
    expect(await findingsFor(row.qitemId)).toEqual([expect.objectContaining({ destinationSession: ALPHA.address,
      tags: expect.arrayContaining([`stuck-sweep:unclaimed-obligation:${row.qitemId}`]) })]);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(before);
  });

  // A request to a person with no connector binding is asked on Steering and in the Feed only, where it waits on them;
  // the positive no-binding fact decides that, never a missing delivery.
  it.each(["decision", undefined] as const)("leaves a Feed-only person's unclaimed request with them (intent %s)", async (humanIntent) => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: READER.address,
      body: "Choose option A or B.", summary: "A or B?", evidenceRef: "https://example.test/decision",
      humanIntent, humanAlert: true, nudge: false });
    age(row.qitemId);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    const result = await sweep();
    expect(result.outcome, result.error).not.toBe("failed");
    expect(await findingsFor(row.qitemId)).toEqual([]);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(before);
  });

  it.each([false, true])("keeps an agent obligation eligible (rerouted informational intent: %s)", async (rerouted) => {
    const row = rerouted
      ? await repo.create({ sourceSession: "asker@r", destinationSession: READER.address, body: "Build status",
        summary: "Build status", evidenceRef: "https://example.test/build", humanIntent: "update", nudge: false })
      : await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "Review the build", nudge: false });
    // Direct creates reject humanIntent on agents. Exercise the supported reroute that retains the original intent.
    if (rerouted) repo.routeToFallback(row.qitemId, "worker@r", "Agent follow-up required");
    age(row.qitemId);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(before).toBeDefined();
    expect(repo.getById(row.qitemId)).toMatchObject({ destinationSession: "worker@r", humanIntent: rerouted ? "update" : null });
    const result = await sweep();
    expect(result.outcome, result.error).not.toBe("failed");
    expect(await findingsFor(row.qitemId)).toEqual([expect.objectContaining({ destinationSession: "worker@r",
      tags: expect.arrayContaining([`stuck-sweep:unclaimed-obligation:${row.qitemId}`]) })]);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(before);
  });

  it("does not exempt an update merely because its former human address still looks human", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: READER.address, body: "Build status",
      summary: "Build status", evidenceRef: "https://example.test/build", humanIntent: "update", nudge: false });
    registeredHumans = registeredHumans.filter((person) => person.entityId !== READER.entityId);
    age(row.qitemId);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(before).toBeDefined();
    const result = await sweep();
    expect(result.outcome, result.error).not.toBe("failed");
    expect(await findingsFor(row.qitemId)).toEqual([expect.objectContaining({ destinationSession: READER.address,
      tags: expect.arrayContaining([`stuck-sweep:unclaimed-obligation:${row.qitemId}`]) })]);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(before);
  });

  it.each(["never-posted", "transport-failed"] as const)("still reports a %s informational human notice to its asking agent", async (outcome) => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: OWNER.address, body: "Build status",
      summary: "Build status", evidenceRef: "https://example.test/build", humanIntent: "update", nudge: false });
    if (outcome === "transport-failed") await repo.update({ qitemId: row.qitemId, actorSession: "daemon@kernel",
      transitionNote: `slack-owner-notification-transport-failed notification_key=${currentKey(row.qitemId)} level=NOTICE detail=fixture-http-500` });
    // Five minutes exercises delivery recovery without introducing the sixty-minute unclaimed condition.
    age(row.qitemId, 5);
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
    const before = db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId);
    expect(before).toBeDefined();
    const result = await sweep();
    expect(result.outcome, result.error).not.toBe("failed");
    expect(await findingsFor(row.qitemId)).toEqual([expect.objectContaining({ destinationSession: "asker@r",
      tags: expect.arrayContaining([`stuck-sweep:undelivered-human-notice:${row.qitemId}`]),
      body: expect.stringContaining(`human notice ${outcome}`) })]);
    const [recovery] = await findingsFor(row.qitemId);
    const view = repo.getById(row.qitemId)!.waiting!;
    expect(view.nextBackstop).toMatchObject({ owner: "asker@r", mechanism: "queue-recovery:delegated",
      recovery: { qitemId: recovery!.qitemId, state: "pending" } });
    expect.soft(view.laterBackstop?.mechanism ?? "", "F2: delivery recovery must not retain a later unclaimed promise").not.toContain("unclaimed");
    await sweep();
    expect(repo.getById(recovery!.qitemId)?.state).toBe("pending");
    expect(repo.deliveryOutcomeFor(row.qitemId)?.outcome).toBe(outcome);
    expect(db.prepare("SELECT * FROM queue_items WHERE qitem_id = ?").get(row.qitemId)).toEqual(before);
  });

  it("a row whose wake the seat's level or hold held isn't reported as unclaimed: it's held at the seat, not stuck", async () => {
    const heldRow = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "held at a quiet seat", nudge: false });
    const draftRow = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "held by a draft", nudge: false });
    repo.recordNudgeAttempt(heldRow.qitemId, "retained:typing_guard");
    repo.recordNudgeAttempt(draftRow.qitemId, "retained:draft_aware");
    age(heldRow.qitemId); age(draftRow.qitemId);
    expect(repo.waitingView(heldRow.qitemId)!.nextBackstop).toMatchObject({ held: true });
    await sweep();
    expect(await unclaimedFinding(heldRow.qitemId)).toEqual([]);
    expect(await unclaimedFinding(draftRow.qitemId)).toHaveLength(1); // a draft can clear: still the sweep's
  });

  it("a registered alias without an intent (owner@kernel) is suppressed like its @external address", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "owner@kernel", body: "Pick option A or B",
      summary: "A or B?", evidenceRef: "rig queue show qitem-fixture", humanAlert: true });
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(true);
    await sweep();
    expect(await findingsFor(row.qitemId)).toEqual([]);
  });

  // F1 (review): the latest delivery episode describes a resolution notice, not an unanswered ask to the destination.
  it("an agent's row claimed, parked on a human, resolved with a POSTED notice, then unclaimed keeps its unclaimed finding", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: "worker@r", body: "work" });
    const id = row.qitemId;
    repo.claim({ qitemId: id, destinationSession: "worker@r" });
    await repo.update({ qitemId: id, actorSession: "worker@r", state: "blocked", blockedOn: "human-owner@external",
      transitionNote: "needs a human decision" } as never);
    await repo.update({ qitemId: id, actorSession: "human-owner@external", state: "in-progress",
      ownerNotificationKind: "human-decision-resolved", transitionNote: "decision supplied" } as never);
    receipt(id, "posted");
    repo.unclaim(id, "worker@r", "handing back for pickup");
    age(id);
    expect(repo.getById(id)).toMatchObject({ state: "pending", destinationSession: "worker@r", claimedAt: null });
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(repo.waitingView(id)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await unclaimedFinding(id)).toHaveLength(1);
  });

  // F2 (review): routeToFallback changes the recipient without opening a new notification episode.
  it("a POSTED receipt to alpha does not suppress the obligation after routeToFallback to beta", async () => {
    const row = await ask("human-alpha@external");
    const id = row.qitemId;
    receipt(id, "posted");
    repo.routeToFallback(id, "human-beta@external", "recipient change");
    age(id);
    // The ledger's existing recipient association is unchanged; only the suppression is bound to the recipient.
    expect(repo.deliveryOutcomeFor(id)?.outcome).toBe("posted");
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(repo.waitingView(id)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    const findings = await unclaimedFinding(id);
    expect(findings).toHaveLength(1);
    expect(findings[0]!.destinationSession).toBe("human-beta@external");
    // A fresh ladder marker must not resolve beta's obligation: the posted receipt is
    // bound to alpha, and beta still has nothing. The finding stays open.
    const mod = await sweepMod();
    repo.update({ qitemId: id, actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found` });
    await sweep();
    expect(await unclaimedFinding(id)).toHaveLength(1);
  });

  it("an ask returned to pending after a POSTED park notice keeps its finding: the park's recipient is not retained", async () => {
    const row = await ask();
    const id = row.qitemId;
    receipt(id, "posted");
    await repo.update({ qitemId: id, actorSession: "asker@r", state: "blocked", blockedOn: "human-owner@external",
      transitionNote: "parked on the owner" } as never);
    receipt(id, "posted");
    await repo.update({ qitemId: id, actorSession: "asker@r", state: "pending", transitionNote: "back to pending" } as never);
    age(id);
    expect(repo.deliveryOutcomeFor(id)?.outcome).toBe("posted");
    expect(repo.humanNotificationPostedThisEpisode(id)).toBe(false);
    expect(repo.waitingView(id)!.nextBackstop.mechanism).toBe("queue-stuck-sweep:unclaimed");
    await sweep();
    expect(await unclaimedFinding(id)).toHaveLength(1);
    // A fresh ladder marker must not resolve the obligation: the notice to the person is
    // still unposted for this episode, so the finding stays open.
    const mod = await sweepMod();
    repo.update({ qitemId: id, actorSession: "sender@r",
      transitionNote: `${mod.LADDER_ATTEMPT_PREFIX} 1 failed:tmux session not found` });
    await sweep();
    expect(await unclaimedFinding(id)).toHaveLength(1);
  });

  // PR #2649, "One deliberate change in behaviour": the static two-kind case, nothing changing during a yield.
  it("the static two-kind case: an undelivered human notice that wins the row over an escalation-routed kind carries no unused route note or hop tag, and its hop stays available", async () => {
    // Topology: the claimant's seat escalates to a seat in another rig, so its stalled-after-claim route is "routed".
    const rigs = new RigRepository(db);
    let seq = 0;
    const seat = (rigName: string, logicalId: string, session: string) => {
      const rig = rigs.listRigs().find((r) => r.name === rigName) ?? rigs.createRig(rigName);
      const node = rigs.addNode(rig.id, logicalId, { runtime: "claude-code" });
      db.prepare("INSERT INTO sessions (id,node_id,session_name,status) VALUES (?,?,?,?)")
        .run(`session-two-kind-${++seq}`, node.id, session, "running");
      return { rig, node, session };
    };
    const worker = seat("a", "work.lead", "worker@a");
    const other = seat("b", "top.lead", "lead@b");
    rigs.addEdge(worker.rig.id, worker.node.id, other.session, "escalates_to");
    expect(resolveEscalationOwner(db, worker.session, (t) => repo.acceptsDestination(t)))
      .toMatchObject({ outcome: "routed", owner: other.session });

    // An agent's row, claimed, parked on a registered human, resolved by that human back to in-progress; the
    // resolved notice's post failed. The notice owner is the row's destination (the claimant).
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: worker.session, body: "work" });
    const id = row.qitemId;
    repo.claim({ qitemId: id, destinationSession: worker.session });
    await repo.update({ qitemId: id, actorSession: worker.session, state: "blocked", blockedOn: "human-owner@external",
      transitionNote: "needs a human decision" } as never);
    await repo.update({ qitemId: id, actorSession: "human-owner@external", state: "in-progress",
      ownerNotificationKind: "human-decision-resolved", transitionNote: "decision supplied" } as never);
    receipt(id, "transport-failed");
    // The claim and every transition move back past the pickup stall threshold: no claimant motion since.
    const past = new Date(Date.now() - 61 * 60_000).toISOString();
    age(id);
    db.prepare("UPDATE queue_items SET claimed_at = ?, ts_updated = ? WHERE qitem_id = ?").run(past, past, id);

    // Both rules hold on this row before the pass: stalled-after-claim (routed through resolveOrch) and
    // undelivered-human-notice (routed to the notice owner, never through resolveOrch).
    const before = repo.getById(id)!;
    expect(before).toMatchObject({ state: "in-progress", destinationSession: worker.session });
    expect(before.claimedAt).toBeTruthy();
    expect(before.pickup?.state).toBe("stalled-after-claim");
    expect(repo.deliveryOutcomeFor(id)?.outcome).toBe("transport-failed");
    expect(repo.findUndelivered({ qitemId: id })[0]?.deliveryOutcome).toBe("transport-failed");
    expect(hasConsumedEscalationHop(db, id)).toBe(false);

    const mod = await sweepMod();
    const result = await mod.runStuckSweep({ db, queueRepo: repo, status: mod.createStuckSweepStatus(),
      unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
    // The per-row dedup keeps the later kind: the human notice wins the row.
    expect(result.findings.filter((f) => f.qitemId === id)).toEqual([
      expect.objectContaining({ kind: "undelivered-human-notice", action: "created" }),
    ]);
    const findings = await findingsFor(id);
    expect(findings).toHaveLength(1);
    const [finding] = findings;
    expect(finding!.tags).toContain(`stuck-sweep:undelivered-human-notice:${id}`);
    expect(finding!.tags).not.toContain(`stuck-sweep:stalled-after-claim:${id}`);
    expect(finding!.destinationSession).toBe(worker.session);
    // The losing kind's route took no hop for this finding: no route note, no hop tag.
    expect(finding!.tags).not.toContain(ESCALATION_HOP_TAG);
    expect(finding!.body).not.toContain("escalation route:");
    expect(finding!.body).not.toContain("escalates_to routed");
    expect(finding!.body).toContain("human notice transport-failed");
    // Its own escalation hop is still available.
    expect(hasConsumedEscalationHop(db, finding!.qitemId)).toBe(false);
  });
});

// #514: a row to a registered shared channel is posted there as a notice (it has no file under gateway/humans). Its
// current notice's confirmed post is the same delivery evidence a person's is: the unclaimed net doesn't file a second
// notice for it. A failed post, or a post for another notice, is not that evidence.
describe("#514 unclaimed sweep and a row posted to a registered shared channel", () => {
  const CHANNEL = "team-channel@external";
  const OWNER = { entityId: "human-owner", class: "human", displayName: "Owner", address: "human-owner@external",
    connectorBindings: [{ connector: "slack", ref: "U0OWNER", primary: true }], prefs: {} } as unknown as HumanFragment;
  let db: Database.Database;
  let repo: QueueRepository;
  let people: HumanFragment[];
  let channels: Array<{ address: string }>;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    people = [OWNER];
    channels = [{ address: CHANNEL }];
    repo = new QueueRepository(db, new EventBus(db), {
      validateRig: () => true,
      loadHumanRegistry: () => people.length > 0
        ? { ok: true as const, entities: people }
        : { ok: false as const, error: "no human configured", noHumans: true as const },
      sharedChannels: () => channels,
      transport: { send: async () => ({ ok: true, verified: true }) },
    });
  });
  afterEach(() => { db.close(); });

  const notice = (extra: Record<string, unknown> = {}) => repo.create({ sourceSession: "asker@r", destinationSession: CHANNEL,
    body: "Build is green", summary: "Build status", ...extra } as never);
  const CHANNEL_POSTED = "none (posted to the shared channel; a channel notice requires no claim or decision)";
  const currentKey = (id: string) => `${id}:${repo.transitionLog.latestOwnerNotificationForQitem(id)!.transitionId}`;
  const receipt = (id: string, kind: "posted" | "transport-failed", key = currentKey(id)) => repo.update({
    qitemId: id, actorSession: "daemon@kernel",
    transitionNote: `slack-owner-notification-${kind} notification_key=${key} level=NOTICE ${kind === "posted" ? "message_ts=1.2" : "detail=http-500"}`,
  });
  function age(id: string, minutes = 61): void {
    const past = new Date(Date.now() - minutes * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET ts_created = ? WHERE qitem_id = ?").run(past, id);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ?").run(past, id);
  }
  async function sweep() {
    const mod = await sweepMod();
    return mod.runStuckSweep({ db, queueRepo: repo, status: mod.createStuckSweepStatus(), resolveOrchestrator: () => null,
      unclaimedAgeMinutes: 60, log: () => {}, isRegisteredHost: () => false });
  }
  async function findingsFor(qitemId: string): Promise<QueueItem[]> {
    const mod = await sweepMod();
    return repo.list({ limit: 500 }).filter((i) => (i.tags ?? []).includes(mod.STUCK_SWEEP_FINDING_TAG)
      && (i.tags ?? []).some((t) => t.endsWith(`:${qitemId}`)));
  }

  it.each([
    ["with people registered, no human intent", true, {}],
    ["with nobody registered yet, no human intent", false, {}],
    ["with people registered, asked as a decision", true, { humanIntent: "decision" }],
  ] as const)(
    "a row %s whose current notice has a POSTED receipt gets no finding, stays pending, and waits on no decision", async (_label, withPeople, extra) => {
      if (!withPeople) people = [];
      const row = await notice(extra);
      expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)?.ownerNotificationKind).toBe("human-update");
      receipt(row.qitemId, "posted");
      age(row.qitemId);
      expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(true);
      await sweep();
      expect(await findingsFor(row.qitemId)).toEqual([]);
      expect(repo.getById(row.qitemId)).toMatchObject({ state: "pending", destinationSession: CHANNEL });
      // The waiting view, alone and as listed, says a channel notice was posted and nothing is owed: a channel never decides.
      expect(repo.waitingView(row.qitemId)?.nextBackstop).toMatchObject({ mechanism: CHANNEL_POSTED, dueAt: null });
      expect(repo.list({ limit: 500 }).find((i) => i.qitemId === row.qitemId)?.waiting?.nextBackstop.mechanism).toBe(CHANNEL_POSTED);
    });

  it("contrast: a registered person's posted decision request still waits on their decision", async () => {
    const row = await repo.create({ sourceSession: "asker@r", destinationSession: OWNER.address, body: "Ship it?",
      summary: "Ship decision", humanIntent: "decision", humanAlert: true } as never);
    expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)?.ownerNotificationKind).toBe("human-required");
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(true);
    const awaiting = "none (posted to the human; awaiting their decision)";
    expect(repo.waitingView(row.qitemId)?.nextBackstop.mechanism).toBe(awaiting);
    expect(repo.list({ limit: 500 }).find((i) => i.qitemId === row.qitemId)?.waiting?.nextBackstop.mechanism).toBe(awaiting);
  });

  it("a row whose post FAILED keeps a finding", async () => {
    const row = await notice();
    receipt(row.qitemId, "transport-failed");
    age(row.qitemId);
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("a POSTED receipt for another notice than the row's current one does not suppress the finding", async () => {
    const row = await notice();
    const current = repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)!;
    receipt(row.qitemId, "posted", `${row.qitemId}:${current.transitionId - 1}`);
    age(row.qitemId);
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });

  it("an @external address that is no longer a registered shared channel: its POSTED receipt does not suppress its finding", async () => {
    // The notice and its receipt are the suppressing case's: only the channel's registration differs.
    const row = await notice();
    expect(repo.transitionLog.latestOwnerNotificationForQitem(row.qitemId)?.ownerNotificationKind).toBe("human-update");
    receipt(row.qitemId, "posted");
    age(row.qitemId);
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(true);
    channels = [];
    expect(repo.humanNotificationPostedThisEpisode(row.qitemId)).toBe(false);
    await sweep();
    expect(await findingsFor(row.qitemId)).toHaveLength(1);
  });
});

describe("#3635 maxRowsPerPass pass bounding", () => {
  let db: Database.Database;
  let bus: EventBus;
  let repo: QueueRepository;

  beforeEach(() => {
    db = cloneAllMigrationsTestDb();
    bus = new EventBus(db);
    repo = new QueueRepository(db, bus, {
      validateRig: () => true,
      loadHumanRegistry: () => ({ ok: true, entities: [] }),
    });
  });

  afterEach(() => {
    db.close();
  });

  function ageOverdue(qitemId: string, deadlineOffsetMinutes: number): void {
    const deadline = new Date(Date.now() - deadlineOffsetMinutes * 60_000).toISOString();
    const created = new Date(Date.now() - (deadlineOffsetMinutes + 30) * 60_000).toISOString();
    db.prepare("UPDATE queue_items SET claimed_at = ?, closure_required_at = ?, ts_created = ? WHERE qitem_id = ?")
      .run(created, deadline, created, qitemId);
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'")
      .run(created, qitemId);
  }

  it("bounds work oldest-first, sets outcome partial + candidatesDeferred, preserves deferred open findings, and lets maxRowsPerPass=0 run unbounded", async () => {
    const mod = await import("../src/domain/queue-stuck-sweep.js");
    const status = mod.createStuckSweepStatus();

    const r1 = await repo.create({ sourceSession: "sender@r", destinationSession: "worker1@r", body: "oldest" });
    const r2 = await repo.create({ sourceSession: "sender@r", destinationSession: "worker2@r", body: "middle" });
    const r3 = await repo.create({ sourceSession: "sender@r", destinationSession: "worker3@r", body: "newest" });
    for (const r of [r1, r2, r3]) repo.claim({ qitemId: r.qitemId, destinationSession: r.destinationSession });
    ageOverdue(r1.qitemId, 180);
    ageOverdue(r2.qitemId, 120);
    ageOverdue(r3.qitemId, 60);

    // Pre-existing open finding on the newest (will be deferred under cap=2) must NOT be falsely closed.
    const preFinding = await repo.create({
      sourceSession: "stuck-sweep@system",
      destinationSession: "worker3@r",
      body: "pre-existing finding for r3",
      summary: "overdue",
      tags: [mod.STUCK_SWEEP_FINDING_TAG, mod.findingDedupTag("overdue-claim", r3.qitemId)],
    });

    const capped = await mod.runStuckSweep({
      db,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      sessionConfirmedMissing: () => false,
      unclaimedAgeMinutes: 60,
      maxRowsPerPass: 2,
      log: () => {},
      isRegisteredHost: () => false,
      resolveRecoveryAgentSeat: () => null,
      resolveOperatorSeat: () => null,
    });

    expect(capped.outcome).toBe("partial");
    expect(capped.deferredCount).toBe(1);
    expect(status.snapshot()).toMatchObject({
      lastOutcome: "partial",
      candidatesDeferred: 1,
    });

    const createdTargets = capped.findings.filter((f) => f.action === "created").map((f) => f.qitemId);
    expect(createdTargets).toEqual([r1.qitemId, r2.qitemId]);
    expect(capped.findings.some((f) => f.qitemId === r3.qitemId)).toBe(false);
    expect(repo.getById(preFinding.qitemId)?.state).toBe("pending");

    // Second pass with maxRowsPerPass=0 handles all rows without deferral and clears candidatesDeferred.
    const unbounded = await mod.runStuckSweep({
      db,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      sessionConfirmedMissing: () => false,
      unclaimedAgeMinutes: 60,
      maxRowsPerPass: 0,
      log: () => {},
      isRegisteredHost: () => false,
      resolveRecoveryAgentSeat: () => null,
      resolveOperatorSeat: () => null,
    });

    expect(unbounded.outcome).toBe("findings");
    expect(unbounded.deferredCount).toBeUndefined();
    expect(status.snapshot()).toMatchObject({
      lastOutcome: "findings",
      candidatesDeferred: 0,
    });
  });

  it("processes deferred rows even when the previously selected row gains new evidence", async () => {
    const mod = await import("../src/domain/queue-stuck-sweep.js");
    const status = mod.createStuckSweepStatus();

    const older = await repo.create({ sourceSession: "sender@r", destinationSession: "worker1@r", body: "old" });
    const newer = await repo.create({ sourceSession: "sender@r", destinationSession: "worker2@r", body: "new" });
    for (const r of [older, newer]) repo.claim({ qitemId: r.qitemId, destinationSession: r.destinationSession });
    ageOverdue(older.qitemId, 180);
    ageOverdue(newer.qitemId, 60);

    const commonDeps = {
      db,
      queueRepo: repo,
      status,
      resolveOrchestrator: () => null,
      sessionConfirmedMissing: () => false,
      unclaimedAgeMinutes: 60,
      maxRowsPerPass: 1,
      log: () => {},
      isRegisteredHost: () => false,
      resolveRecoveryAgentSeat: () => null,
      resolveOperatorSeat: () => null,
    };

    const pass1 = await mod.runStuckSweep(commonDeps);
    expect(pass1.outcome).toBe("partial");
    expect(pass1.deferredCount).toBe(1);
    expect(pass1.findings.filter((f) => f.action === "created").map((f) => f.qitemId)).toEqual([older.qitemId]);
    const olderFinding = pass1.findings.find((f) => f.qitemId === older.qitemId && f.action === "created")!;

    // This puts older's evidence between its prior evidence and newer's evidence.
    db.prepare("UPDATE queue_transitions SET ts = ? WHERE qitem_id = ? AND transition_note = 'claimed'")
      .run(new Date(Date.now() - 120 * 60_000).toISOString(), older.qitemId);

    // Pass 2 stays capped at 1 while older still has its open finding.
    const pass2 = await mod.runStuckSweep(commonDeps);
    expect(pass2.outcome).toBe("partial");
    expect(pass2.deferredCount).toBe(1);
    expect(pass2.findings.filter((f) => f.action === "created").map((f) => f.qitemId)).toEqual([newer.qitemId]);
    // Open finding for the now-deferred `older` item stays open.
    expect(repo.getById(olderFinding.findingQitemId)?.state).toBe("pending");
  });
});
