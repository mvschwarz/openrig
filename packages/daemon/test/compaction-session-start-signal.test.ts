// #3389: an accepted /compact is not a compaction. Claude Code holds a /compact the seat accepted behind the turn it is
// running, while the three post-compaction messages join that turn. The first step therefore waits for the seat's own
// report of its compaction (SessionStart, source compact, from this occupant, at or after this attempt's /compact write).
// #5053: without the report, or this attempt's compact_boundary in the seat's own conversation transcript, it never goes:
// after the bound the attempt ends boundary-unconfirmed (no_compact_boundary), a late report still owes the sequence once,
// and all of that survives a restart. The real enforcer, delivery guard and session transport over a fake tmux; the report is
// the injected `compactSignalSince`, which production reads from the persisted SessionStart hook events.
import {afterEach, expect, it, vi} from 'vitest';
import {mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ClaudeCompactionEnforcer, COMPACT_SIGNAL_WAIT_MS_DEFAULT, LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT, COMPACT_RUN_GRACE_MS_DEFAULT, POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT, AUTO_PREP_WAIT_MS_DEFAULT, AUTO_RETRY_AFTER_STOP_MS_DEFAULT, buildPostCompactTurnBoundaryPrompt, type CompactSignal} from '../src/domain/claude-compaction-enforcer.js';
import type {CompactTranscriptEvidence} from '../src/domain/compact-transcript-evidence.js';
import {SessionTransport} from '../src/domain/session-transport.js';
import {SeatDeliveryGuard} from '../src/domain/seat-delivery-guard.js';
import {createFullTestDb} from './helpers/test-app.js';
import {RigRepository} from '../src/domain/rig-repository.js';
import {SessionRegistry} from '../src/domain/session-registry.js';
import {EventBus} from '../src/domain/event-bus.js';
import {AgentActivityStore} from '../src/domain/agent-activity-store.js';
import {QueueRepository} from '../src/domain/queue-repository.js';
import {createDb} from '../src/db/connection.js';
import {migrate} from '../src/db/migrate.js';
import {ALL_MIGRATIONS} from '../src/db/all-migrations.js';
import {reportRestoreDeliveryFailure} from '../src/domain/compaction-restore-notice.js';
import type {RestoreDeliveryFailure} from '../src/domain/claude-compaction-enforcer.js';
import { createAllMigrationsTestDb } from "./helpers/test-db-template.js";
import {Hono} from 'hono';
import {compactionRoutes} from '../src/routes/compaction.js';

const seat = 'writer@demo', high = {sessionName: seat, runtime: 'claude-code', usedPercentage: 90};
// #5053: a sample that names the seat's conversation and transcript, as the context monitor's does.
const conv = {...high, sessionId: 'native-one', transcriptPath: '/transcripts/native-one.jsonl'};
const POLL = 30_000;
const homes: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const h of homes.splice(0)) rmSync(h, {recursive: true, force: true}); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'compaction-signal-')); homes.push(home);
  let clock = 10_000, generation = 'generation-one', body = '';
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const db = {prepare: () => ({get: () => undefined, all: () => []})} as any;
  const writes: string[] = [];
  const policy = {preparationRoot: '', enabled: true, thresholdPercent: 80, preCompactInstruction: 'Write a restore map.', compactInstruction: '', messageInline: '', messageFilePath: '', postRestoreAuditInstruction: ''};
  const tmux = {
    probeSession: vi.fn(async () => ({state: 'present'})),
    sendKeys: vi.fn(async (_: string, keys: string[]) => { if (keys.includes('Enter')) body = ''; return {ok: true}; }),
    sendText: vi.fn(async (_: string, text: string) => { writes.push(text); body += text; return {ok: true}; }),
  };
  const guard = new SeatDeliveryGuard(db, () => ({nodeId: 'node-one', session: seat, pane: '%1', occupant: generation}));
  Object.assign(tmux, {deliveryGuard: guard});
  const transport = new SessionTransport({db, rigRepo: {} as any, sessionRegistry: {} as any, tmuxAdapter: tmux as any, sleep: async (ms) => { clock += ms; }, now: () => new Date(clock), waitForIdlePollMs: 5});
  (transport as any).getSessionMeta = () => ({runtime: 'claude-code', attachmentType: 'tmux', nodeId: 'node-one', pane: '%1', occupant: generation, resumeToken: 'native-one'});
  (transport as any).claudeDeliveryObservation = async () => ({state: 'unknown', detail: 'injected process observation'});
  (transport as any).classifySendReadiness = async () => ({state: 'idle', reason: 'fixture', evidenceSource: 'fixture'});
  (transport as any).diagnoseProducerLink = async () => 'fixture';
  (transport as any).capture = async () => ({ok: true, sessionName: seat, content: body, inputBox: {status: body ? 'typed' : 'empty'}});
  const settings = {resolveClaudeCompactionPolicy: () => policy};
  // The seat's own reports of a compaction, as the daemon would find them in its recorded SessionStart hook events.
  const signals: CompactSignal[] = [];
  // The reader is asked for one occupant generation, as the real store is: reports of another generation, or of none, are not
  // candidates, so they cannot stand in front of a later report from this occupant.
  const since = vi.fn((_session: string, sinceMs: number, generation: string): CompactSignal | null =>
    signals.filter((s) => s.observedAt >= sinceMs && s.generation === generation).sort((a, b) => a.observedAt - b.observedAt)[0] ?? null);
  // A daemon process: a new one shares the instance home, the seat, the clock and the recorded reports, and nothing in memory.
  const daemon = (options: NonNullable<ConstructorParameters<typeof ClaudeCompactionEnforcer>[2]> = {}) =>
    new ClaudeCompactionEnforcer(settings as any, transport, {openrigHome: home, daemonInstance: randomUUID(), now: () => clock, sleep: async (ms) => { clock += ms; },
      resolveOccupantGeneration: () => generation, compactSignalSince: since, ...options});
  return {daemon, transport, writes, policy, since, signals, home, now: () => clock, advance: (ms: number) => { clock += ms; }, generation: (g: string) => { generation = g; }};
}
type F = ReturnType<typeof fixture>;
const compacts = (f: F) => f.writes.filter((t) => t.startsWith('/compact'));
const boundaries = (f: F) => f.writes.filter((t) => t === buildPostCompactTurnBoundaryPrompt());
const restores = (f: F) => f.writes.filter((t) => t.includes('restoring this Claude session after compaction'));
const audits = (f: F) => f.writes.filter((t) => t.startsWith('Now audit your compaction restore'));
const sequences = (f: F) => ({boundaries: boundaries(f).length, restores: restores(f).length, audits: audits(f).length});
/** The restore request's own words after the seat compacted on its own, before any /compact. */
const OWN = 'You compacted on your own after this compaction was requested and before OpenRig sent /compact, so OpenRig sent no /compact and won\'t send one.';
const names = (mapPath: string) => `This attempt's restore map is ${mapPath}; read it.`;
function completeMap(e: ClaudeCompactionEnforcer) {
  const a = e.getPreparationState(seat)!; mkdirSync(dirname(a.mapPath), {recursive: true});
  writeFileSync(a.mapPath + '.tmp', `# Restore map\nCurrent work and next step.\n${a.marker}\n`);
  return a;
}
/** What the context monitor does for a seat whose sample is stale (a seat in a turn that has not ended). */
async function tick(e: ClaudeCompactionEnforcer, ms = POLL) {
  const outcome = e.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})
    ? await e.drainPendingPostCompactStage({sessionName: seat, runtime: 'claude-code'})
    : await e.drainPendingPreparedCompact({sessionName: seat, runtime: 'claude-code'});
  e.reconcilePreparations();
  return outcome;
}
const recordFiles = new WeakMap<ClaudeCompactionEnforcer, string>();
async function compact(f: F, options = {}, input: typeof high | typeof conv = high) {
  const e = f.daemon(options); await e.maybeAutoCompact(input); const map = completeMap(e); await e.maybeAutoCompact(input);
  expect(compacts(f)).toHaveLength(1);
  recordFiles.set(e, join(dirname(map.mapPath), 'COMPACTION-STATE.json'));
  return e;
}
const recordOf = (e: ClaudeCompactionEnforcer) => JSON.parse(readFileSync(recordFiles.get(e)!, 'utf8'));

it('a /compact queued behind a busy turn: the three steps wait for the seat\'s report, then go once each', async () => {
  const f = fixture(); const e = await compact(f);
  // The turn goes on for minutes: every poll finds the steps owed and nothing reported.
  for (let i = 0; i < 6; i++) { f.advance(POLL); expect(await tick(e)).toMatchObject({triggered: false, reason: 'awaiting_compact_signal'}); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(e.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})).toBe(true);
  // The turn ends, /compact runs, the seat reports it.
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
  expect(e.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})).toBe(false);
});

