// #5053 follow-up: an attempt that ended boundary-unconfirmed (no_compact_boundary) keeps exactly the recovery it owes, across
// a restart, an unreadable occupant, a later attempt that stopped before sending anything, and a cancel. The real enforcer,
// delivery guard and session transport over a fake tmux; the seat's report is the injected `compactSignalSince`.
import {afterEach, expect, it, vi} from 'vitest';
import {chmodSync, mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ClaudeCompactionEnforcer, COMPACT_SIGNAL_WAIT_MS_DEFAULT, LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT, POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT, RESTART_RECOVERY_WINDOW_MS_DEFAULT, buildPostCompactTurnBoundaryPrompt, type CompactSignal} from '../src/domain/claude-compaction-enforcer.js';
import {SessionTransport} from '../src/domain/session-transport.js';
import {SeatDeliveryGuard} from '../src/domain/seat-delivery-guard.js';

const seat = 'writer@demo', high = {sessionName: seat, runtime: 'claude-code', usedPercentage: 90};
const conv = {...high, sessionId: 'native-one', transcriptPath: '/transcripts/native-one.jsonl'};
const homes: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const h of homes.splice(0)) rmSync(h, {recursive: true, force: true}); });

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'compaction-unconfirmed-')); homes.push(home);
  let clock = 10_000, generation: string | null = 'generation-one', body = '';
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  const db = {prepare: () => ({get: () => undefined, all: () => []})} as any;
  const writes: string[] = [];
  const policy = {preparationRoot: '', enabled: true, thresholdPercent: 80, preCompactInstruction: 'Write a restore map.', compactInstruction: '', messageInline: '', messageFilePath: '', postRestoreAuditInstruction: ''};
  const tmux = {
    probeSession: vi.fn(async () => ({state: 'present'})),
    sendKeys: vi.fn(async (_: string, keys: string[]) => { if (keys.includes('Enter')) body = ''; return {ok: true}; }),
    sendText: vi.fn(async (_: string, text: string) => { writes.push(text); body += text; return {ok: true}; }),
  };
  const guard = new SeatDeliveryGuard(db, () => ({nodeId: 'node-one', session: seat, pane: '%1', occupant: generation}) as any);
  Object.assign(tmux, {deliveryGuard: guard});
  const transport = new SessionTransport({db, rigRepo: {} as any, sessionRegistry: {} as any, tmuxAdapter: tmux as any, sleep: async (ms) => { clock += ms; }, now: () => new Date(clock), waitForIdlePollMs: 5});
  (transport as any).getSessionMeta = () => ({runtime: 'claude-code', attachmentType: 'tmux', nodeId: 'node-one', pane: '%1', occupant: generation, resumeToken: 'native-one'});
  (transport as any).claudeDeliveryObservation = async () => ({state: 'unknown', detail: 'injected process observation'});
  (transport as any).classifySendReadiness = async () => ({state: 'idle', reason: 'fixture', evidenceSource: 'fixture'});
  (transport as any).diagnoseProducerLink = async () => 'fixture';
  (transport as any).capture = async () => ({ok: true, sessionName: seat, content: body, inputBox: {status: body ? 'typed' : 'empty'}});
  const settings = {resolveClaudeCompactionPolicy: () => policy};
  const signals: CompactSignal[] = [];
  const since = vi.fn((_session: string, sinceMs: number, gen: string): CompactSignal | null =>
    signals.filter((s) => s.observedAt >= sinceMs && s.generation === gen).sort((a, b) => a.observedAt - b.observedAt)[0] ?? null);
  // A daemon process: a new one shares the instance home, the seat, the clock and the recorded reports, and nothing in memory.
  const daemon = (options: NonNullable<ConstructorParameters<typeof ClaudeCompactionEnforcer>[2]> = {}) => new ClaudeCompactionEnforcer(settings as any, transport, {openrigHome: home, daemonInstance: randomUUID(), now: () => clock,
    sleep: async (ms) => { clock += ms; }, resolveOccupantGeneration: () => generation, compactSignalSince: since, ...options});
  return {daemon, transport, tmux, writes, signals, policy, now: () => clock, advance: (ms: number) => { clock += ms; }, generation: (g: string | null) => { generation = g; }};
}
type F = ReturnType<typeof fixture>;
const compacts = (f: F) => f.writes.filter((t) => t.startsWith('/compact'));
const sequences = (f: F) => ({boundaries: f.writes.filter((t) => t === buildPostCompactTurnBoundaryPrompt()).length,
  restores: f.writes.filter((t) => t.includes('restoring this Claude session after compaction')).length,
  audits: f.writes.filter((t) => t.startsWith('Now audit your compaction restore')).length});
