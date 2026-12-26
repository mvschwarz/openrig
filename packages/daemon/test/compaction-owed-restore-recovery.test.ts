// #5231: a seat whose compaction or restore goes wrong gets back to work.
// 1. An owed restore step never holds off every later preparation: a seat that doesn't read idle after it compacted keeps
//    its owed step for a bound; after it, a fresh sample of the same conversation over the threshold starts a new
//    preparation that replaces the owed step, and the new request names the earlier attempt and map.
// 2. The restore request says how many compactions this conversation had after its map was prepared, and when, so an agent
//    restoring from an older map knows it predates them. What the transcript can't show reads unknown, never a count.
// 3. A /compact whose compaction was never confirmed (no_compact_boundary) gets one continuation through the same owed-step
//    delivery: it names the attempt and its kept map and claims nothing. A late boundary takes the same attempt's steps.
// The real enforcer, delivery guard and session transport over a fake tmux, as in compaction-session-start-signal.test.ts.
import {afterEach, expect, it, vi} from 'vitest';
import {mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, appendFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ClaudeCompactionEnforcer, COMPACT_SIGNAL_WAIT_MS_DEFAULT, OWED_STAGE_YIELD_MS_DEFAULT, buildPostCompactTurnBoundaryPrompt, type CompactSignal} from '../src/domain/claude-compaction-enforcer.js';
import {SessionTransport} from '../src/domain/session-transport.js';
import {SeatDeliveryGuard} from '../src/domain/seat-delivery-guard.js';
import {TerminalPolicyRefusal} from '../src/domain/terminal-policy.js';

const seat = 'writer@demo';
const POLL = 30_000;
const homes: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const h of homes.splice(0)) rmSync(h, {recursive: true, force: true}); });
const iso = (ms: number) => new Date(ms).toISOString();

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'compaction-owed-')); homes.push(home);
  let clock = Date.parse('2026-12-26T10:00:00.000Z'), generation = 'generation-one', body = '', busy = false;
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
  // A seat that goes from one turn straight into the next reads running on every look.
  (transport as any).classifySendReadiness = async () => busy
    ? ({state: 'running', reason: 'fixture_busy', evidenceSource: 'fixture'}) : ({state: 'idle', reason: 'fixture', evidenceSource: 'fixture'});
  (transport as any).diagnoseProducerLink = async () => 'fixture';
  (transport as any).capture = async () => ({ok: true, sessionName: seat, content: body, inputBox: {status: body ? 'typed' : 'empty'}});
  const settings = {resolveClaudeCompactionPolicy: () => policy};
  const signals: CompactSignal[] = [];
  const since = vi.fn((_session: string, sinceMs: number, gen: string): CompactSignal | null =>
    signals.filter((s) => s.observedAt >= sinceMs && s.generation === gen).sort((a, b) => a.observedAt - b.observedAt)[0] ?? null);
  // The seat's own conversation transcript, in the shape Claude Code writes it.
  const transcriptPath = join(home, 'native-one.jsonl');
  writeFileSync(transcriptPath, JSON.stringify({type: 'assistant', message: {content: 'earlier'}, timestamp: iso(clock - 3_600_000), sessionId: 'native-one'}) + '\n');
  const daemon = (options: NonNullable<ConstructorParameters<typeof ClaudeCompactionEnforcer>[2]> = {}) =>
    new ClaudeCompactionEnforcer(settings as any, transport, {openrigHome: home, daemonInstance: randomUUID(), now: () => clock, sleep: async (ms) => { clock += ms; },
      resolveOccupantGeneration: () => generation, compactSignalSince: since, ...options});
  const transcript = {
    path: transcriptPath,
    boundary: (at: number, trigger = 'manual') => appendFileSync(transcriptPath, JSON.stringify({type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', compactMetadata: {trigger}, timestamp: iso(at), sessionId: 'native-one'}) + '\n'),
    command: (at: number) => appendFileSync(transcriptPath, JSON.stringify({type: 'user', message: {role: 'user', content: '<command-name>/compact</command-name>'}, timestamp: iso(at), sessionId: 'native-one'}) + '\n'),
  };
  return {daemon, transport, writes, policy, signals, home, transcript, now: () => clock, advance: (ms: number) => { clock += ms; },
    busy: (b: boolean) => { busy = b; }, generation: (g: string) => { generation = g; }};
}
type F = ReturnType<typeof fixture>;
const conv = (f: F, extra: Record<string, unknown> = {}) => ({sessionName: seat, runtime: 'claude-code', usedPercentage: 90, sessionId: 'native-one', transcriptPath: f.transcript.path, sampledAt: iso(f.now()), ...extra});
const preparations = (f: F) => f.writes.filter((t) => t.startsWith('OpenRig automatic compaction preparation is now required.'));
const compacts = (f: F) => f.writes.filter((t) => t.startsWith('/compact'));
const boundaries = (f: F) => f.writes.filter((t) => t === buildPostCompactTurnBoundaryPrompt());
const restores = (f: F) => f.writes.filter((t) => t.includes('restoring this Claude session after compaction'));
const audits = (f: F) => f.writes.filter((t) => t.startsWith('Now audit your compaction restore'));
const continuations = (f: F) => f.writes.filter((t) => t.startsWith('OpenRig compaction notice: the /compact'));
const sequences = (f: F) => ({boundaries: boundaries(f).length, restores: restores(f).length, audits: audits(f).length});
function completeMap(e: ClaudeCompactionEnforcer) {
  const a = e.getPreparationState(seat)!; mkdirSync(dirname(a.mapPath), {recursive: true});
  writeFileSync(a.mapPath + '.tmp', `# Restore map\nCurrent work and next step.\n${a.marker}\n`);
  return a;
}
async function tick(e: ClaudeCompactionEnforcer) {
  const outcome = e.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})
    ? await e.drainPendingPostCompactStage({sessionName: seat, runtime: 'claude-code'})
    : await e.drainPendingPreparedCompact({sessionName: seat, runtime: 'claude-code'});
  e.reconcilePreparations();
  return outcome;
}
async function compact(f: F, options = {}) {
  const e = f.daemon(options); await e.maybeAutoCompact(conv(f)); const map = completeMap(e); await e.maybeAutoCompact(conv(f));
  expect(compacts(f)).toHaveLength(1);
  return {e, attemptId: map.attemptId, mapPath: map.mapPath, record: join(dirname(map.mapPath), 'COMPACTION-STATE.json')};
}
const readRecord = (file: string) => JSON.parse(readFileSync(file, 'utf8'));