it('a compaction that ran at once is reported before the first poll: the steps go with no extra wait', async () => {
  const f = fixture(); const e = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  await tick(e); expect(sequences(f)).toEqual({boundaries: 1, restores: 0, audits: 0});
  await tick(e); await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a report older than the /compact write, or from another occupant, releases nothing', async () => {
  const f = fixture(); f.advance(5 * POLL);
  f.signals.push({observedAt: f.now() - 1, generation: 'generation-one'}); // a compaction from before this write
  const e = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-two'});     // another occupant's
  f.signals.push({observedAt: f.now(), generation: null});                  // a report that names no occupant
  for (let i = 0; i < 3; i++) { f.advance(POLL); expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'}); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

// #5084 ended these attempts with no restore at all (its tests asserted 0, 0, 0), so the map the seat had just written was named by
// nothing. Changed on purpose: the restore steps a /compact would have brought follow, once, and still no /compact goes.
it('a seat that compacts on its own after the attempt began gets no /compact: the attempt ends with that reason, and the restore request names its map', async () => {
  const f = fixture(); f.policy.compactInstruction = 'Keep the open review threads.';
  const e = f.daemon();
  await e.maybeAutoCompact(high); const map = completeMap(e);
  f.advance(POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  await e.maybeAutoCompact(high);
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(restores(f)[0]).toContain(OWN);
  // The instruction the /compact would have carried travels in the request, as nothing ran.
  expect(restores(f)[0]).toContain("Operator compaction instruction (OpenRig's /compact was not sent, so it travels here): Keep the open review threads.");
  expect(restores(f)[0]).not.toContain('If you did not compact');
  expect(restores(f)[0]).not.toContain('referenced by the compact summary');
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});
  // A later report, of this compaction or another, owes nothing more, and no /compact goes.
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
});

it('a report that lands after the poll\'s own check, before the send\'s, gets no /compact, and the restore request names the map', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high); const map = completeMap(e);
  f.advance(POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  // The poll's check reads the reports before this one is stored; the send's check, before any of /compact is written, finds it.
  f.since.mockImplementationOnce(() => null);
  await e.maybeAutoCompact(high);
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(compacts(f)).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});
});

it('a seat that compacts on its own while the /compact waits for idle gets no /compact, and the restore request names the map', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high); const map = completeMap(e);
  // The report lands after the send's first check, while the transport waits for the seat to be idle.
  const ready = (f.transport as any).classifySendReadiness;
  (f.transport as any).classifySendReadiness = async (...args: unknown[]) => {
    if (!f.signals.length) f.signals.push({observedAt: f.now(), generation: 'generation-one'});
    return ready(...args);
  };
  await e.maybeAutoCompact(high);
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(compacts(f)).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});
});

it('seat freshness refreshed before a /compact that waited for idle reaches the restore after the seat compacts on its own, told once it is delivered', async () => {
  const f = fixture();
  const told = 'OpenRig: what OpenRig keeps for this seat changed since this conversation began.\n- OpenRig updated its blocks SOP.md in /w/CLAUDE.md.';
  const seatFreshnessBeforeCompact = vi.fn(() => told);
  const seatFreshnessDelivered = vi.fn();
  const e = f.daemon({seatFreshnessBeforeCompact, seatFreshnessDelivered});
  await e.maybeAutoCompact(high); const map = completeMap(e);
  // The refresh runs, then the /compact is held before any input while the seat is busy.
  vi.spyOn(f.transport, 'send').mockResolvedValueOnce({ok: false, reason: 'wait_for_idle_timeout', inputPhase: 'not_reached', sent: false} as any);
  expect(await e.maybeAutoCompact(high)).toMatchObject({triggered: false, reason: 'waiting_for_idle'});
  expect(seatFreshnessBeforeCompact).toHaveBeenCalledTimes(1);
  expect(compacts(f)).toHaveLength(0);
  // The seat compacts on its own before OpenRig sends /compact.
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  await tick(e);
  expect(seatFreshnessDelivered).not.toHaveBeenCalled();
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(restores(f)[0]).toContain(OWN);
  expect(restores(f)[0]).toContain(`After the restore, take this in too. Just before this compaction:\n${told}`);
  expect(compacts(f)).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  // Told once, after the restore request carrying it went in.
  expect(seatFreshnessDelivered).toHaveBeenCalledTimes(1);
  expect(seatFreshnessDelivered).toHaveBeenCalledWith(expect.objectContaining({sessionName: seat}), told);
  const sendText = (f.transport as any).tmuxAdapter.sendText as ReturnType<typeof vi.fn>;
  const restoreWrite = sendText.mock.calls.findIndex((call) => String(call[1]).includes('restoring this Claude session after compaction'));
  expect(seatFreshnessDelivered.mock.invocationCallOrder[0]!).toBeGreaterThan(sendText.mock.invocationCallOrder[restoreWrite]!);
  expect(seatFreshnessBeforeCompact).toHaveBeenCalledTimes(1);
});

it('a report that lands while the paste is prepared, after the first write check, gets no /compact, and the restore request names the map', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high); completeMap(e);
  const tmux = (f.transport as any).tmuxAdapter;
  const paste = tmux.sendText;
  // As the real adapter: the buffer is loaded first, then the caller's check runs right before the paste.
  tmux.sendText = async (session: string, text: string, beforeInput?: () => void) => {
    if (text.startsWith('/compact')) f.signals.push({observedAt: f.now(), generation: 'generation-one'});
    try { beforeInput?.(); }
    catch (error) { return {ok: false, code: (error as {code: string}).code, message: (error as Error).message, inputIssued: false}; }
    return paste(session, text);
  };
  await e.maybeAutoCompact(high);
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(e.getPreparationState(seat)!.mapPath));
  expect(compacts(f)).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});
});

it('a report that lands after /compact was pasted does not withhold its Enter: no command is left in the input box', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high); completeMap(e);
  const tmux = (f.transport as any).tmuxAdapter;
  const paste = tmux.sendText;
  tmux.sendText = async (session: string, text: string, ...rest: unknown[]) => {
    const pasted = await paste(session, text, ...rest);
    if (text.startsWith('/compact')) f.signals.push({observedAt: f.now(), generation: 'generation-one'});
    return pasted;
  };
  await e.maybeAutoCompact(high);
  expect(compacts(f)).toHaveLength(1);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'compact-sent'});
  // That /compact went in, so the report releases its ordinary restore steps, once, in the ordinary words.
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(restores(f)[0]).toContain('referenced by the compact summary');
  expect(restores(f)[0]).not.toContain(OWN);
});

it('a manual --skip-map request whose seat compacts on its own before the send writes no /compact, and its restore follows with no map required', async () => {
  // An operator's own request: its restore goes with automatic compaction off.
  const f = fixture(); f.policy.enabled = false; const e = f.daemon();
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  expect(await e.triggerManualCompact(high, {operatorInitiated: true, skipMap: true}))
    .toMatchObject({triggered: false, reason: 'seat_compacted_on_its_own', restoreOwed: true, preparation: {compact: 'not_sent'}});
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain('No restore map was required for this compaction (--skip-map)');
  expect(restores(f)[0]).toContain(OWN);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  expect(e.getManualCompactionState(seat)).toMatchObject({stage: 'audit-sent', operatorInitiated: true});
});

it('a manual --skip-map request whose seat completed a map anyway: its restore request names that map', async () => {
  const f = fixture(); const e = f.daemon();
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  expect(await e.triggerManualCompact(high, {operatorInitiated: true, skipMap: true}))
    .toMatchObject({triggered: false, reason: 'seat_compacted_on_its_own', restoreOwed: true});
  // The seat finishes a map at the attempt's path before the restore request goes; nothing publishes it under --skip-map.
  const map = completeMap(e);
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(`${map.mapPath}.tmp`));
  expect(restores(f)[0]).not.toContain('No restore map was required');
  expect(compacts(f)).toHaveLength(0);
});

it('a manual request whose seat compacts on its own after writing its map writes no /compact, and its restore request names the map', async () => {
  const f = fixture(); const e = f.daemon();
  const start = e.startManualCompact(high, {operatorInitiated: true});
  if (!('completion' in start)) throw new Error('not admitted');
  const map = completeMap(e);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  expect(await start.completion).toMatchObject({triggered: false, reason: 'seat_compacted_on_its_own', restoreOwed: true, preparation: {compact: 'not_sent'}});
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
});

it('rig compact tells the caller /compact was not sent because the seat compacted on its own', async () => {
  const f = fixture(); const e = f.daemon();
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  vi.spyOn(f.transport, 'resolveSessions').mockResolvedValue({ok: true, sessions: [seat]} as any);
  const app = new Hono();
  app.use('*', async (c, next) => {
    c.set('compactionEnforcer' as never, e);
    c.set('sessionTransport' as never, f.transport);
    c.set('contextUsageStore' as never, {getForNode: () => ({availability: 'known', usedPercentage: 90})});
    c.set('db' as never, {prepare: (sql: string) => ({get: () => sql.includes('sqlite_master') ? undefined : ({node_id: 'node-one', runtime: 'claude-code'})})});
    await next();
  });
  app.route('/api/compaction', compactionRoutes());
  const response = await app.request('/api/compaction/trigger', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({session: seat, skipMap: true})});
  const body = await response.json();
  // What the person reads: /compact was not sent, and the restore steps follow, naming the map only if there is one.
  expect(body.error).toContain('Its restore steps follow, as after a managed /compact: a turn boundary, then a normal restore request that names this attempt\'s restore map (with --skip-map, only one the seat completed anyway), then the post-restore audit.');
  expect(body.error).toContain(`Its map (attempt ${body.preparation.attemptId}), if written, is at ${body.preparation.mapPath}.`);
  expect(body.error).not.toContain('disarmed');
  expect(body.reason).toBe('seat_compacted_on_its_own');
  expect(body.error).toContain('compacted on its own after this attempt began, so /compact was not sent');
  expect(body.compact).toBe('not sent: OpenRig has not sent /compact for this attempt.');
  expect(compacts(f)).toHaveLength(0);
});

/** An automatic attempt whose map is complete and whose seat then compacts on its own: one stale-sample poll ends it, with its
 *  restore owed and nothing sent yet. */
async function ownCompaction(f: F) {
  const e = f.daemon();
  await e.maybeAutoCompact(high); const map = completeMap(e);
  recordFiles.set(e, join(dirname(map.mapPath), 'COMPACTION-STATE.json'));
  f.advance(POLL); const seenAt = f.now();
  f.signals.push({observedAt: seenAt, generation: 'generation-one'});
  await tick(e);
  return {e, map, seenAt};
}