const normalRequests = (f: F) => f.writes.filter((t) => t.startsWith('Please restore using'));
function completeMap(e: ClaudeCompactionEnforcer) {
  const a = e.getPreparationState(seat)!; mkdirSync(dirname(a.mapPath), {recursive: true});
  writeFileSync(a.mapPath + '.tmp', `# Restore map\nCurrent work and next step.\n${a.marker}\n`);
  return a;
}
/** What the context monitor does for a seat whose sample is stale (a seat in a turn that has not ended). */
async function tick(e: ClaudeCompactionEnforcer) {
  if (e.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})) await e.drainPendingPostCompactStage({sessionName: seat, runtime: 'claude-code'});
  else await e.drainPendingPreparedCompact({sessionName: seat, runtime: 'claude-code'});
  e.reconcilePreparations();
}
const recordFiles = new WeakMap<ClaudeCompactionEnforcer, string>();
async function compact(f: F) {
  const e = f.daemon(); await e.maybeAutoCompact(conv); const map = completeMap(e); await e.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(1);
  recordFiles.set(e, join(dirname(map.mapPath), 'COMPACTION-STATE.json'));
  return e;
}
const recordOf = (e: ClaudeCompactionEnforcer) => JSON.parse(readFileSync(recordFiles.get(e)!, 'utf8'));
/** An attempt whose /compact went out and that ended boundary-unconfirmed, its late-report watch armed. */
async function ended(f: F) {
  const e = await compact(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  return e;
}
const report = (f: F) => f.signals.push({observedAt: f.now(), generation: 'generation-one'});

it('control: an attempt held while the occupant could not be read recovers once when the same occupant reads again', async () => {
  const f = fixture(); await ended(f);
  f.generation(null); const e = f.daemon(); await tick(e);
  f.generation('generation-one'); report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('a later attempt that stopped before sending anything does not block the held attempt\'s late restore, and goes', async () => {
  const f = fixture(); await ended(f);
  f.generation(null); const e = f.daemon();
  // The seat is still high, so a fresh sample starts a new attempt; with no readable occupant it stops at once, sending nothing.
  await e.maybeAutoCompact(conv);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'occupant_generation_unavailable', compact: 'not_sent'});
  f.generation('generation-one'); report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

it.each([false, true])('a cancel of an attempt held while the occupant could not be read stays cancelled; another restart=%s', async (restartAgain) => {
  const f = fixture(); const first = await ended(f);
  f.generation(null); let e = f.daemon(); await tick(e);
  expect(e.getUnconfirmedCompaction(seat)).toBeNull();
  expect(e.getPreparationState(seat)).toBeNull();
  e.cancelPreparation(seat);
  expect(recordOf(first)).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
  expect(recordOf(first).lateSignalWatchUntil).toBeUndefined();
  if (restartAgain) e = f.daemon();
  f.generation('generation-one'); report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(f.writes.filter((t) => !t.startsWith('/compact') && !t.includes('restore map'))).toEqual([]);
  // And no automatic preparation follows the cancel. Red before (restart=true): the restart dropped the stop, so a high sample
  // sent a new preparation request.
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const sent = f.writes.length;
  await e.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
});

it('a restart right after the first durable write of the end keeps the notice, the retry spacing and the late restore', async () => {
  const f = fixture(); const e = await compact(f);
  let firstEndedWrite: string | undefined;
  const persist = (e as any).persist.bind(e);
  (e as any).persist = (...args: unknown[]) => {
    persist(...args);
    if (firstEndedWrite !== undefined) return;
    const record = recordOf(e);
    if (record.phase === 'ended' && record.reason === 'no_compact_boundary') firstEndedWrite = readFileSync(recordFiles.get(e)!, 'utf8');
  };
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  expect(firstEndedWrite).toBeDefined();
  const watchUntil = recordOf(e).lateSignalWatchUntil;
  // The process stops right after that write: the next daemon finds exactly those bytes.
  writeFileSync(recordFiles.get(e)!, firstEndedWrite!);
  expect(JSON.parse(firstEndedWrite!).lateSignalWatchUntil).toBe(watchUntil);
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({reason: 'no_compact_boundary', attemptId: recordOf(e).attemptId,
    lateWatchUntil: new Date(watchUntil).toISOString()});
  report(f);
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

it('an acknowledged attempt that times out unconfirmed is found by its id in unconfirmedCompaction, as documented', async () => {
  const f = fixture(); const e = f.daemon();
  const admitted = e.startManualCompact(conv, {operatorInitiated: true, skipMap: true});
  if (!('completion' in admitted)) throw new Error('not admitted');
  await admitted.completion;
  expect(e.getPreparationState(seat)).toMatchObject({attemptId: admitted.attemptId, compact: 'submitted_unconfirmed'});
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  // The ended attempt leaves the live preparation; its id and outcome are in unconfirmedCompaction.
  expect(e.getPreparationState(seat)).toBeNull();
  expect(e.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: admitted.attemptId, reason: 'no_compact_boundary'});
});

it.each([true, false])('the recovery steps cancel the armed watch before the normal restore request; followed=%s', async (followed) => {
  const f = fixture(); const e = await ended(f);
  const notice = e.getUnconfirmedCompaction(seat)!;
  expect(notice.lateWatchUntil).toBeDefined();
  expect(notice.recovery).toContain(`rig compact ${seat} --cancel`);
  expect(notice.recovery.indexOf('--cancel')).toBeLessThan(notice.recovery.indexOf('normal restore request'));
  expect(notice.recovery).toContain(`naming this restore map: ${notice.mapPath}`);
  if (followed) e.cancelPreparation(seat);
  await f.transport.send(seat, `Please restore using ${notice.mapPath}; skip reading if you did not compact.`);
  report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(normalRequests(f)).toHaveLength(1);
  // Without the cancel, a late report also sends the managed restore: the reason the steps cancel first.
  expect(sequences(f).restores).toBe(followed ? 0 : 1);
  expect(readFileSync(notice.mapPath!, 'utf8')).toContain('Current work and next step.');
});

// Red before: the later request's stop replaced the seat's manual stage without the operator's authority, so with automatic
// compaction off the late report drained nothing (sequences all 0).
it('with automatic compaction off, a later request that stops before sending keeps the operator attempt\'s late restore', async () => {
  const f = fixture(); f.policy.enabled = false; const e = f.daemon();
  const a = e.startManualCompact(conv, {operatorInitiated: true, skipMap: true});
  if (!('completion' in a)) throw new Error('not admitted');
  await a.completion;
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  expect(e.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: a.attemptId, reason: 'no_compact_boundary'});
  // An operator's second request while the occupant can't be read stops before sending anything.
  f.generation(null);
  expect(e.startManualCompact(conv, {operatorInitiated: true})).toMatchObject({triggered: false, stage: 'skipped-or-failed'});
  f.generation('generation-one'); report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(compacts(f)).toHaveLength(1);
});

// The cancel route picks the seat's record up before cancelling, as a state read does (compaction-routes.test.ts). This is why:
// a cancel after a restart, before anything reached the seat, otherwise leaves the record armed for the next poll to bring back.
it.each([true, false])('a cancel after a restart ends the recorded late watch when the record is picked up first; first=%s', async (first) => {
  const f = fixture(); const before = await ended(f);
  const e = f.daemon();
  if (first) e.recoverSeat({sessionName: seat, cwd: null, runtime: 'claude-code'});
  e.cancelPreparation(seat);
  report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f).restores).toBe(first ? 0 : 1);
  if (first) expect(recordOf(before)).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
});

// Red before (cancelled=true): the unconfirmed attempt had already left preparation, so the cancel left no stopped attempt and the
// first high sample after the cooldown sent a new preparation request. Without a cancel, that spaced retry is unchanged.
it.each([true, false])('after a cancel of an unconfirmed attempt no automatic preparation follows; cancelled=%s', async (cancelled) => {
  const f = fixture(); const e = await ended(f);
  if (cancelled) e.cancelPreparation(seat);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const sent = f.writes.length;
  await e.maybeAutoCompact(conv);
  expect(f.writes.length > sent).toBe(!cancelled);
  if (cancelled) expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  // An explicit request still goes: the stop holds back only automatic preparation.
  if (cancelled) {
    const retry = e.startManualCompact(conv, {operatorInitiated: true});
    expect(retry).toHaveProperty('attemptId');
    if ('completion' in retry) await retry.completion;
  }
});

// Red before: restart recovery read only the newest record, the newer attempt's, so the older attempt's owed watch and its notice
// were lost (getUnconfirmedCompaction null).
it('a restart while a newer attempt is still preparing keeps the older attempt\'s owed late watch, held back as in memory', async () => {
  const f = fixture(); const e = await ended(f);
  const owed = recordOf(e).attemptId;
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  await e.maybeAutoCompact(conv);
  expect(e.getPreparationState(seat)).toMatchObject({mode: 'automatic', status: 'waiting'});
  expect(e.getPreparationState(seat)!.attemptId).not.toBe(owed);
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: owed, reason: 'no_compact_boundary'});
  // The newer attempt is still preparing, so the late report owes nothing yet, as in memory.
  report(f);
  for (let i = 0; i < 3; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

// The older watch is judged by its own occupant relation, not the newest record's: the newest attempt's occupant reads the
// same as the live one, the older attempt's can't be read yet. Its watch is kept for a later read, and recovered once it reads.
it('a restart keeps an older owed watch whose own occupant relation can\'t be read yet, and recovers it once it reads', async () => {
  const f = fixture(); const e = await ended(f);
  const owed = recordOf(e).attemptId;
  // The seat's occupant is registered again (an adoption): a newer attempt begins for it and is still preparing.
  f.generation('generation-two');
  const adopted = f.daemon({sameOccupantByAdoption: () => true});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  await adopted.maybeAutoCompact(conv);
  expect(adopted.getPreparationState(seat)).toMatchObject({mode: 'automatic', status: 'waiting'});
  // A restart under a third registration: the newest attempt's occupant reads the same; the older attempt's can't be read.
  f.generation('generation-three');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: (_s: string, a: string, b: string) =>
    [a, b].includes('generation-one') ? (readable ? true : null) : true});
  await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toBeNull();
  readable = true;
  await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: owed, reason: 'no_compact_boundary'});
});