// --- 1. Recovery -------------------------------------------------------------------------------------------------------

it('a seat that never reads idle after it compacted: past the bound, a fresh sample over the threshold starts a new preparation naming the earlier map', async () => {
  const f = fixture(); const first = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  // Within the bound the owed turn boundary holds: no new preparation, however high the context climbs.
  for (let t = 0; t < OWED_STAGE_YIELD_MS_DEFAULT - 5 * 60_000; t += 5 * 60_000) {
    f.advance(5 * 60_000);
    expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toMatchObject({triggered: false});
  }
  expect(preparations(f)).toHaveLength(1);
  expect(boundaries(f)).toHaveLength(0);
  f.advance(10 * 60_000);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  const request = preparations(f)[1]!;
  expect(request).toContain(first.attemptId);
  expect(request).toContain(first.mapPath);
  expect(request).toContain('post-compaction turn boundary');
  const replacing = first.e.getPreparationState(seat)!;
  expect(replacing.attemptId).not.toBe(first.attemptId);
  expect(replacing.supersedes).toMatchObject({attemptId: first.attemptId, mapPath: first.mapPath, phase: 'turn_boundary', cause: 'undelivered'});
  expect(first.e.hasPendingPostCompactStage(seat)).toBe(false);
  expect(readRecord(first.record)).toMatchObject({phase: 'ended', reason: 'restore_superseded'});
  // The earlier attempt's steps are never sent later.
  f.busy(false);
  for (let i = 0; i < 4; i++) await tick(first.e);
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
});

it('the owed step keeps its place for a sample that is old, below the threshold, of another conversation, or while automatic compaction is off', async () => {
  const f = fixture(); const first = await compact(f);
  f.advance(60_000);
  const confirmed = f.now();
  f.signals.push({observedAt: confirmed, generation: 'generation-one'});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  // A sample taken before the compaction was confirmed shows the context it had then.
  expect(await first.e.maybeAutoCompact(conv(f, {sampledAt: iso(confirmed - 1_000)}))).toMatchObject({triggered: false});
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 40}))).toMatchObject({triggered: false});
  f.policy.enabled = false;
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  f.policy.enabled = true;
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  // Another conversation's sample is no growth of this one: it ends this conversation's owed step as before (#3389), and
  // starts nothing in its place.
  expect(await first.e.maybeAutoCompact(conv(f, {sessionId: 'native-two'}))).toMatchObject({triggered: false});
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getPreparationState(seat)?.supersedes).toBeUndefined();
});

it('a seat whose terminal policy refuses OpenRig\'s compaction keeps its owed step: nothing is retired for a preparation that cannot begin', async () => {
  let refuse = false;
  const f = fixture();
  const first = await compact(f, {terminalPolicies: {check: () => { if (refuse) throw new TerminalPolicyRefusal('openrig' as never, 'compaction' as never); }} as never});
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  refuse = true;
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(readRecord(first.record).reason).not.toBe('restore_superseded');
  expect(preparations(f)).toHaveLength(1);
});

it('the yield also holds after a restart: the bound runs from the recorded compaction, not from the restart', async () => {
  const f = fixture(); const first = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT - 60_000);
  await first.e.maybeAutoCompact(conv(f));
  const restarted = f.daemon();
  f.advance(2 * 60_000);
  expect(await restarted.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  expect(restarted.getPreparationState(seat)?.supersedes).toMatchObject({attemptId: first.attemptId, cause: 'undelivered'});
});