it('the owed restore survives the attempt\'s stop and a daemon restart: the next daemon sends it once, naming the map, and no /compact', async () => {
  const f = fixture(); const {e: first, map, seenAt} = await ownCompaction(f);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  const owed = recordOf(first);
  const restarted = f.daemon();
  for (let i = 0; i < 4; i++) await tick(restarted);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(restores(f)[0]).toContain(OWN);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  // What the stop left on record: the restore owed from the seat's report, with what the request carries. Nothing says a
  // /compact was written or submitted.
  expect(owed).toMatchObject({phase: 'turn_boundary', reason: 'seat_compacted_on_its_own', compactSignalSeenAt: seenAt,
    restoreCarry: {mapPath: map.mapPath, compactedOnItsOwn: true}});
  expect(owed.compactSubmitted).toBeUndefined(); expect(owed.uncertainCompact).toBeUndefined(); expect(owed.compactWriteAt).toBeUndefined();
  expect(recordOf(first)).toMatchObject({phase: 'done'});
  for (let i = 0; i < 3; i++) await tick(f.daemon());
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});

  // A restart between the turn boundary and the restore request: the restore and the audit still go once.
  const g = fixture(); const {e: gFirst, map: gMap} = await ownCompaction(g);
  await tick(gFirst);
  expect(sequences(g)).toEqual({boundaries: 1, restores: 0, audits: 0});
  const gRestarted = g.daemon();
  for (let i = 0; i < 3; i++) await tick(gRestarted);
  expect(sequences(g)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(restores(g)[0]).toContain(names(gMap.mapPath));
  expect(compacts(g)).toHaveLength(0);
});

it('rig compact --cancel after the seat compacted on its own ends its owed restore: nothing more is sent, also after a restart', async () => {
  const f = fixture(); const {e, map} = await ownCompaction(f);
  expect(e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary', mapPath: map.mapPath});
  // What a sender is told meanwhile: the seat has compacted, and OpenRig sent no /compact.
  expect(e.observedCompaction(seat)).toMatchObject({stage: 'compacted', detail: expect.stringContaining('so none was sent')});
  e.cancelPreparation(seat);
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
  const restarted = f.daemon();
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(restarted); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(0);
  // As after a cancel of a sent /compact, no automatic preparation follows it.
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const sent = f.writes.length;
  await restarted.maybeAutoCompact(high);
  expect(f.writes.length).toBe(sent);
});

it('a new occupant, or a handover, before the restore goes: the earlier occupant\'s map is never named to the seat', async () => {
  const f = fixture(); const {e} = await ownCompaction(f);
  expect(e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  f.generation('generation-two');
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(e.getOwedRestore(seat)).toBeNull();
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(f.daemon()); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(0);

  const g = fixture(); const {e: ge} = await ownCompaction(g);
  expect(ge.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  ge.invalidateOccupant(seat);
  for (let i = 0; i < 4; i++) { g.advance(POLL); await tick(ge); }
  g.generation('generation-two');
  for (let i = 0; i < 3; i++) { g.advance(POLL); await tick(g.daemon()); }
  expect(sequences(g)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(g)).toHaveLength(0);
});

it('an older attempt\'s late-report watch doesn\'t take the same report for a second restore, in memory or after a restart', async () => {
  const f = fixture(); const e = await compact(f);
  const older = recordOf(e);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  // A later attempt prepares its map, and the seat then compacts on its own: one report, that both attempts could take.
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(high); const later = completeMap(e);
  expect(later.attemptId).not.toBe(older.attemptId);
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(later.mapPath));
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  const restarted = f.daemon();
  for (let i = 0; i < 6; i++) { f.advance(POLL); await tick(restarted); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1); // the older attempt's own
});

it('a held map, or an armed one, whose seat compacts on its own: the low sample that follows doesn\'t end it without its restore', async () => {
  const f = fixture(); const {e, map} = await heldMap(f);
  // Claude Code compacts the seat on its own; the next fresh sample reads its context far below the threshold.
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await e.maybeAutoCompact(low); }
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own'});

  // An armed map the seat completed, then a compaction of its own while it kept working: the same.
  const g = fixture(); const ge = g.daemon();
  await ge.maybeAutoCompact(high); const gMap = completeMap(ge);
  g.advance(POLL); g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { g.advance(POLL); await ge.maybeAutoCompact(low); }
  expect(restores(g)).toHaveLength(1);
  expect(restores(g)[0]).toContain(names(gMap.mapPath));
  expect(compacts(g)).toHaveLength(0);
});

/** An automatic attempt whose completed map is held for a window (#2682): its /compact was refused before input by a draft. */
async function heldMap(f: F, input: typeof high | typeof conv = high) {
  const e = f.daemon();
  await e.maybeAutoCompact(input); const map = completeMap(e);
  vi.spyOn(f.transport, 'send').mockResolvedValueOnce({ok: false, reason: 'draft_input_busy', inputPhase: 'not_reached', sent: false} as any);
  expect(await e.maybeAutoCompact(input)).toMatchObject({triggered: false, reason: 'prepared_awaiting_window'});
  expect(e.getPreparationState(seat)).toMatchObject({status: 'waiting', prepared: true});
  return {e, map};
}
const low = {...high, usedPercentage: 20};

it.each(['not recorded yet', 'its reader fails once'] as const)('a held map that a low sample ends before its seat\'s report can be read (%s): the next poll restores it once, naming that map', async (kind) => {
  const f = fixture(); const {e, map} = await heldMap(f);
  f.advance(POLL); const compactedAt = f.now();
  if (kind === 'its reader fails once') {
    f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
    f.since.mockImplementationOnce(() => { throw new Error('events table busy'); });
  }
  await e.maybeAutoCompact(low);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'below_threshold_while_prepared'});
  if (kind === 'not recorded yet') f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await e.maybeAutoCompact(low); }
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(restores(f)[0]).toContain(OWN);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});
});

it('a restart between the low sample that ended a held map and its report: the next daemon restores it once, naming that map', async () => {
  const f = fixture(); const {e, map} = await heldMap(f);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(low);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'below_threshold_while_prepared'});
  const restarted = f.daemon();
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await restarted.maybeAutoCompact(low); }
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(f.daemon()); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a held map a low sample ended stays ended after a cancel, for a new occupant, for a later compaction, and once the report\'s wait has passed', async () => {
  const cases = [
    ['cancel', (f: F, e: ClaudeCompactionEnforcer) => { e.cancelPreparation(seat); }],
    ['new occupant', (f: F) => { f.generation('generation-two'); }],
    ['a compaction after the stop', (f: F) => { f.advance(POLL); }],
    ['past the wait', (f: F) => { f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); }],
  ] as const;
  for (const [name, step] of cases) {
    const f = fixture(); const {e} = await heldMap(f);
    f.advance(POLL); const compactedAt = f.now();
    await e.maybeAutoCompact(low);
    step(f, e);
    f.signals.push({observedAt: name === 'a compaction after the stop' ? f.now() : compactedAt, generation: 'generation-one'});
    for (let i = 0; i < 4; i++) { f.advance(POLL); await e.maybeAutoCompact(low); }
    for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(f.daemon()); }
    expect(sequences(f), name).toEqual({boundaries: 0, restores: 0, audits: 0});
    expect(compacts(f), name).toHaveLength(0);
  }
});

it('a restart whose first look reads the occupant as unknown keeps a low-sample stop inert: the same occupant then restores it once', async () => {
  const f = fixture(); const {e, map} = await heldMap(f);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(low);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'below_threshold_while_prepared'});
  f.generation(null as any);
  const restarted = f.daemon();
  f.advance(POLL); await restarted.maybeAutoCompact(low);
  f.generation('generation-one');
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await restarted.maybeAutoCompact(low); }
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
});

it.each(['another occupant', 'a cancel while the occupant is unknown'] as const)('a low-sample stop kept through an unknown occupant restores nothing after %s', async (then) => {
  const f = fixture(); const {e} = await heldMap(f);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(low);
  f.generation(null as any);
  const restarted = f.daemon();
  f.advance(POLL); await restarted.maybeAutoCompact(low);
  if (then === 'a cancel while the occupant is unknown') restarted.cancelPreparation(seat);
  f.generation(then === 'another occupant' ? 'generation-two' : 'generation-one');
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await restarted.maybeAutoCompact(low); }
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(f.daemon()); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(0);
});

const lowIn = (sessionId?: string) => ({...high, usedPercentage: 20, ...(sessionId ? {sessionId} : {})});

it.each([false, true])('after a low sample ends conversation A\'s held map, a sample naming B retires it: A\'s report, read while the conversation is unknown, restores nothing (restart=%s)', async (restart) => {
  const f = fixture(); const {e} = await heldMap(f, conv);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(lowIn('native-one'));
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'below_threshold_while_prepared'});
  // The same occupant, positively in another conversation, and still no report.
  f.advance(POLL); await e.maybeAutoCompact(lowIn('native-two'));
  const d = restart ? f.daemon() : e;
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await d.maybeAutoCompact(lowIn()); }
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(d); }
  expect(restores(f)).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(0);
});

it('a sample whose conversation reads unknown doesn\'t retire a low-sample stop: A\'s report still restores A\'s map once', async () => {
  const f = fixture(); const {e, map} = await heldMap(f, conv);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(lowIn('native-one'));
  f.advance(POLL); await e.maybeAutoCompact(lowIn());
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await e.maybeAutoCompact(lowIn('native-one')); }
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(compacts(f)).toHaveLength(0);
});