// An older watch deferred at restart for an unread relation is ended by a newer /compact that goes out, as on disk: once the
// relation reads, the older attempt's late report owes nothing, and no second restore goes with its map.
it('a newer /compact that goes out ends an older watch held back for an unread relation', async () => {
  const f = fixture(); const e = await ended(f);
  f.generation('generation-two');
  let readable = false;
  const restarted = f.daemon({sameOccupantByAdoption: (_s: string, a: string, b: string) => [a, b].includes('generation-one') ? (readable ? true : null) : true});
  await tick(restarted);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  await restarted.maybeAutoCompact(conv); completeMap(restarted); await restarted.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(2);
  // The newer attempt's own report: its restore goes once.
  f.signals.push({observedAt: f.now(), generation: 'generation-two'});
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  // The relation reads, and the older attempt's late report comes: it owes nothing now, so no second restore goes.
  readable = true;
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  report(f);
  for (let i = 0; i < 8; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  void e;
});

// Red before: restart recovery checked only the newest attempt for a /compact, so it brought the older watch back beside a newest
// attempt still preparing, although a /compact written in between had already ended that watch (as it does in memory).
it('a restart keeps an older watch ended by a later attempt\'s /compact, while the newest attempt is still preparing', async () => {
  const f = fixture(); const e = await ended(f);
  const superseded = recordOf(e).attemptId;
  // A later attempt writes its /compact, which ends the older watch, and its sequence goes.
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); completeMap(e); await e.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(2);
  report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  // The newest attempt is still preparing: its request is sent, and it has written no /compact.
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  e.rearmAutomaticThreshold(seat);
  await e.maybeAutoCompact(conv);
  expect(e.getPreparationState(seat)).toMatchObject({mode: 'automatic', status: 'waiting'});
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)?.attemptId).not.toBe(superseded);
  report(f);
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