// --- 2. Disclosure -----------------------------------------------------------------------------------------------------

it('a restore request sent after later compactions says how many, when, and that the map predates them', async () => {
  const f = fixture(); const first = await compact(f);
  const prepared = readRecord(first.record).mapReadyAt as number;
  const own = f.now() + 60_000; f.transcript.command(f.now() + 1_000); f.transcript.boundary(own);
  f.signals.push({observedAt: own, generation: 'generation-one'});
  f.busy(true);
  f.advance(40 * 60_000); const later1 = f.now(); f.transcript.boundary(later1, 'auto');
  f.advance(40 * 60_000); const later2 = f.now(); f.transcript.boundary(later2, 'auto');
  f.busy(false);
  for (let i = 0; i < 3; i++) await tick(first.e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  const request = restores(f)[0]!;
  expect(request).toContain(`This conversation compacted 3 times after this attempt's restore map was prepared (${iso(prepared)}): at ${iso(own)}, ${iso(later1)} and ${iso(later2)}.`);
  expect(request).toContain('The map predates the later 2');
  expect(request).toContain('reconcile the newest restore packet and the transcript after');
});

it('a restore request after only its own compaction says nothing more; one whose transcript cannot be read says unknown, with no count', async () => {
  const f = fixture(); const first = await compact(f);
  const own = f.now() + 60_000; f.transcript.command(f.now() + 1_000); f.transcript.boundary(own);
  f.signals.push({observedAt: own, generation: 'generation-one'});
  for (let i = 0; i < 3; i++) await tick(first.e);
  expect(restores(f)[0]).not.toContain('compacted');
  expect(restores(f)[0]).not.toContain("isn't known");

  const g = fixture(); const gFirst = await compact(g);
  rmSync(g.transcript.path);
  g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  for (let i = 0; i < 3; i++) await tick(gFirst.e);
  const request = restores(g)[0]!;
  expect(request).toContain("Whether this conversation compacted again after this attempt's restore map was prepared");
  expect(request).toContain("isn't known (transcript unreadable (ENOENT))");
  expect(request).not.toMatch(/compacted \d+ times/);
});

// --- 3. no_compact_boundary --------------------------------------------------------------------------------------------

// The transcript shows the /compact ran, with no boundary after it: the attempt ends unconfirmed at the bound.
const ranWithoutBoundary = (f: F) => f.transcript.command(f.now() + 1_000);

it('a /compact never confirmed: one continuation naming the attempt and its kept map, claiming nothing, and no restore steps', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  expect(await tick(first.e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  for (let i = 0; i < 4; i++) await tick(first.e);
  expect(continuations(f)).toHaveLength(1);
  const notice = continuations(f)[0]!;
  expect(notice).toContain(first.attemptId);
  expect(notice).toContain(first.mapPath);
  expect(notice).toContain('was not confirmed');
  expect(notice).toContain('If your earlier context is still present');
  expect(notice).not.toContain('restored from packet');
  expect(sequences(f)).toEqual({boundaries: 0, restores: 0, audits: 0});
  expect(first.e.hasPendingPostCompactStage(seat)).toBe(false);
  expect(first.e.getUnconfirmedCompaction(seat)).toMatchObject({attemptId: first.attemptId});
  expect(readRecord(first.record)).toMatchObject({phase: 'ended', reason: 'no_compact_boundary', continuationSentAt: expect.any(Number)});
  expect(readRecord(first.record).doneAt).toBeUndefined();
});

it('a busy seat keeps the continuation owed, retried and shown, across a restart, and a late boundary then takes the same attempt\'s steps', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 3; i++) { await tick(first.e); f.advance(POLL); }
  expect(continuations(f)).toHaveLength(0);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
  expect(readRecord(first.record)).toMatchObject({continuationOwed: true});
  const restarted = f.daemon();
  expect(restarted.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})).toBe(true);
  // The late boundary: the same attempt's steps take the place of the continuation, which is never sent.
  f.transcript.command(f.now() - 5_000); f.transcript.boundary(f.now());
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(false);
  for (let i = 0; i < 5; i++) await tick(restarted);
  expect(continuations(f)).toHaveLength(0);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(readRecord(first.record)).toMatchObject({attemptId: first.attemptId, phase: 'done'});
});

it('a late boundary after the continuation went still takes the steps once', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  for (let i = 0; i < 3; i++) await tick(first.e);
  expect(continuations(f)).toHaveLength(1);
  f.advance(5 * POLL);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 5; i++) await tick(first.e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
  expect(continuations(f)).toHaveLength(1);
});

it('a continuation for a seat with a new occupant is dropped, never sent to the new one', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  await tick(first.e); await tick(first.e);
  f.generation('generation-two'); f.busy(false);
  for (let i = 0; i < 3; i++) await tick(first.e);
  expect(continuations(f)).toHaveLength(0);
  expect(first.e.hasPendingPostCompactStage(seat)).toBe(false);
});