it.each(['the restore request', 'the audit'] as const)('a manual wait that returns only after a poll has sent %s of its own-compaction restore leaves the stage those steps reached', async (until) => {
  const f = fixture(); const e = f.daemon();
  // The manual wait's readiness read doesn't return for the stop signal: here it returns only when the test lets it.
  let entered!: () => void, release!: () => void;
  const blocked = new Promise<void>((resolve) => { entered = resolve; }), gate = new Promise<void>((resolve) => { release = resolve; });
  const wait = f.transport.waitUntilIdle.bind(f.transport);
  vi.spyOn(f.transport, 'waitUntilIdle').mockImplementation((async (session: string, ms: number, signal?: AbortSignal, opts?: any) => {
    if (!opts?.onObservation) return wait(session, ms, signal, opts);
    entered(); await gate;
    return {ok: false, reason: 'wait_for_idle_timeout', activity: {state: 'running'}};
  }) as any);
  const start = e.startManualCompact(high, {operatorInitiated: true});
  if (!('completion' in start)) throw new Error('not admitted');
  const map = completeMap(e);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  await blocked;
  // The monitor's polls meanwhile: the first ends the attempt and sends the turn boundary, the next ones the steps after it.
  await e.maybeAutoCompact(high);
  await tick(e);
  if (until === 'the audit') await tick(e);
  const reached = until === 'the audit' ? 'audit-sent' : 'restore-sent';
  expect(e.getManualCompactionState(seat)).toMatchObject({stage: reached});
  release();
  const outcome = await start.completion;
  expect(e.getManualCompactionState(seat)).toMatchObject({stage: reached, operatorInitiated: true});
  expect(outcome).toMatchObject({triggered: false, reason: 'seat_compacted_on_its_own', restoreOwed: true, preparation: {compact: 'not_sent'}});
  // The audit still follows the restore request, once.
  for (let i = 0; i < 3; i++) await tick(e);
  expect(e.getManualCompactionState(seat)).toMatchObject({stage: 'audit-sent'});
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(compacts(f)).toHaveLength(0);
});

it.each([false, true])('a readable report of a compaction after a low-sample stop retires its recovery: a delayed earlier report then restores nothing (restart=%s)', async (restart) => {
  const f = fixture(); const {e} = await heldMap(f);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(low);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'below_threshold_while_prepared'});
  // The seat compacts again after the stop, and that report is the first one readable.
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.advance(POLL); await e.maybeAutoCompact(low);
  const d = restart ? f.daemon() : e;
  // The report of the compaction before the stop turns up late.
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await d.maybeAutoCompact(low); }
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(f.daemon()); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(0);
});

it.each([false, true])('reports of compactions before and after a low-sample stop, both readable by the next poll: the later one retires the recovery (restart=%s)', async (restart) => {
  const f = fixture(); const {e} = await heldMap(f);
  f.advance(POLL); const compactedAt = f.now();
  await e.maybeAutoCompact(low);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'below_threshold_while_prepared'});
  // Both reports are recorded before the next poll: the reader's earliest one is the compaction before the stop.
  f.advance(POLL);
  f.signals.push({observedAt: compactedAt, generation: 'generation-one'}, {observedAt: f.now(), generation: 'generation-one'});
  const d = restart ? f.daemon() : e;
  for (let i = 0; i < 4; i++) { f.advance(POLL); await d.maybeAutoCompact(low); }
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(f.daemon()); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(0);
});

it('a cancelled own-compaction restore still reads /compact not sent after a restart, and holds automatic preparation off', async () => {
  const f = fixture(); const {e} = await ownCompaction(f);
  expect(e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  e.cancelPreparation(seat);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', compact: 'not_sent'});
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled', compact: 'not_sent'});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const sent = f.writes.length;
  await restarted.maybeAutoCompact(high);
  expect(f.writes.length).toBe(sent);
  expect(compacts(f)).toHaveLength(0);
});

it('a restore after a seat compacts on its own takes an older attempt\'s unconfirmed receipt with the watch it consumes, after a restart', async () => {
  const f = fixture(); const e = await compact(f);
  const older = recordOf(e);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(high); const later = completeMap(e);
  // A restart recovers the older attempt's watch and receipt beside the newer preparation. Picked up without a poll: a poll here
  // would send the newer attempt's /compact (its map is complete), and the seat would then compact from that, not on its own.
  const restarted = f.daemon(); restarted.recoverSeat({sessionName: seat, cwd: null, runtime: 'claude-code'});
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: older.attemptId});
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toBeNull();
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(restores(f)[0]).toContain(names(later.mapPath));
  expect(compacts(f)).toHaveLength(1); // the older attempt's own
});

it('a manual request whose map is complete, its seat never idle, and its own compaction reported before the deadline: not sent, and its restore follows', async () => {
  const f = fixture(); const e = f.daemon();
  const start = e.startManualCompact(high, {operatorInitiated: true});
  if (!('completion' in start)) throw new Error('not admitted');
  const map = completeMap(e);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  // The seat keeps working, so the wait for idle runs to the deadline (holdPrepared never holds a manual attempt).
  const wait = f.transport.waitUntilIdle.bind(f.transport);
  const busy = vi.spyOn(f.transport, 'waitUntilIdle').mockImplementation((async (session: string, ms: number, signal?: AbortSignal, opts?: any) => {
    if (!opts?.onObservation) return wait(session, ms, signal, opts);
    f.advance(ms);
    return {ok: false, reason: 'wait_for_idle_timeout', activity: {state: 'running'}};
  }) as any);
  expect(await start.completion).toMatchObject({triggered: false, reason: 'seat_compacted_on_its_own', restoreOwed: true, preparation: {compact: 'not_sent'}});
  busy.mockRestore();
  const prompts = f.writes.filter((w) => w.includes('Write a restore map')).length;
  for (let i = 0; i < 3; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  expect(f.writes.filter((w) => w.includes('Write a restore map'))).toHaveLength(prompts);
});

it('a ready automatic map that dipped, its own compaction reported after the last poll before the deadline: the deadline restores it instead of retiring it', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high); const map = completeMap(e);
  // A fresh low sample before any report: the dip is recorded, so this attempt is never held.
  await e.maybeAutoCompact(low);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'waiting', compact: 'not_sent'});
  expect(e.getPreparationState(seat)?.prepared).toBeUndefined();
  // The report is recorded after that poll; the next poll comes after the deadline and its idle grace.
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.advance(AUTO_PREP_WAIT_MS_DEFAULT + AUTO_RETRY_AFTER_STOP_MS_DEFAULT);
  for (let i = 0; i < 4; i++) { await e.maybeAutoCompact(low); f.advance(POLL); }
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(0);
  expect(f.writes.filter((w) => w.includes('Write a restore map'))).toHaveLength(1);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'seat_compacted_on_its_own', compact: 'not_sent'});

  // The same deadline still retires the attempt when the seat's occupant changed first.
  const g = fixture(); const ge = g.daemon();
  await ge.maybeAutoCompact(high); completeMap(ge);
  await ge.maybeAutoCompact(low);
  g.advance(POLL); g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  g.generation('generation-two');
  g.advance(AUTO_PREP_WAIT_MS_DEFAULT + AUTO_RETRY_AFTER_STOP_MS_DEFAULT);
  for (let i = 0; i < 4; i++) { await ge.maybeAutoCompact(low); g.advance(POLL); }
  expect(sequences(g)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(ge.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'stale_generation'});
});

it('a seat that compacts on its own before finishing its map: the attempt waits for the map, and its restore then names it; an unfinished one ends as before', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high);
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 3; i++) { f.advance(POLL); await tick(e); }
  // The map isn't finished, so nothing ends the attempt yet, and nothing is sent.
  expect(e.getPreparationState(seat)).toMatchObject({status: 'waiting', compact: 'not_sent'});
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  // The seat finishes it after compacting: the next poll ends the attempt, and its restore request names the map.
  const map = completeMap(e);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(restores(f)).toHaveLength(1);
  expect(restores(f)[0]).toContain(names(map.mapPath));
  expect(compacts(f)).toHaveLength(0);

  // One never finished ends at its deadline as it always has (preparation_incomplete): no restore request names it, and no
  // second preparation request goes.
  const g = fixture(); const ge = g.daemon();
  await ge.maybeAutoCompact(high);
  const prompts = () => g.writes.filter((w) => w.includes('Write a restore map')).length;
  g.advance(POLL); g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  g.advance(AUTO_PREP_WAIT_MS_DEFAULT); await tick(ge);
  expect(ge.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'preparation_incomplete', compact: 'not_sent'});
  for (let i = 0; i < 4; i++) { g.advance(POLL); await tick(ge); }
  expect(sequences(g)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(prompts()).toBe(1);
  expect(compacts(g)).toHaveLength(0);
});

it('a compaction reported before the attempt began does not stop the /compact', async () => {
  const f = fixture(); f.advance(5 * POLL);
  f.signals.push({observedAt: f.now() - 1, generation: 'generation-one'});
  const e = f.daemon(); await e.maybeAutoCompact(high); completeMap(e);
  await e.maybeAutoCompact(high);
  expect(compacts(f)).toHaveLength(1);
});

it('a compaction reported by another occupant does not stop the /compact', async () => {
  const f = fixture(); const e = f.daemon();
  await e.maybeAutoCompact(high); completeMap(e);
  f.signals.push({observedAt: f.now(), generation: 'generation-two'});
  await e.maybeAutoCompact(high);
  expect(compacts(f)).toHaveLength(1);
});

it('no report and no transcript evidence: after the bound the attempt ends failed, with no step sent (#5053)', async () => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT - POLL); expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'});
  expect(boundaries(f)).toHaveLength(0);
  f.advance(POLL);
  expect(await tick(e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(1);
  expect(e.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})).toBe(false);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary', compactEvidence: 'unknown', compactEvidenceDetail: expect.any(String), compactSignalFellBackAt: expect.any(Number)});
  expect(recordOf(e).doneAt).toBeUndefined();
});