// Red before: the restart scan counted only the submitted mark, which a daemon before it never wrote, so a later attempt's /compact
// recorded the older way (its report seen, its restore finished) no longer ended the older watch: after an upgrade the older
// attempt's notice came back, and once nothing held it back, its old restore could go again.
it('after an upgrade, a later attempt\'s finished /compact recorded without the submitted mark still ends the older watch', async () => {
  const f = fixture(); const e = await ended(f);
  const superseded = recordOf(e).attemptId;
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); const later = completeMap(e); await e.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(2);
  report(f);
  for (let i = 0; i < 6; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  e.rearmAutomaticThreshold(seat);
  await e.maybeAutoCompact(conv);
  expect(e.getPreparationState(seat)).toMatchObject({mode: 'automatic', status: 'waiting'});
  // The later attempt's record as a daemon before the submitted mark wrote it: the same record without that one field.
  const laterFile = join(dirname(later.mapPath), 'COMPACTION-STATE.json');
  const {compactSubmitted, ...legacy} = JSON.parse(readFileSync(laterFile, 'utf8'));
  expect(compactSubmitted).toBe(true);
  expect(legacy).toMatchObject({phase: 'done'});
  expect(legacy.compactSignalSeenAt).toBeGreaterThan(0);
  writeFileSync(laterFile, JSON.stringify(legacy));
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)?.attemptId).not.toBe(superseded);
  // The newest attempt stops without a /compact, so nothing holds a late sequence back any more.
  f.policy.enabled = false; restarted.reconcilePreparations(); f.policy.enabled = true;
  report(f);
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

// Red before: a cancel of the later attempt's sent /compact rewrites its stage as `ended`, so a record without the submitted mark
// kept nothing the scan counted, and after an upgrade the older attempt's notice came back and the later report could send its
// old restore.
it('after an upgrade, a later attempt\'s /compact that was sent and then cancelled still ends the older watch', async () => {
  const f = fixture(); const e = await ended(f);
  const superseded = recordOf(e).attemptId;
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); const later = completeMap(e); await e.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(2);
  // Cancelled before the seat reports its compaction or the wait runs out.
  e.cancelPreparation(seat);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  const laterFile = join(dirname(later.mapPath), 'COMPACTION-STATE.json');
  const {compactSubmitted, ...legacy} = JSON.parse(readFileSync(laterFile, 'utf8'));
  expect(compactSubmitted).toBe(true);
  expect(legacy).toMatchObject({phase: 'ended', reason: 'compaction_cancelled', compactSending: true});
  expect(legacy.endedAt).toBeUndefined();
  expect(legacy.compactSignalSeenAt).toBeUndefined();
  writeFileSync(laterFile, JSON.stringify(legacy));
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)?.attemptId).not.toBe(superseded);
  // The later attempt's report arrives: nothing is owed, so no restore goes.
  report(f);
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

// Control: a stop while the later attempt's /compact write was under way (here, automatic compaction turned off) writes
// `endedAt` beside the sending mark, and the write's result stays unknown, so the older watch still comes back.
it('a restart keeps an older watch when a later attempt stopped while its /compact write was under way', async () => {
  const f = fixture(); const e = await ended(f);
  const owed = recordOf(e).attemptId;
  const write = f.tmux.sendText.getMockImplementation()!;
  f.tmux.sendText.mockImplementation(async (target: string, text: string) => text.startsWith('/compact')
    ? {ok: false, code: 'send_failed', message: 'tmux load-buffer failed', inputIssued: false} as any : write(target, text));
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); const later = completeMap(e); await e.maybeAutoCompact(conv);
  f.policy.enabled = false; e.reconcilePreparations(); f.policy.enabled = true;
  // The record a stop during the write leaves when the write's result is unknown: the sending mark kept, beside endedAt.
  const laterFile = join(dirname(later.mapPath), 'COMPACTION-STATE.json');
  const stopped = JSON.parse(readFileSync(laterFile, 'utf8'));
  expect(stopped).toMatchObject({phase: 'ended', reason: 'disabled'});
  expect(stopped.endedAt).toBeGreaterThan(0);
  writeFileSync(laterFile, JSON.stringify({...stopped, compactSending: true}));
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: owed, reason: 'no_compact_boundary'});
});

// Guard: a handover rewrites the later attempt's stage as `ended` too. The new occupant never gets the older watch back, whatever
// the later record holds.
it('after a handover, the retiring occupant\'s older watch doesn\'t come back on restart', async () => {
  const f = fixture(); const e = await ended(f);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); const later = completeMap(e); await e.maybeAutoCompact(conv);
  e.invalidateOccupant(seat); f.generation('generation-two');
  const laterFile = join(dirname(later.mapPath), 'COMPACTION-STATE.json');
  const {compactSubmitted, ...legacy} = JSON.parse(readFileSync(laterFile, 'utf8'));
  expect(compactSubmitted).toBe(true);
  expect(legacy).toMatchObject({phase: 'ended'});
  writeFileSync(laterFile, JSON.stringify(legacy));
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toBeNull();
});

// Red before: restart recovery took any later attempt's saved write time as its /compact written. That time is saved before the
// write and stays when the write sends nothing (a tmux load-buffer failure), so the older watch was lost on restart, unlike in
// memory, both while that attempt still waits and after it stopped with a newer attempt preparing.
it.each([false, true])('a restart keeps an older watch when a later attempt\'s /compact write sent nothing; a newer attempt after it=%s', async (newer) => {
  const f = fixture(); const e = await ended(f);
  const owed = recordOf(e).attemptId;
  const write = f.tmux.sendText.getMockImplementation()!;
  f.tmux.sendText.mockImplementation(async (target: string, text: string) => text.startsWith('/compact')
    ? {ok: false, code: 'send_failed', message: 'tmux load-buffer failed', inputIssued: false} as any : write(target, text));
  // The later attempt's request goes and its map completes; its /compact write fails before any input reaches the seat.
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); const failed = completeMap(e); await e.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(1);
  expect(e.getPreparationState(seat)).toMatchObject({attemptId: failed.attemptId, status: 'waiting', compact: 'not_sent'});
  const failedRecord = () => JSON.parse(readFileSync(join(dirname(failed.mapPath), 'COMPACTION-STATE.json'), 'utf8'));
  expect(failedRecord().compactWriteAt).toBeGreaterThan(recordOf(e).compactWriteAt);
  expect(failedRecord().compactSending).toBeUndefined();
  if (newer) {
    // It ends without a /compact ever written, and a newer attempt's request goes; that one writes no /compact either.
    f.policy.enabled = false; e.reconcilePreparations(); f.policy.enabled = true;
    expect(failedRecord()).toMatchObject({phase: 'ended', reason: 'disabled'});
    f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
    e.rearmAutomaticThreshold(seat);
    await e.maybeAutoCompact(conv);
    expect(e.getPreparationState(seat)).toMatchObject({mode: 'automatic', status: 'waiting'});
    expect(e.getPreparationState(seat)!.attemptId).not.toBe(failed.attemptId);
  }
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: owed, reason: 'no_compact_boundary'});
  report(f);
  if (newer) {
    // An attempt is still under way, so the late report owes nothing yet, as in memory.
    for (let i = 0; i < 3; i++) await tick(restarted);
    expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
    return;
  }
  // Changed on purpose with #5084's follow-up: the later attempt's map is complete and none of its /compact reached the seat, so
  // the report says the seat compacted on its own. That attempt's restore goes once, naming its map, and the older watch owes
  // no second one. Before, the report only stopped the later attempt and nothing was restored.
  for (let i = 0; i < 6; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(f.writes.find((t) => t.includes('restoring this Claude session after compaction'))).toContain(`This attempt's restore map is ${failed.mapPath}; read it.`);
  expect(compacts(f)).toHaveLength(1);
});

// Red before: the cancelled stop lived only in memory, so after a restart the first high sample sent a new preparation request.
// No elapsed time undoes it, the recovery window included; an explicit request still replaces it.
it.each([
  ['a cancel of its late watch', false, false],
  ['a cancel of its late watch, after the recovery window', false, true],
  ['a cancel of the sent /compact', true, false],
])('%s still holds back automatic preparation after a restart', async (_case, whileSent, late) => {
  const f = fixture();
  const e = whileSent ? await compact(f) : await ended(f);
  e.cancelPreparation(seat);
  if (whileSent) expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'compaction_cancelled', compactSending: true});
  f.advance(late ? RESTART_RECOVERY_WINDOW_MS_DEFAULT + 60_000 : POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const restarted = f.daemon();
  const sent = f.writes.length;
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
  expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  const retry = restarted.startManualCompact(conv, {operatorInitiated: true});
  expect(retry).toHaveProperty('attemptId');
  if ('completion' in retry) await retry.completion;
  expect(f.writes.length).toBeGreaterThan(sent);
});