it('a report that comes after the failure owes the sequence once, and a repeat of it owes nothing', async () => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  // The turn finally ends and /compact runs; the report is posted by two hooks (the managed and the plugin route).
  f.advance(20 * POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'}, {observedAt: f.now() + 3, generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(recordOf(e)).toMatchObject({phase: 'done', compactSignalSeenAt: expect.any(Number)});
  // Read again on later polls: the same report, nothing owed.
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

it('a report just before the bound releases the steps once: no failure, nothing owed later', async () => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT - POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(recordOf(e)).toMatchObject({phase: 'done'});
});

it('a report after the watch ends, or for a seat that has a new occupant, owes nothing', async () => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  f.advance(LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 3; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});

  const g = fixture(); const ge = await compact(g);
  g.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(ge);
  g.generation('generation-two');
  g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  for (let i = 0; i < 3; i++) await tick(ge);
  expect(sequences(g)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

// An adopt (the same process registered again, no launch) keeps the late watch, so a late report still owes
// the sequence once; a ledger that can't be read keeps the watch without owing anything until it can.
it('an adopt keeps the late watch: a late report from the same process owes the sequence once', async () => {
  const f = fixture();
  const e = await compact(f, {sameOccupantByAdoption: (_s: string, a: string, b: string) => [a, b].sort().join() === 'generation-one,generation-two'});
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  f.generation('generation-two');
  for (let i = 0; i < 2; i++) await tick(e);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('an adoption relation that can\'t be read keeps the late watch and owes nothing until it can, then once', async () => {
  const f = fixture();
  let readable = false;
  const e = await compact(f, {sameOccupantByAdoption: () => (readable ? true : null)});
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  f.generation('generation-two');
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  readable = true;
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

// An adoption relation the ledger can't read is not a proven replacement. Owed steps are neither sent nor
// ended (no occupant_replaced); once the relation reads, they go once. A known launch still ends them (the test above).
it('owed steps whose occupant relation can\'t be read are kept, not ended as replaced, and go once when it reads', async () => {
  const f = fixture();
  let readable = false;
  const ended = vi.fn();
  const e = await compact(f, {sameOccupantByAdoption: () => (readable ? true : null), onCompactionDebtEnded: ended});
  f.generation('generation-two');
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(ended.mock.calls.map(([end]) => end.reason)).not.toContain('occupant_replaced');
  readable = true;
  for (let i = 0; i < 8; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(ended.mock.calls.map(([end]) => end.reason)).not.toContain('occupant_replaced');
});

// After a same-occupant adoption, the relation can read "same" through a stage's write and become unreadable just after its
// Enter. The delivered stage is still this attempt's and this occupant's: it advances, and is never sent again on the next
// readable poll. Only a known replacement or a changed attempt stops it.
it('a stage delivered while the relation read "same", then unreadable just after, advances and is sent once', async () => {
  const f = fixture();
  let enters = 0, seen = 0;
  const tmux = (f.transport as any).tmuxAdapter;
  const sendKeys = tmux.sendKeys;
  tmux.sendKeys = async (target: string, keys: string[]) => { const r = await sendKeys(target, keys); if (keys.includes('Enter')) enters++; return r; };
  // Unreadable on the first read after each Enter, readable otherwise.
  const relation = () => { if (enters !== seen) { seen = enters; return null; } return true; };
  const e = await compact(f, {sameOccupantByAdoption: relation});
  f.generation('generation-two');
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 12; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

// An attempt whose occupant relation can't be read is kept (only a known replacement ends it), and its input still goes:
// unknown is not evidence of another occupant. The delivery is reported, once per write.
it('an attempt whose occupant relation can\'t be read still delivers its /compact once, and says so', async () => {
  const f = fixture();
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const e = f.daemon({sameOccupantByAdoption: () => null});
  await e.maybeAutoCompact(high); completeMap(e);
  f.generation('generation-two');
  await e.maybeAutoCompact(high);
  expect(compacts(f)).toHaveLength(1);
  expect(warn.mock.calls.filter(([m]) => String(m).includes("occupant relation can't be read"))).toHaveLength(1);
});

// An unreadable relation keeps the attempt, but the operator's own off switch still applies to it: turned off, it stops, and no
// /compact goes.
it('an attempt kept for an unreadable relation still stops when compaction is turned off, and sends no /compact', async () => {
  const f = fixture();
  const e = f.daemon({sameOccupantByAdoption: () => null});
  await e.maybeAutoCompact(high); completeMap(e);
  f.generation('generation-two');
  f.policy.enabled = false;
  e.reconcilePreparations();
  await tick(e);
  expect(compacts(f)).toHaveLength(0);
  expect(e.getPreparationState(seat)?.status).toBe('stopped');
});

it('a restart while the steps wait keeps the wait: nothing goes early, the bound runs from the original write, and a report releases them', async () => {
  const f = fixture(); const first = await compact(f);
  f.advance(4 * 60_000); await tick(first);
  expect(recordOf(first)).toMatchObject({compactWriteAt: expect.any(Number)});
  // A new daemon process, minutes later: nothing in memory, the record beside the map.
  const restarted = f.daemon();
  expect(await tick(restarted)).toMatchObject({reason: 'awaiting_compact_signal'});
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  // 6 more minutes make 10 from the write, not 10 from the restart: the attempt ends failed then, with no step sent.
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT - 4 * 60_000 - POLL);
  expect(await tick(restarted)).toMatchObject({reason: 'awaiting_compact_signal'});
  f.advance(POLL);
  for (let i = 0; i < 4; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(first)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});

  const g = fixture(); const gFirst = await compact(g);
  g.advance(60_000); await tick(gFirst);
  const gRestarted = g.daemon();
  g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(gRestarted);
  expect(sequences(g)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a restart after the failure still owes the sequence once to a late report', async () => {
  const f = fixture(); const first = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(first);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  const restarted = f.daemon();
  await tick(restarted); expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  f.advance(15 * POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  for (let i = 0; i < 3; i++) await tick(f.daemon());
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('without a report source the steps follow the accepted /compact at once, as before', async () => {
  const f = fixture(); const e = await compact(f, {compactSignalSince: undefined});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a report source that throws is no report: after the bound the attempt ends failed, with no step sent', async () => {
  const f = fixture(); const e = await compact(f, {compactSignalSince: () => { throw new Error('events table unreadable'); }});
  expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'});
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
});

// A report that carries no generation, or a retired occupant's, is stored as such. It must not be the one the lookup returns:
// asked for this occupant's reports, the lookup skips it, so a later valid report still releases the steps (and, after the
// failure, still owes the sequence once).
it('a persisted report with no generation does not hide a persisted current-occupant report (the real store)', async () => {
  const f = fixture();
  const db = createFullTestDb();
  try {
    const repo = new RigRepository(db);
    const rig = repo.createRig('demo');
    const node = repo.addNode(rig.id, 'writer', {runtime: 'claude-code'});
    const registry = new SessionRegistry(db);
    const session = registry.registerSession(node.id, seat);
    registry.updateStatus(session.id, 'running');
    registry.updateBinding(node.id, {tmuxSession: seat, attachmentType: 'tmux'});
    const store = new AgentActivityStore({db, eventBus: new EventBus(db), now: () => new Date(f.now())});
    const e = await compact(f, {compactSignalSince: (sessionName: string, sinceMs: number, generation: string) => store.findCompactSessionStart({sessionName, sinceMs, generation})});
    f.advance(POLL);
    expect(store.recordHookEvent({runtime: 'claude-code', sessionName: seat, hookEvent: 'SessionStart', subtype: 'compact', occurredAt: new Date(f.now()).toISOString()}).ok).toBe(true);
    f.advance(1);
    expect(store.recordHookEvent({runtime: 'claude-code', sessionName: seat, hookEvent: 'SessionStart', subtype: 'compact', generation: 'generation-one', occurredAt: new Date(f.now()).toISOString()}).ok).toBe(true);
    for (let i = 0; i < 4; i++) await tick(e);
    expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  } finally {
    db.close();
  }
});

it.each([null, 'generation-retired'])('a nonmatching report (%s) does not hide this occupant\'s report, before the bound', async (generation) => {
  const f = fixture(); const e = await compact(f);
  f.advance(POLL);
  f.signals.push({observedAt: f.now(), generation});
  f.advance(1);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  // The one report that released the steps owes nothing more, however long it stays on record.
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  f.advance(POLL);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it.each([null, 'generation-retired'])('a nonmatching report (%s) does not hide a late report of this occupant after the failure', async (generation) => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  f.advance(POLL);
  f.signals.push({observedAt: f.now(), generation});
  f.advance(1);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a nonmatching report alone, before or after the failure, releases nothing and owes nothing', async () => {
  const f = fixture(); const e = await compact(f);
  f.signals.push({observedAt: f.now(), generation: null}, {observedAt: f.now(), generation: 'generation-retired'});
  await tick(e); expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-retired'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

it('a reader\'s answer with no generation, or older than the write, is no answer', async () => {
  const f = fixture();
  const e = await compact(f, {compactSignalSince: (_s: string, sinceMs: number) => ({observedAt: sinceMs + 1, generation: ''} as CompactSignal)});
  for (let i = 0; i < 3; i++) { f.advance(POLL); expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'}); }
  const g = fixture();
  const ge = await compact(g, {compactSignalSince: (_s: string, sinceMs: number) => ({observedAt: sinceMs - 1, generation: 'generation-one'})});
  for (let i = 0; i < 3; i++) { g.advance(POLL); expect(await tick(ge)).toMatchObject({reason: 'awaiting_compact_signal'}); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(sequences(g)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

// PR review findings (#3399), each proved against the code as it was before its fix.

it('after a no-launch adoption, a report that carries the launch generation releases the steps (adopted occupant)', async () => {
  const f = fixture();
  const db = createFullTestDb();
  try {
    const repo = new RigRepository(db);
    const rig = repo.createRig('demo');
    const node = repo.addNode(rig.id, 'writer', {runtime: 'claude-code'});
    const registry = new SessionRegistry(db);
    const session = registry.registerSession(node.id, seat);
    registry.updateStatus(session.id, 'running');
    registry.updateBinding(node.id, {tmuxSession: seat, attachmentType: 'tmux'});
    const launch = registry.currentOccupantTenure(node.id)!.generationUuid;
    // A reconcile adopts the live process: a new generation, though the process's hooks still carry the one it launched with.
    const adopted = registry.mintOccupantTenure(node.id, 'adopt').generationUuid;
    expect(adopted).not.toBe(launch);
    expect(registry.currentOccupantGenerationForSession(seat)).toBe(adopted);
    const store = new AgentActivityStore({db, eventBus: new EventBus(db), now: () => new Date(f.now()),
      resolveOccupantGeneration: (id) => registry.currentOccupantTenure(id)?.generationUuid ?? null,
      isRegisteredOccupantGeneration: (id, g) => registry.isOccupantGenerationRegistered(id, g),
      isOccupantContinuedByAdoption: (id, g) => registry.isOccupantContinuedByAdoption(id, g)});
    const e = await compact(f, {resolveOccupantGeneration: (name: string) => registry.currentOccupantGenerationForSession(name),
      compactSignalSince: (sessionName: string, sinceMs: number, generation: string) => store.findCompactSessionStart({sessionName, sinceMs, generation})});
    f.advance(POLL);
    expect(store.recordHookEvent({runtime: 'claude-code', sessionName: seat, hookEvent: 'SessionStart', subtype: 'compact', generation: launch, occurredAt: new Date(f.now()).toISOString()}).ok).toBe(true);
    for (let i = 0; i < 4; i++) await tick(e);
    expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
    // Once a later launch has replaced the launched occupant, its reports are no longer this occupant's.
    const relaunched = registry.mintOccupantTenure(node.id, 'fresh').generationUuid;
    expect(store.findCompactSessionStart({sessionName: seat, sinceMs: 0, generation: relaunched})).toBeNull();
  } finally {
    db.close();
  }
});

it('waiting for the seat\'s report is not a restore-delivery failure: nothing is recorded or reported while it waits', async () => {
  const f = fixture();
  const failures: unknown[] = [];
  const e = await compact(f, {onRestoreDeliveryFailure: async (failure: unknown) => { failures.push(failure); }});
  for (let i = 0; i < 6; i++) { f.advance(POLL); expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'}); }
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failures).toEqual([]);
  expect(e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary', held: false, detail: expect.stringContaining('reports its compaction')});
  expect(e.getOwedRestore(seat)?.lastDelivery).toBeUndefined();
});

it('an operator-initiated manual compaction keeps its authority across a restart: its late report still owes the sequence when automatic compaction is off', async () => {
  const f = fixture(); f.policy.enabled = false;
  const first = f.daemon();
  expect(await first.triggerManualCompact({sessionName: seat, runtime: 'claude-code', usedPercentage: null}, {skipMap: true, operatorInitiated: true}))
    .toMatchObject({triggered: true});
  expect(compacts(f)).toHaveLength(1);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(first);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(first.getManualCompactionState(seat)).toMatchObject({stage: 'skipped-or-failed', reason: 'no_compact_boundary', operatorInitiated: true});
  const restarted = f.daemon();
  await tick(restarted);
  expect(restarted.getManualCompactionState(seat)).toMatchObject({stage: 'skipped-or-failed', reason: 'no_compact_boundary', operatorInitiated: true});
  f.advance(POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  // Confirmed late: the manual stage followed the steps again, not left at the failure.
  expect(restarted.getManualCompactionState(seat)).toMatchObject({stage: 'audit-sent', operatorInitiated: true});
});

it('a cancel after the failure ends the late-report watch and its --state notice, also across a restart', async () => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  e.cancelPreparation(seat);
  expect(e.getUnconfirmedCompaction(seat)).toBeNull();
  f.advance(POLL); f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  const restarted = f.daemon();
  for (let i = 0; i < 4; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(restarted.getUnconfirmedCompaction(seat)).toBeNull();
});


it('boundary-unconfirmed is no restore-delivery failure; a late report re-owes the same attempt, its delivery failure reports on the attempt\'s notice, an owner\'s closure stands, and no wake is sent', async () => {
  const db = createAllMigrationsTestDb();
  try {
    const queueSend = vi.fn(async () => ({ok: true, verified: true}));
    const queue = new QueueRepository(db, new EventBus(db), {validateRig: () => true, loadHumanRegistry: () => ({ok: true, entities: []}), transport: {send: queueSend}});
    const complete = vi.fn(async (receipt: RestoreDeliveryFailure) => reportRestoreDeliveryFailure(db, queue, receipt, {completed: true}));
    const failure = vi.fn(async (receipt: RestoreDeliveryFailure) => reportRestoreDeliveryFailure(db, queue, receipt));
    const f = fixture(); const e = await compact(f, {onRestoreDeliveryComplete: complete, onRestoreDeliveryFailure: failure});
    const attemptId = e.getPreparationState(seat)!.attemptId;
    const id = `qitem-compaction-restore-${attemptId}`;
    await queue.create({qitemId: id, sourceSession: seat, destinationSession: 'owner@demo', summary: 'restore owed', body: 'restore owed', nudge: false});
    f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
    for (let i = 0; i < 4; i++) await tick(e);
    // No restore was tried, so none failed and none completed: the notice is left as it was.
    expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
    expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
    expect(recordOf(e).lastDelivery).toBeUndefined();
    await Promise.resolve();
    expect(failure).not.toHaveBeenCalled();
    expect(complete).not.toHaveBeenCalled();
    expect(queue.getById(id)?.state).toBe('pending');
    vi.spyOn(f.transport, 'send').mockResolvedValue({ok: false, reason: 'target_needs_input'});
    f.advance(20 * POLL);
    f.signals.push({observedAt: f.now(), generation: 'generation-one'});
    await tick(e); // This poll reseeds; the next polls attempt delivery.
    expect(e.hasPendingPostCompactStage(seat)).toBe(true);
    await tick(e); await tick(e); await Promise.resolve();
    expect(recordOf(e).attemptId).toBe(attemptId);
    expect(failure).toHaveBeenCalled();
    expect(queue.getById(id)).toMatchObject({state: 'pending', summary: expect.stringContaining('target_needs_input')});
    queue.update({qitemId: id, actorSession: 'owner@demo', state: 'done', closureReason: 'no-follow-on', resolution: 'Owner handled this restore', transitionNote: 'Owner handled this restore'});
    const ownerClosed = queue.listTransitions(id);
    await tick(e); await tick(e); await Promise.resolve();
    expect(queue.getById(id)?.state).toBe('done');
    expect(queue.listTransitions(id)).toEqual(ownerClosed);
    expect(queueSend).not.toHaveBeenCalled();
    expect(queue.list({destinationSession: 'owner@demo', state: 'done'})).toHaveLength(1);
  } finally { db.close(); }
});

// #5053: the seat's transcript decides when no report comes. The reader is injected: the module itself is tested on real lines
// in compact-transcript-evidence.test.ts.
function withTranscript(f: F) {
  let evidence: (writeAt: number) => CompactTranscriptEvidence = () => ({state: 'unknown', detail: 'none yet'});
  const reads: {path: string; sinceMs: number; sessionId: string}[] = [];
  const reader = (path: string, sinceMs: number, sessionId: string) => { reads.push({path, sinceMs, sessionId}); return evidence(sinceMs); };
  return {reader, reads, set: (fn: (writeAt: number) => CompactTranscriptEvidence) => { evidence = fn; }};
}

it('the reporter\'s sequence: /compact ran, no boundary, no report; at the bound the attempt fails, never restored (#5053)', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  const writeAt = recordOf(e).compactWriteAt as number;
  t.set(() => ({state: 'ran_without_boundary', observedAt: writeAt + 5_000}));
  // The seat keeps working: every poll before the bound waits.
  for (let i = 0; i < 10; i++) { f.advance(POLL); expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'}); }
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT - 10 * POLL);
  expect(await tick(e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  for (let i = 0; i < 6; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(1);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary', compactEvidence: 'ran_without_boundary'});
  // What rig compact --state shows for it: the issue's "Also seen".
  expect(e.getUnconfirmedCompaction(seat)).toMatchObject({mode: 'automatic', reason: 'no_compact_boundary', transcript: 'ran_without_boundary',
    compactWriteAt: new Date(writeAt).toISOString(), lateWatchUntil: new Date(writeAt + LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT).toISOString(),
    retryAfter: expect.any(String), detail: expect.stringContaining('not proof that the seat did not compact')});
});

it('a /compact that ran just before the bound gets the run grace for its boundary, then fails without one', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT - 60_000);
  const ranAt = f.now();
  t.set(() => ({state: 'ran_without_boundary', observedAt: ranAt}));
  f.advance(60_000);
  expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'});
  f.advance(COMPACT_RUN_GRACE_MS_DEFAULT - 2 * 60_000);
  expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'});
  f.advance(2 * 60_000);
  expect(await tick(e)).toMatchObject({reason: 'no_compact_boundary'});
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

it('a /compact still queued behind a turn keeps the steps waiting past the bound, and its report then releases them once', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  t.set(() => ({state: 'not_run'}));
  f.advance(3 * COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'});
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

it('a /compact still queued when the late-signal watch ends: the attempt fails then', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  t.set(() => ({state: 'not_run'}));
  f.advance(LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT - POLL);
  expect(await tick(e)).toMatchObject({reason: 'awaiting_compact_signal'});
  f.advance(POLL);
  expect(await tick(e)).toMatchObject({reason: 'no_compact_boundary'});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary', compactEvidence: 'not_run'});
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

it('no report, but the transcript shows the boundary: the steps go once, confirmed from the transcript', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  const writeAt = recordOf(e).compactWriteAt as number;
  t.set(() => ({state: 'compacted', observedAt: writeAt + 90_000}));
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(recordOf(e)).toMatchObject({phase: 'done', compactSignalSeenAt: writeAt + 90_000, compactConfirmedBy: 'transcript'});
});

it('a boundary the transcript shows after the failure owes the sequence once, like a late report', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  const writeAt = recordOf(e).compactWriteAt as number;
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  f.advance(10 * POLL);
  t.set(() => ({state: 'compacted', observedAt: writeAt + COMPACT_SIGNAL_WAIT_MS_DEFAULT + 5 * POLL}));
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(recordOf(e)).toMatchObject({phase: 'done', compactConfirmedBy: 'transcript'});
  expect(e.getUnconfirmedCompaction(seat)).toBeNull();
});

it('after a failure the ordinary trigger may try again, spaced by the restore cooldown, never inside the attempt', async () => {
  const f = fixture(); const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  const prompts = () => f.writes.filter((w) => w.includes('Write a restore map')).length;
  const before = prompts();
  expect(await e.maybeAutoCompact(high)).toMatchObject({triggered: false, reason: 'post_restore_cooldown'});
  expect(prompts()).toBe(before);
  expect(compacts(f)).toHaveLength(1);
  expect(e.getUnconfirmedCompaction(seat)).not.toBeNull();
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT);
  await e.maybeAutoCompact(high);
  expect(prompts()).toBe(before + 1);
  expect(e.getUnconfirmedCompaction(seat)).toBeNull();
  expect(compacts(f)).toHaveLength(1);
});

it('the transcript is read for the conversation and transcript the /compact was written into, from its write', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  const writeAt = recordOf(e).compactWriteAt as number;
  t.set(() => ({state: 'not_run'}));
  f.advance(POLL); await tick(e);
  expect(t.reads.at(-1)).toEqual({path: '/transcripts/native-one.jsonl', sinceMs: writeAt, sessionId: 'native-one'});
  expect(recordOf(e)).toMatchObject({compactTranscriptPath: '/transcripts/native-one.jsonl'});
});

it('an attempt with no conversation id never takes the transcript\'s word: boundary-unconfirmed at the bound, with the reason named', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader});
  t.set((writeAt) => ({state: 'compacted', observedAt: writeAt + 60_000}));
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(t.reads).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary', compactEvidence: 'unknown', compactEvidenceDetail: 'no conversation id for this attempt'});
  expect(e.getUnconfirmedCompaction(seat)).toMatchObject({transcript: 'unknown', transcriptDetail: 'no conversation id for this attempt',
    detail: expect.stringContaining('could not say (no conversation id for this attempt)')});
});

it('a seat with a new occupant: a boundary in the transcript releases nothing', async () => {
  const f = fixture(); const t = withTranscript(f); const e = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  t.set((writeAt) => ({state: 'compacted', observedAt: writeAt + 60_000}));
  f.generation('generation-two');
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(e); }
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(compacts(f)).toHaveLength(1);
});

it('a restart after the failure reads the same transcript and conversation, and a late boundary there owes the sequence once', async () => {
  const f = fixture(); const t = withTranscript(f); const first = await compact(f, {compactTranscriptEvidence: t.reader}, conv);
  const writeAt = recordOf(first).compactWriteAt as number;
  t.set(() => ({state: 'not_run'}));
  f.advance(LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT / 2);
  t.set(() => ({state: 'ran_without_boundary', observedAt: writeAt + 60_000}));
  for (let i = 0; i < 4; i++) await tick(first);
  expect(recordOf(first)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary', compactEvidence: 'ran_without_boundary'});
  const restarted = f.daemon({compactTranscriptEvidence: t.reader});
  await tick(restarted); expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({transcript: 'ran_without_boundary', compactWriteAt: new Date(writeAt).toISOString()});
  t.set(() => ({state: 'compacted', observedAt: f.now()}));
  f.advance(POLL);
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(t.reads.at(-1)).toMatchObject({path: '/transcripts/native-one.jsonl', sessionId: 'native-one', sinceMs: writeAt});
  for (let i = 0; i < 4; i++) { f.advance(POLL); await tick(f.daemon({compactTranscriptEvidence: t.reader})); }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

// #5053: restart, stale-poll and lookup paths an independent review found, kept as regression tests. Each failed before
// this change (0/0/0 where 1/1/1 was owed, or a missing field).

it('a known occupant at restart keeps the late report of an unconfirmed attempt, and the restore goes once', async () => {
  const f = fixture(); const first = await compact(f, {}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  expect(recordOf(first).phase).toBe('ended');
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).not.toBeNull();
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 5; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

it('an occupant unreadable at restart keeps the unconfirmed attempt until it reads, then its late report restores once', async () => {
  const f = fixture(); const first = await compact(f, {}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  expect(recordOf(first).phase).toBe('ended');
  f.generation(null as any);
  const restarted = f.daemon(); await tick(restarted);
  f.generation('generation-one');
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 5; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

// An adoption relation that can't be read at restart keeps the deferred recovery through every poll until
// it reads, then recovers it once; a cancel recorded after the /compact still holds once it reads.
it('an adoption relation unread at restart keeps the late watch through polls, then its late report restores once', async () => {
  const f = fixture(); const first = await compact(f, {}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  expect(recordOf(first).phase).toBe('ended');
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: () => (readable ? true : null)});
  for (let i = 0; i < 4; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  readable = true;
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

// Restart recovery reads the newest record's occupant relation once and decides from that one read: a later read that
// faults can't end its owed work as replaced.
it('restart recovery reads the occupant relation once: a fault on another read can\'t end the owed late watch', async () => {
  const f = fixture(); const first = await compact(f, {}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  expect(recordOf(first).phase).toBe('ended');
  f.generation('generation-two');
  const answers: Array<boolean | null> = [true, null];
  const ended = vi.fn();
  const restarted = f.daemon({sameOccupantByAdoption: () => (answers.length ? answers.shift()! : true), onCompactionDebtEnded: ended});
  await tick(restarted);
  expect(ended.mock.calls.map(([end]) => end.reason)).not.toContain('occupant_replaced');
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

// An older cancel is judged by its own relation, not the newest record's: when the newest reads the same and the cancel's can't be
// read, the cancel is kept for a later read, and holds once it reads.
it('an older cancel whose own relation can\'t be read at restart is kept, and holds once it reads', async () => {
  const f = fixture(); const first = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(first);
  first.cancelPreparation(seat);
  // A later explicit request, itself cancelled before its /compact: it doesn't replace the earlier cancel's stop.
  f.generation('generation-two');
  const adopted = f.daemon({sameOccupantByAdoption: () => true});
  f.advance(10 * POLL);
  void adopted.triggerManualCompact(conv);
  await tick(adopted);
  adopted.cancelPreparation(seat);
  f.generation('generation-three');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: (_s: string, a: string, b: string) =>
    [a, b].includes('generation-one') ? (readable ? true : null) : true});
  await tick(restarted);
  readable = true;
  for (let i = 0; i < 2; i++) await tick(restarted);
  // The cancel holds automatic preparation back: a high sample starts nothing new.
  f.advance(10 * POLL);
  await restarted.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(1);
  expect(restarted.getPreparationState(seat)?.status).toBe('stopped');
});

it('an operator\'s cancel after the /compact, with the adoption relation unread at restart, still holds once it reads', async () => {
  const f = fixture(); const first = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(first);
  first.cancelPreparation(seat);
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: () => (readable ? true : null)});
  for (let i = 0; i < 4; i++) await tick(restarted);
  readable = true;
  for (let i = 0; i < 2; i++) await tick(restarted);
  // The cancel holds automatic preparation back: a high sample starts nothing new.
  f.advance(10 * POLL);
  await restarted.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(1);
  expect(restarted.getPreparationState(seat)?.status).toBe('stopped');
});

// The same cancel, with automatic admission reached while the relation still can't be read: the deferred cancelled record
// holds it, so no fresh preparation starts. Once the relation reads, the cancel's own hold takes over, as above.
it('a cancel deferred for an unread relation holds automatic admission before the relation reads', async () => {
  const f = fixture(); const first = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(first);
  first.cancelPreparation(seat);
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: () => (readable ? true : null)});
  f.advance(10 * POLL);
  await restarted.maybeAutoCompact(conv);
  const map = restarted.getPreparationState(seat);
  if (map && map.status !== 'stopped') completeMap(restarted);
  await restarted.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(1);
  expect(f.writes.filter((w) => w.includes('Write a restore map'))).toHaveLength(1);
  readable = true;
  for (let i = 0; i < 2; i++) await tick(restarted);
  await restarted.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(1);
});

// A done record deferred for an unread relation keeps its uptake check and cooldown for a later read; a
// cancel while it's deferred is durable, so another restart doesn't arm the cancelled check again.
async function doneAfterLateReport(f: F) {
  const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 4; i++) await tick(e);
  f.advance(20 * POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 6; i++) await tick(e);
  expect(recordOf(e)).toMatchObject({phase: 'done', doneAt: expect.any(Number)});
  return e;
}

it('a done record deferred for an unread relation recovers its uptake check and cooldown once it reads, from their original clocks', async () => {
  const f = fixture(); const first = await doneAfterLateReport(f);
  const doneAt = recordOf(first).doneAt as number;
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: () => (readable ? true : null)});
  for (let i = 0; i < 3; i++) await tick(restarted);
  expect((restarted as any).restoreUptake.has(seat)).toBe(false);
  readable = true;
  await tick(restarted);
  expect((restarted as any).restoreUptake.has(seat)).toBe(true);
  const cooldown = (restarted as any).postCompactRestoreCooldownUntil.get(seat);
  // The clock hasn't passed the cooldown's deadline, so a recovered cooldown must be there.
  expect(cooldown).toBe(doneAt + (restarted as any).postCompactRestoreCooldownMs);
});

// A newer restore that completed while the older done record waited has the later cooldown: the older record, once its
// relation reads, never shortens it.
it('a deferred done record that reads late keeps a newer restore\'s later cooldown', async () => {
  const f = fixture(); const first = await doneAfterLateReport(f);
  const doneAt = recordOf(first).doneAt as number;
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: () => (readable ? true : null)});
  for (let i = 0; i < 3; i++) await tick(restarted);
  const newer = doneAt + (restarted as any).postCompactRestoreCooldownMs + 61_000;
  (restarted as any).postCompactRestoreCooldownUntil.set(seat, newer);
  readable = true;
  await tick(restarted);
  expect((restarted as any).postCompactRestoreCooldownUntil.get(seat)).toBe(newer);
});

// A newer attempt supersedes a deferred done record's uptake check: once the relation reads, the record's late watch and cooldown
// are recovered, but its uptake check isn't put back over the newer attempt's.
it('a deferred done record superseded by a newer attempt doesn\'t bring its uptake check back once its relation reads', async () => {
  const f = fixture(); const first = await doneAfterLateReport(f);
  const older = recordOf(first).attemptId;
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: () => (readable ? true : null)});
  await tick(restarted);
  expect((restarted as any).deferredDone.has(seat)).toBe(true);
  f.advance((restarted as any).postCompactRestoreCooldownMs + 1);
  await restarted.maybeAutoCompact(high);
  expect(restarted.getPreparationState(seat)?.attemptId).not.toBe(older);
  readable = true;
  await tick(restarted);
  expect((restarted as any).restoreUptake.get(seat)?.attemptId).not.toBe(older);
});

it('a cancel while a done record is deferred is durable: the next restart, once the relation reads, arms nothing again', async () => {
  const f = fixture(); const first = await doneAfterLateReport(f);
  f.generation('generation-two');
  const unread = f.daemon({sameOccupantByAdoption: () => null});
  await tick(unread);
  unread.cancelPreparation(seat);
  expect(recordOf(first)).toMatchObject({uptakeCancelledAt: expect.any(Number)});
  const readable = f.daemon({sameOccupantByAdoption: () => true});
  for (let i = 0; i < 3; i++) await tick(readable);
  expect((readable as any).restoreUptake.has(seat)).toBe(false);
});

// A cancel of a deferred done record whose write fails once stays owned by the polls' retry; once storage
// recovers and a poll runs, it's written, and the next restart arms nothing.
it('a cancel of a deferred done record whose write fails is retried by a poll, and the next restart arms nothing', async () => {
  const f = fixture(); const first = await doneAfterLateReport(f);
  const folder = dirname(recordFiles.get(first)!);
  f.generation('generation-two');
  const unread = f.daemon({sameOccupantByAdoption: () => null});
  await tick(unread);
  chmodSync(folder, 0o500);
  try { unread.cancelPreparation(seat); } finally { chmodSync(folder, 0o700); }
  expect(recordOf(first).uptakeCancelledAt).toBeUndefined();
  await tick(unread);
  expect(recordOf(first)).toMatchObject({phase: 'done', uptakeCancelledAt: expect.any(Number)});
  // The cancel ended only the done attempt's uptake check. No stopped preparation is left in memory, so
  // the next eligible automatic preparation starts, as after an ordinary uptake cancel.
  expect(unread.getPreparationState(seat)?.status).not.toBe('stopped');
  const prompts = () => f.writes.filter((w) => w.includes('Write a restore map')).length;
  const before = prompts();
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT);
  await unread.maybeAutoCompact(high);
  expect(prompts()).toBe(before + 1);
  const readable = f.daemon({sameOccupantByAdoption: () => true});
  for (let i = 0; i < 3; i++) await tick(readable);
  expect((readable as any).restoreUptake.has(seat)).toBe(false);
});

it('an occupant unreadable at restart that then reads as a replacement owes nothing', async () => {
  const f = fixture(); const first = await compact(f, {}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  f.generation(null as any);
  const restarted = f.daemon(); await tick(restarted);
  f.generation('generation-two');
  f.signals.push({observedAt: f.now(), generation: 'generation-one'}, {observedAt: f.now(), generation: 'generation-two'});
  for (let i = 0; i < 5; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(restarted.getUnconfirmedCompaction(seat)).toBeNull();
});

it('a fresh-poll submission keeps its transcript for late recovery after a restart', async () => {
  const f = fixture(); let readable = false;
  const reader = (p: string, since: number): CompactTranscriptEvidence => readable && p === conv.transcriptPath
    ? {state: 'compacted', observedAt: since + 60_000} : {state: 'unknown', detail: p ? 'temporarily unreadable' : 'no path'};
  const first = await compact(f, {compactTranscriptEvidence: reader}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  expect(recordOf(first).compactTranscriptPath).toBe(conv.transcriptPath);
  readable = true;
  const restarted = f.daemon({compactTranscriptEvidence: reader});
  for (let i = 0; i < 5; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a stale-poll submission keeps the seat\'s known transcript for late recovery after a restart', async () => {
  const f = fixture(); let readable = false;
  const reader = (p: string, since: number): CompactTranscriptEvidence => readable && p === conv.transcriptPath
    ? {state: 'compacted', observedAt: since + 60_000} : {state: 'unknown', detail: p ? 'temporarily unreadable' : 'no path'};
  const first = f.daemon({compactTranscriptEvidence: reader});
  await first.maybeAutoCompact(conv); const map = completeMap(first);
  // The context monitor's stale-sample branch passes the conversation and the last usage, but no transcript path.
  await first.drainPendingPreparedCompact({sessionName: seat, runtime: 'claude-code', lastUsedPercentage: 90, sessionId: conv.sessionId});
  expect(compacts(f)).toHaveLength(1);
  recordFiles.set(first, join(dirname(map.mapPath), 'COMPACTION-STATE.json'));
  expect(recordOf(first).compactTranscriptPath).toBe(conv.transcriptPath);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  await first.drainPendingPostCompactStage({sessionName: seat, runtime: 'claude-code', sessionId: conv.sessionId, transcriptPath: conv.transcriptPath});
  expect(recordOf(first).phase).toBe('ended');
  readable = true;
  const restarted = f.daemon({compactTranscriptEvidence: reader});
  for (let i = 0; i < 5; i++) {
    // The context monitor calls this branch first, and drains post-compact work only if some is owed.
    await restarted.drainPendingPreparedCompact({sessionName: seat, runtime: 'claude-code', lastUsedPercentage: 20, sessionId: conv.sessionId});
    if (restarted.hasPendingPostCompactStage(seat, {runtime: 'claude-code'})) {
      await restarted.drainPendingPostCompactStage({sessionName: seat, runtime: 'claude-code', sessionId: conv.sessionId, transcriptPath: conv.transcriptPath});
    }
  }
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

it('an unconfirmed attempt names its kept restore map and the manual way back, and restores nothing itself', async () => {
  const f = fixture(); const first = await compact(f, {}, conv);
  const mapPath = recordOf(first).mapPath;
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(first);
  expect(first.getUnconfirmedCompaction(seat)).toMatchObject({reason: 'no_compact_boundary', transcript: 'unknown', mapPath,
    recovery: expect.stringContaining(`naming this restore map: ${mapPath}`)});
  expect(first.getUnconfirmedCompaction(seat)?.recovery).toContain('If it didn\'t compact, nothing is owed.');
  expect(first.getPreparationState(seat)).toBeNull();
  expect(first.getOwedRestore(seat)).toBeNull();
  expect(readFileSync(mapPath, 'utf8')).toContain('Current work and next step.');
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

it('rig compact --state asked by the seat\'s address shows the same unconfirmed attempt as by its physical name', async () => {
  const f = fixture(); const e = await compact(f, {}, conv);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  const db = createFullTestDb();
  try {
    const repo = new RigRepository(db); const rig = repo.createRig('my-rig');
    const node = repo.addNode(rig.id, 'dev.impl', {runtime: 'claude-code'});
    const registry = new SessionRegistry(db);
    const s = registry.registerSession(node.id, seat, 'initial', null, {keptBoundName: true});
    registry.updateStatus(s.id, 'running');
    registry.updateBinding(node.id, {tmuxSession: seat});
    const app = new Hono();
    app.use('*', async (c, next) => { c.set('db' as never, db as never); c.set('compactionEnforcer' as never, e as never); await next(); });
    app.route('/api/compaction', compactionRoutes());
    const direct = await (await app.request(`/api/compaction/state?session=${encodeURIComponent(seat)}`)).json();
    expect(direct.unconfirmedCompaction).toMatchObject({reason: 'no_compact_boundary'});
    const alias = await (await app.request('/api/compaction/state?session=dev-impl@my-rig')).json();
    expect(alias.unconfirmedCompaction).toEqual(direct.unconfirmedCompaction);
  } finally { db.close(); }
});