// The same cancel also ending a newer attempt that hadn't sent /compact, automatic or an explicit request: the newest record is
// that attempt's, and the older attempt's cancelled stop is still read back after a restart, the recovery window included. A cancel
// that comes after an explicit request is a stop too; a new explicit request after it still goes.
it.each([
  ['automatic', false], ['automatic', true], ['manual', false], ['manual', true],
] as const)('a cancel that ends an older late watch and a newer %s preparation still holds back automatic preparation after a restart; after the recovery window=%s', async (mode, late) => {
  const f = fixture(); const e = await ended(f);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  if (mode === 'automatic') await e.maybeAutoCompact(conv);
  else {
    const started = e.startManualCompact(conv, {operatorInitiated: true});
    expect(started).toHaveProperty('attemptId');
    if ('completion' in started) void Promise.resolve(started.completion).catch(() => {});
    await tick(e);
  }
  expect(e.getPreparationState(seat)).toMatchObject({mode});
  e.cancelPreparation(seat);
  f.advance(late ? RESTART_RECOVERY_WINDOW_MS_DEFAULT + 60_000 : POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const restarted = f.daemon();
  const sent = f.writes.length;
  // Red before this change (manual): the explicit request's mode was read as having replaced the stop, so a preparation went.
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
  expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  const retry = restarted.startManualCompact(conv, {operatorInitiated: true});
  expect(retry).toHaveProperty('attemptId');
  if ('completion' in retry) await retry.completion;
  expect(f.writes.length).toBeGreaterThan(sent);
});

// The operator's cancel is what counts, not when the older attempt began: an explicit request that failed before the cancel
// doesn't release the stop the cancel made, and a new explicit request after it still goes.
it('a cancel after an earlier explicit request failed still holds back automatic preparation after a restart', async () => {
  const f = fixture(); const e = await ended(f);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  // B: an explicit request that stops before sending anything, for a reason that isn't a cancel (the writer a failed delivery uses).
  const failed = e.startManualCompact(conv, {operatorInitiated: true});
  expect(failed).toHaveProperty('attemptId');
  if ('completion' in failed) void Promise.resolve(failed.completion).catch(() => {});
  (e as unknown as {stopPreparation: (session: string, reason: string) => void}).stopPreparation(seat, 'session_missing');
  const b = e.getPreparationState(seat)!;
  expect(b).toMatchObject({mode: 'manual', status: 'stopped', reason: 'session_missing'});
  f.advance(60_000);
  // C: another explicit request, cancelled together with the older attempt's watch.
  const started = e.startManualCompact(conv, {operatorInitiated: true});
  expect(started).toHaveProperty('attemptId');
  if ('completion' in started) void Promise.resolve(started.completion).catch(() => {});
  await tick(e);
  expect(e.getPreparationState(seat)!.attemptId).not.toBe(b.attemptId);
  e.cancelPreparation(seat);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const restarted = f.daemon();
  const sent = f.writes.length;
  // Red before this change: B began after the older attempt and wasn't a cancel, so it was read as having replaced the stop.
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
  expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  const retry = restarted.startManualCompact(conv, {operatorInitiated: true});
  expect(retry).toHaveProperty('attemptId');
  if ('completion' in retry) await retry.completion;
  expect(f.writes.length).toBeGreaterThan(sent);
});

// The order of a cancel and an explicit request is the order they happened in, written once: a retried record write, or a
// request in the same millisecond, never reorders them across a restart.
const stopBeforeSending = (e: ClaudeCompactionEnforcer) =>
  (e as unknown as {stopPreparation: (session: string, reason: string) => void}).stopPreparation(seat, 'session_missing');

it('a cancel whose record write is retried at the next explicit request still counts as before that request, after a restart', async () => {
  const f = fixture(); const e = await compact(f);
  // The cancel's record write fails (its folder can't be written for a moment), so the record stays dirty in memory.
  const folder = dirname(recordFiles.get(e)!);
  chmodSync(folder, 0o500);
  try { e.cancelPreparation(seat); } finally { chmodSync(folder, 0o700); }
  expect(recordOf(e).reason).not.toBe('compaction_cancelled');
  f.advance(60_000);
  // B: an explicit request after the cancel. Its admission retries the cancel's write first; then B stops without a /compact.
  const b = e.startManualCompact(conv, {operatorInitiated: true});
  expect(b).toHaveProperty('attemptId');
  if ('completion' in b) void Promise.resolve(b.completion).catch(() => {});
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
  stopBeforeSending(e);
  f.advance(RESTART_RECOVERY_WINDOW_MS_DEFAULT + 60_000);
  const restarted = f.daemon();
  const sent = f.writes.length;
  // Red before this change: the retried write stamped the cancel after B's start, so B read as earlier and the stop came back.
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length).toBeGreaterThan(sent);
});

it.each([
  ['an explicit request admitted right after the cancel, in the same millisecond, replaces the stop', true],
  ['a cancel right after an explicit request, in the same millisecond, still stops it', false],
] as const)('%s, after a restart', async (_case, requestLater) => {
  const f = fixture(); const e = await ended(f);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const request = () => {
    const r = e.startManualCompact(conv, {operatorInitiated: true});
    expect(r).toHaveProperty('attemptId');
    if ('completion' in r) void Promise.resolve(r.completion).catch(() => {});
    stopBeforeSending(e);
  };
  // No time passes between the two: the clock reads the same millisecond for both.
  if (requestLater) { e.cancelPreparation(seat); request(); } else { request(); e.cancelPreparation(seat); }
  f.advance(RESTART_RECOVERY_WINDOW_MS_DEFAULT + 60_000);
  const restarted = f.daemon();
  const sent = f.writes.length;
  // Red before this change, for the request after the cancel: equal times read as not later, and the stop came back.
  await restarted.maybeAutoCompact(conv);
  if (requestLater) expect(f.writes.length).toBeGreaterThan(sent);
  else {
    expect(f.writes.length).toBe(sent);
    expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  }
});

// A clock that steps back between a cancel and an explicit request doesn't reorder them: after a restart, the newest attempt and
// the stop are read by their written-once orders, not by their wall-clock times.
it.each([
  ['an explicit request admitted after the cancel replaces the stop', true],
  ['a cancel after an explicit request still stops it', false],
] as const)('with the clock stepped back to before the cancelled attempt began, %s, after a restart', async (_case, requestLater) => {
  const f = fixture(); const e = await ended(f);
  const began: number = recordOf(e).startedAt;
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const request = () => {
    const r = e.startManualCompact(conv, {operatorInitiated: true});
    expect(r).toHaveProperty('attemptId');
    if ('completion' in r) void Promise.resolve(r.completion).catch(() => {});
    stopBeforeSending(e);
  };
  const stepBack = () => f.advance(began - 1_000 - f.now());
  if (requestLater) { e.cancelPreparation(seat); stepBack(); request(); } else { request(); stepBack(); e.cancelPreparation(seat); }
  expect(f.now()).toBeLessThan(began);
  f.advance(RESTART_RECOVERY_WINDOW_MS_DEFAULT + 60_000);
  const restarted = f.daemon();
  const sent = f.writes.length;
  // Red before this change, for the request after the cancel: the cancelled attempt began later by the clock, so it was read
  // as the newest and its stop came back.
  await restarted.maybeAutoCompact(conv);
  if (requestLater) expect(f.writes.length).toBeGreaterThan(sent);
  else {
    expect(f.writes.length).toBe(sent);
    expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  }
});

/** A record as a clock running ahead wrote it: its wall-clock times moved later by ms, its written-once orders unchanged. */
function writtenAhead(file: string, ms: number) {
  const r = JSON.parse(readFileSync(file, 'utf8'));
  for (const k of ['startedAt', 'updatedAt', 'compactWriteAt', 'endedAt', 'lateSignalWatchUntil']) if (typeof r[k] === 'number') r[k] += ms;
  writeFileSync(file, JSON.stringify(r));
}

// The owed late watch is read by the same orders: when the older attempt's times read later than a later attempt's (its clock
// ran ahead, then stepped back), the later attempt's /compact still ends the older watch, and a later unconfirmed attempt's own
// watch is the one owed. The newest attempt, still preparing, is the one recovered.
it.each([
  ['finished', true], ['ended unconfirmed', false],
] as const)('a restart reads an older watch by order when its clock ran ahead; the later attempt %s', async (_case, laterConfirmed) => {
  const f = fixture(); const e = await ended(f);
  const olderFile = recordFiles.get(e)!, older = recordOf(e).attemptId;
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
  await e.maybeAutoCompact(conv); const later = completeMap(e); await e.maybeAutoCompact(conv);
  expect(compacts(f)).toHaveLength(2);
  if (laterConfirmed) {
    report(f);
    for (let i = 0; i < 6; i++) await tick(e);
    expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
    f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 2);
    e.rearmAutomaticThreshold(seat);
  } else {
    f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
    expect(JSON.parse(readFileSync(join(dirname(later.mapPath), 'COMPACTION-STATE.json'), 'utf8'))).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
    f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  }
  await e.maybeAutoCompact(conv);
  const newest = e.getPreparationState(seat)!;
  expect(newest).toMatchObject({mode: 'automatic', status: 'waiting'});
  expect([older, later.attemptId]).not.toContain(newest.attemptId);
  writtenAhead(olderFile, 24 * 60 * 60_000);
  const restarted = f.daemon(); await tick(restarted);
  // Red before this change: the older attempt began later by the clock, so it was read as the newest and its watch came back.
  expect(restarted.getPreparationState(seat)).toMatchObject({attemptId: newest.attemptId, mode: 'automatic'});
  expect(restarted.getUnconfirmedCompaction(seat)?.attemptId ?? null).toBe(laterConfirmed ? null : later.attemptId);
});

const explicitRequestThatStops = (e: ClaudeCompactionEnforcer) => {
  const r = e.startManualCompact(conv, {operatorInitiated: true});
  expect(r).toHaveProperty('attemptId');
  if ('completion' in r) void Promise.resolve(r.completion).catch(() => {});
  stopBeforeSending(e);
  return e.getPreparationState(seat)!;
};

// A cancel whose record can't be written stays owned for the polls' retry even when its attempt isn't the seat's current
// record (none is, or a newer request is). The seat reports it unsaved until the retry lands; after that, a restart keeps
// the attempt cancelled.
it.each([
  ['no current attempt', false], ['a newer request current', true],
] as const)('a failed cancel write of an ended attempt is retried and saved, with %s', async (_case, newer) => {
  const f = fixture(); const e = await ended(f);
  const file = recordFiles.get(e)!, folder = dirname(file);
  if (newer) { f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3); explicitRequestThatStops(e); }
  chmodSync(folder, 0o500);
  let unsavedWhileFailing: unknown;
  try {
    e.cancelPreparation(seat);
    e.reconcilePreparations();
    unsavedWhileFailing = (e as unknown as {hasUnsavedRecord?: (s: string) => boolean}).hasUnsavedRecord?.(seat);
  } finally { chmodSync(folder, 0o700); }
  expect(JSON.parse(readFileSync(file, 'utf8')).reason).toBe('no_compact_boundary');
  e.reconcilePreparations();
  // Red before this change: the failed write left with its temporary holder, so no poll retried it and the record kept its
  // open late-report watch.
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
  expect(unsavedWhileFailing).toBe(true);
  expect(e.hasUnsavedRecord(seat)).toBe(false);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  const restarted = f.daemon(); const sent = f.writes.length;
  report(f);
  for (let i = 0; i < 3; i++) await tick(restarted);
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
});

// An explicit request that had already stopped, then cancelled: its record says so, so after a restart it doesn't read as
// having replaced the earlier cancel's stop. A new explicit request still goes.
it('a cancel of an explicit request that had already stopped is saved, and the earlier stop holds after a restart', async () => {
  const f = fixture(); const e = await compact(f);
  e.cancelPreparation(seat);
  expect(recordOf(e)).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
  f.advance(60_000);
  const b = explicitRequestThatStops(e);
  expect(b).toMatchObject({mode: 'manual', status: 'stopped', reason: 'session_missing'});
  f.advance(1_000);
  e.cancelPreparation(seat);
  const bFile = join(dirname(b.mapPath), 'COMPACTION-STATE.json');
  f.advance(RESTART_RECOVERY_WINDOW_MS_DEFAULT + 60_000);
  const restarted = f.daemon(); const sent = f.writes.length;
  // Red before this change: the request's record kept its own stop reason, so it read as replacing the cancel's stop.
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
  const bRecord = JSON.parse(readFileSync(bFile, 'utf8'));
  expect(bRecord).toMatchObject({reason: 'preparation_cancelled'});
  expect(typeof bRecord.cancelledOrder).toBe('number');
  expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  const retry = restarted.startManualCompact(conv, {operatorInitiated: true});
  expect(retry).toHaveProperty('attemptId');
  if ('completion' in retry) await retry.completion;
  expect(f.writes.length).toBeGreaterThan(sent);
});

// A cancel after the attempt's late-report watch has ended still stops that attempt: no automatic preparation follows, and the
// late report isn't accepted after its deadline. A new explicit request still goes.
it('a cancel after the late-report watch has ended still stops automatic preparation', async () => {
  const f = fixture(); const e = await ended(f);
  const file = recordFiles.get(e)!, attemptId = recordOf(e).attemptId;
  f.advance(LATE_COMPACT_SIGNAL_WATCH_MS_DEFAULT + 60_000);
  await tick(e);
  expect(e.getUnconfirmedCompaction(seat)).toMatchObject({attemptId});
  e.cancelPreparation(seat);
  const sent = f.writes.length;
  // Red before this change: the cancel found no watch or attempt to stop, so a high-usage poll began another preparation.
  await e.maybeAutoCompact(conv);
  expect(f.writes.length).toBe(sent);
  expect(e.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
  expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({phase: 'ended', reason: 'compaction_cancelled'});
  expect(JSON.parse(readFileSync(file, 'utf8')).lateSignalWatchUntil).toBeUndefined();
  report(f);
  for (let i = 0; i < 3; i++) await tick(e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  const retry = e.startManualCompact(conv, {operatorInitiated: true});
  expect(retry).toHaveProperty('attemptId');
  if ('completion' in retry) await retry.completion;
  expect(f.writes.length).toBeGreaterThan(sent);
});

// Two attempts that started in the same millisecond: the one written last, the replacement, is the newer. Here the newer one is
// still preparing, so after a restart the older attempt's late report still owes nothing, as in memory.
it('a restart reads the replacement as the newer attempt when both started in the same millisecond', async () => {
  const f = fixture(); const e = await ended(f);
  const older = recordOf(e);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  await e.maybeAutoCompact(conv);
  const newer = e.getPreparationState(seat)!;
  expect(newer).toMatchObject({mode: 'automatic', status: 'waiting'});
  const newerFile = join(dirname(newer.mapPath!), 'COMPACTION-STATE.json');
  writeFileSync(newerFile, JSON.stringify({...JSON.parse(readFileSync(newerFile, 'utf8')), startedAt: older.startedAt}));
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: older.attemptId});
  // Red before this change, when the directory listed the older attempt first: it was taken as the newest, the newer attempt
  // wasn't held, and the late report sent the sequence.
  report(f);
  for (let i = 0; i < 3; i++) await tick(restarted);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

// The same occupant read only after the restart still holds the cancel; another occupant, read then or at the restart, isn't
// bound by it.
it.each([
  ['the same occupant, unreadable at the restart', null, 'generation-one', true],
  ['another occupant, unreadable at the restart', null, 'generation-two', false],
  ['another occupant at the restart', 'generation-two', 'generation-two', false],
])('a cancel across a restart, %s', async (_case, atRestart, after, holds) => {
  const f = fixture(); const e = await ended(f);
  e.cancelPreparation(seat);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  f.generation(atRestart);
  const sent = f.writes.length;
  const restarted = f.daemon();
  await restarted.maybeAutoCompact(conv);
  f.generation(after);
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  await restarted.maybeAutoCompact(conv);
  expect(f.writes.length > sent).toBe(!holds);
  if (holds) expect(restarted.getPreparationState(seat)).toMatchObject({status: 'stopped', reason: 'compaction_cancelled'});
});

// Red before: the restart scan took the record written last as the newest, so a transcript path written to the older watch's
// record made that ended attempt outrank the newer one still preparing, which was then not recovered.
it('a restart keeps the newer preparing attempt after a write to the older watch\'s record, and the older watch beside it', async () => {
  const f = fixture(); const e = f.daemon();
  const noPath = {...conv, transcriptPath: undefined};
  await e.maybeAutoCompact(noPath); const older = completeMap(e); await e.maybeAutoCompact(noPath);
  expect(compacts(f)).toHaveLength(1);
  const olderFile = join(dirname(older.mapPath), 'COMPACTION-STATE.json');
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT); await tick(e);
  expect(JSON.parse(readFileSync(olderFile, 'utf8'))).toMatchObject({phase: 'ended', reason: 'no_compact_boundary'});
  f.advance(POST_COMPACT_RESTORE_COOLDOWN_MS_DEFAULT * 3);
  await e.maybeAutoCompact(noPath);
  const newer = e.getPreparationState(seat)!;
  expect(newer).toMatchObject({mode: 'automatic', status: 'waiting'});
  expect(newer.attemptId).not.toBe(older.attemptId);
  const newerFile = join(dirname(newer.mapPath), 'COMPACTION-STATE.json');
  // The seat's transcript path reaches the older watch, whose /compact carried none: its record is written last.
  f.advance(1_000);
  (e as any).noteTranscriptPath({sessionName: seat, transcriptPath: conv.transcriptPath});
  const olderRecord = JSON.parse(readFileSync(olderFile, 'utf8')), newerRecord = JSON.parse(readFileSync(newerFile, 'utf8'));
  expect(olderRecord.compactTranscriptPath).toBe(conv.transcriptPath);
  expect(olderRecord.updatedAt).toBeGreaterThan(newerRecord.updatedAt);
  expect(olderRecord.startedAt).toBeLessThan(newerRecord.startedAt);
  const restarted = f.daemon(); await tick(restarted);
  expect(restarted.getPreparationState(seat)).toMatchObject({attemptId: newer.attemptId, mode: 'automatic'});
  expect(restarted.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: older.attemptId, reason: 'no_compact_boundary'});
});
