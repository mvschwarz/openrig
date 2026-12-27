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
import {mkdirSync, writeFileSync, rmSync, mkdtempSync, readFileSync, appendFileSync, chmodSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ClaudeCompactionEnforcer, COMPACT_SIGNAL_WAIT_MS_DEFAULT, OWED_STAGE_YIELD_MS_DEFAULT, AUTO_RETRY_AFTER_STOP_MS_DEFAULT, buildPostCompactTurnBoundaryPrompt, type CompactSignal} from '../src/domain/claude-compaction-enforcer.js';
import {SessionTransport} from '../src/domain/session-transport.js';
import {SeatDeliveryGuard} from '../src/domain/seat-delivery-guard.js';
import {TerminalPolicyRefusal} from '../src/domain/terminal-policy.js';

// Which attempt each restore packet claim names (the real claim still runs).
const packetClaims = vi.hoisted(() => [] as Array<string | null>);
// Which attempts' restore packet claims the enforcer releases (the real release still runs).
const packetReleases = vi.hoisted(() => [] as Array<string | null>);
vi.mock('../src/domain/compaction-packet-retention.js', async (original) => {
  const actual = await original<typeof import('../src/domain/compaction-packet-retention.js')>() as Record<string, unknown> & typeof import('../src/domain/compaction-packet-retention.js');
  const release = actual['releaseRestorePacketClaim'] as ((input: {attemptId: string | null}) => unknown) | undefined;
  return {...actual, claimRestorePacket: (input: Parameters<typeof actual.claimRestorePacket>[0]) => { packetClaims.push(input.attemptId); return actual.claimRestorePacket(input); },
    ...(release ? {releaseRestorePacketClaim: (input: {attemptId: string | null}) => { packetReleases.push(input.attemptId); return release(input); }} : {})};
});

const seat = 'writer@demo';
const POLL = 30_000;
const homes: string[] = [];
const locked: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const d of locked.splice(0)) chmodSync(d, 0o755); for (const h of homes.splice(0)) rmSync(h, {recursive: true, force: true}); });
const lock = (dir: string) => { chmodSync(dir, 0o555); locked.push(dir); };
const unlock = (dir: string) => { chmodSync(dir, 0o755); locked.splice(locked.indexOf(dir), 1); };
const iso = (ms: number) => new Date(ms).toISOString();

function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'compaction-owed-')); homes.push(home);
  let clock = Date.parse('2026-12-26T10:00:00.000Z'), generation = 'generation-one', body = '', busy = false, prompt = false;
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
  (transport as any).classifySendReadiness = async () => prompt
    ? ({state: 'needs_input', reason: 'fixture_prompt', evidenceSource: 'fixture'}) : busy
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
    busy: (b: boolean) => { busy = b; }, generation: (g: string) => { generation = g; }, draft: (text: string) => { body = text; }, prompt: (p: boolean) => { prompt = p; }};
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

// the owed step ends only when the new attempt holds its own record, which names it with its occupant and conversation.
it('a live-conversation delay holds the yield with the owed step still owed, across a restart, and the replacement names it durably', async () => {
  let recent = false;
  const f = fixture();
  (f.policy as Record<string, unknown>)['liveConversationMaxDelayMinutes'] = 60;
  const talk = {lastConversationMessageAt: () => recent ? {at: f.now() - 1_000, sender: 'mike@external', route: 'written_send' as const} : null};
  const first = await compact(f, talk);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  recent = true; // a person is talking to the seat when the yield comes due
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false, reason: 'live_conversation_delayed'});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(readRecord(first.record)).toMatchObject({phase: 'turn_boundary'});
  expect(preparations(f)).toHaveLength(1);
  // A restart in the delay: the owed step is still owed, from its record.
  const restarted = f.daemon(talk);
  expect(restarted.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})).toBe(true);
  recent = false;
  f.advance(6 * 60_000); // the last message is no longer recent
  expect(await restarted.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(readRecord(first.record)).toMatchObject({phase: 'ended', reason: 'restore_superseded'});
  const replacing = restarted.getPreparationState(seat)!;
  expect(replacing.supersedes).toMatchObject({attemptId: first.attemptId, occupantGeneration: 'generation-one', sessionId: 'native-one', compaction: 'confirmed'});
  // And a restart before the replacement compacts still names it.
  expect(f.daemon(talk).getPreparationState(seat) ?? (await (async () => { const d = f.daemon(talk); d.recoverSeat({sessionName: seat, runtime: 'claude-code'}); return d.getPreparationState(seat); })())).toMatchObject({
    attemptId: replacing.attemptId, supersedes: {attemptId: first.attemptId}});
});

it('a new occupant during the delay drops the owed step, and its preparation names no earlier map', async () => {
  const f = fixture();
  (f.policy as Record<string, unknown>)['liveConversationMaxDelayMinutes'] = 60;
  let recent = false;
  const first = await compact(f, {lastConversationMessageAt: () => recent ? {at: f.now() - 1_000, sender: 'mike@external', route: 'written_send' as const} : null});
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  recent = true;
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({reason: 'live_conversation_delayed'});
  f.generation('generation-two'); recent = false;
  f.advance(60_000);
  await first.e.maybeAutoCompact(conv(f));
  await first.e.maybeAutoCompact(conv(f));
  expect(first.e.getOwedRestore(seat)).toBeNull();
  expect(first.e.getPreparationState(seat)?.supersedes).toBeUndefined();
});

// a /compact whose result was lost isn't a confirmed compaction in the replacement's words.
it('a lost /compact result with text left in the box: the replacement says it may have been written, not that it compacted', async () => {
  const f = fixture();
  const e = f.daemon(); await e.maybeAutoCompact(conv(f)); const map = completeMap(e);
  // The /compact Enter's result is lost: the text stays in the box.
  const tmux = (f.transport as unknown as {tmuxAdapter: {sendKeys: ReturnType<typeof vi.fn>}}).tmuxAdapter;
  tmux.sendKeys.mockImplementationOnce(async () => { throw new Error('tmux went away mid-Enter'); });
  await e.maybeAutoCompact(conv(f));
  expect(e.getPreparationState(seat)).toMatchObject({compact: 'uncertain'});
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  // While the /compact text may be in the box, nothing takes its place: a later Enter could submit it.
  expect(await e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  expect(preparations(f)).toHaveLength(1);
  // The box is cleared while the seat works: the step's turn can't come, and the box is empty, so the yield goes.
  f.busy(true); f.draft('');
  expect(await e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  const request = preparations(f)[1]!;
  expect(request).toContain(map.attemptId);
  expect(request).toContain("may have been written");
  expect(request).not.toContain('it compacted (confirmed');
  expect(e.getPreparationState(seat)?.supersedes).toMatchObject({compaction: 'possibly_written'});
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
  expect(request).toContain('The map predates them and the work between them');
  expect(request).toContain(`reconcile the newest restore packet and the transcript after ${iso(own)}`);
  // Which boundary was this attempt's own isn't matched, so none is named as this restore's.
  expect(request).not.toContain('This restore is for');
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

// what couldn't be checked is said as unknown, never left out.
it('a restore request with no transcript path, or a map whose preparation time wasn\'t recorded, says unknown, with the reason', async () => {
  const f = fixture(); const first = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  const noPath = f.daemon({compactSignalSince: undefined});
  // A record whose transcript path was never seen: the restore goes, and says what it couldn't check.
  const record = readRecord(first.record);
  writeFileSync(first.record, JSON.stringify({...record, compactTranscriptPath: undefined, sessionId: undefined}) + '\n');
  for (let i = 0; i < 3; i++) await tick(noPath);
  expect(restores(f)[0]).toContain("isn't known (no transcript path is known for this conversation)");

  const g = fixture(); const gFirst = await compact(g);
  const gRecord = readRecord(gFirst.record);
  delete gRecord.mapReadyAt;
  writeFileSync(gFirst.record, JSON.stringify(gRecord) + '\n');
  g.signals.push({observedAt: g.now(), generation: 'generation-one'});
  const legacy = g.daemon();
  for (let i = 0; i < 3; i++) await tick(legacy);
  expect(restores(g)[0]).toContain("Whether this conversation compacted again after this attempt's restore map was prepared isn't known (this map's preparation time wasn't recorded)");
  expect(restores(g)[0]).not.toMatch(/compacted \d+ times/);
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

// an operator's --skip-map /compact with no known occupant still gets the notice, under the same rule as that /compact.
it('a --skip-map /compact sent with no known occupant, never confirmed: the continuation still goes, once', async () => {
  const f = fixture();
  f.generation(null as never);
  const e = f.daemon();
  const outcome = await e.triggerManualCompact({sessionName: seat, runtime: 'claude-code', usedPercentage: 30, sessionId: 'native-one', transcriptPath: f.transcript.path}, {skipMap: true, operatorInitiated: true});
  expect(outcome).toMatchObject({triggered: true});
  expect(compacts(f)).toHaveLength(1);
  ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT + 60_000);
  for (let i = 0; i < 4; i++) await tick(e);
  expect(continuations(f)).toHaveLength(1);
  expect(e.getUnconfirmedCompaction(seat)?.detail).toContain('it tells the seat, once');
});

// The state says whether the seat was told.
it('an unconfirmed attempt whose notice is no longer owed after a restart says the seat wasn\'t told', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  await tick(first.e);
  expect(continuations(f)).toHaveLength(0);
  // A restart past the window a restart resumes owed steps in: the notice isn't owed again.
  const restarted = f.daemon({restartRecoveryWindowMs: 60_000});
  f.advance(5 * 60_000);
  restarted.recoverSeat({sessionName: seat, runtime: 'claude-code'});
  expect(restarted.hasPendingPostCompactStage(seat)).toBe(false);
  const detail = restarted.getUnconfirmedCompaction(seat)?.detail ?? '';
  expect(detail).toContain("didn't tell the seat: that notice wasn't sent and isn't owed any more");
  expect(detail).not.toContain('it tells the seat, once');
  expect(detail).not.toContain('no record');
});

// The yield ends the owed step only when its replacement truly holds it.
async function owedPastBound(f: F, options = {}) {
  const first = await compact(f, options);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  return first;
}

it('an occupant that can\'t be read at the yield poll: the step stays owed and its notices aren\'t settled', async () => {
  const f = fixture();
  const ended = vi.fn();
  const first = await owedPastBound(f, {onCompactionDebtEnded: ended});
  ended.mockClear();
  f.generation(null as never);
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(ended).not.toHaveBeenCalledWith(expect.objectContaining({reason: 'attempt_superseded'}));
  expect(preparations(f)).toHaveLength(1);
});

it('a replacement whose record can\'t be saved isn\'t sent: the earlier step stays owed, its notices stay open, and a restart still owes it', async () => {
  const f = fixture();
  const ended = vi.fn();
  const first = await owedPastBound(f, {onCompactionDebtEnded: ended});
  ended.mockClear();
  const seatFolder = dirname(dirname(first.mapPath));
  lock(seatFolder); // the new attempt's folder and record can't be written
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false, reason: 'preparation_record_unsaved'});
  expect(preparations(f)).toHaveLength(1);
  expect(ended).not.toHaveBeenCalledWith(expect.objectContaining({reason: 'attempt_superseded'}));
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary', mapPath: first.mapPath});
  expect(readRecord(first.record)).toMatchObject({phase: 'turn_boundary'});
  expect(first.e.hasUnsavedRecord(seat)).toBe(false);
  const restarted = f.daemon();
  expect(restarted.hasPendingPostCompactStage(seat, {cwd: null, runtime: 'claude-code'})).toBe(true);
  expect(restarted.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary', mapPath: first.mapPath});
});

it('once the replacement\'s record can be saved, the next poll\'s yield goes ahead and the earlier record ends after it', async () => {
  const f = fixture(); const first = await owedPastBound(f);
  const seatFolder = dirname(dirname(first.mapPath));
  lock(seatFolder);
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  unlock(seatFolder);
  f.advance(POLL);
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  const replacement = first.e.getPreparationState(seat)!;
  expect(readRecord(join(dirname(replacement.mapPath), 'COMPACTION-STATE.json'))).toMatchObject({attemptId: replacement.attemptId,
    supersedes: {attemptId: first.attemptId}});
  expect(readRecord(first.record)).toMatchObject({phase: 'ended', reason: 'restore_superseded'});
  expect(first.e.hasUnsavedRecord(seat)).toBe(false);
});

it('a replacement that can\'t begin (its preparation folder can\'t be made) settles none of the earlier step\'s notices', async () => {
  const f = fixture();
  const ended = vi.fn();
  const first = await owedPastBound(f, {onCompactionDebtEnded: ended});
  ended.mockClear();
  const root = join(f.home, 'denied-root'); mkdirSync(root); lock(root);
  f.policy.preparationRoot = join(root, 'maps');
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false, reason: 'preparation_directory_unavailable'});
  expect(ended).not.toHaveBeenCalledWith(expect.objectContaining({reason: 'attempt_superseded'}));
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
});

it('an earlier record whose ended state can\'t be written is retried on later polls until it is', async () => {
  const f = fixture(); const first = await owedPastBound(f);
  lock(dirname(first.mapPath)); // the earlier attempt's own folder
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(readRecord(first.record).phase).not.toBe('ended');
  expect(first.e.hasUnsavedRecord(seat)).toBe(true);
  first.e.reconcilePreparations();
  expect(readRecord(first.record).phase).not.toBe('ended');
  unlock(dirname(first.mapPath));
  first.e.reconcilePreparations();
  expect(readRecord(first.record)).toMatchObject({phase: 'ended', reason: 'restore_superseded'});
  expect(first.e.hasUnsavedRecord(seat)).toBe(false);
});

it('a replacement not yet sent that moves to another conversation drops the earlier map, live and after a restart', async () => {
  const f = fixture(); const first = await owedPastBound(f);
  f.prompt(true); // the seat shows a prompt: the preparation request is positively not sent
  await first.e.maybeAutoCompact(conv(f));
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getPreparationState(seat)).toMatchObject({status: 'sending', supersedes: {attemptId: first.attemptId}});
  f.prompt(false);
  await first.e.maybeAutoCompact(conv(f, {sessionId: 'native-two'}));
  expect(first.e.getPreparationState(seat)?.supersedes).toBeUndefined();
  expect(preparations(f).slice(1).every((request) => !request.includes(first.attemptId))).toBe(true);
  const restarted = f.daemon(); restarted.recoverSeat({sessionName: seat, runtime: 'claude-code'});
  expect(restarted.getPreparationState(seat)?.supersedes).toBeUndefined();
});

it('an owed step whose conversation wasn\'t recorded keeps its map when it yields, said as possibly another conversation\'s', async () => {
  const f = fixture(); const first = await owedPastBound(f);
  await first.e.maybeAutoCompact(conv(f, {sampledAt: iso(f.now() - OWED_STAGE_YIELD_MS_DEFAULT - 120_000)})); // records the release
  const record = readRecord(first.record);
  delete record.sessionId;
  writeFileSync(first.record, JSON.stringify(record) + '\n');
  const restarted = f.daemon();
  f.advance(60_000);
  expect(await restarted.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(restarted.getPreparationState(seat)?.supersedes).toMatchObject({attemptId: first.attemptId, sessionId: null});
  expect(preparations(f).at(-1)).toContain("whose conversation wasn't recorded, so it may not be this conversation's");
  expect(preparations(f).at(-1)).toContain(first.mapPath);
  const again = f.daemon(); again.recoverSeat({sessionName: seat, runtime: 'claude-code'});
  expect(again.getPreparationState(seat)?.supersedes).toMatchObject({attemptId: first.attemptId, sessionId: null});
});

// --- 4. Review round at 4feb2f8c2 --------------------------------------------------------------------------------------

// A step whose text was pasted and whose Enter didn't go may still be in the box: retiring it then would let the
// replacement's Enter submit it. It stays owed until the box reads empty; the replacement then goes with input preserved.
it('an owed step pasted with its Enter lost stays owed while its text may be in the box, and yields only once the box reads empty', async () => {
  const f = fixture(); const first = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  const tmux = (f.transport as unknown as {tmuxAdapter: {sendKeys: ReturnType<typeof vi.fn>}}).tmuxAdapter;
  tmux.sendKeys.mockImplementationOnce(async () => { throw new Error('tmux went away mid-Enter'); });
  await tick(first.e);
  expect(boundaries(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)?.lastDelivery).toMatchObject({stage: 'turn_boundary', sent: true});
  f.busy(true);
  const send = vi.spyOn(f.transport, 'send');
  const forgotten: string[] = [];
  const transport = f.transport as unknown as {forgetOwnLeftover?: (session: string) => void};
  const own = transport.forgetOwnLeftover?.bind(f.transport);
  transport.forgetOwnLeftover = (session) => { forgotten.push(session); own?.(session); };
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  // The pasted step is still in the box: nothing replaces it, and nothing more is pasted onto it.
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toMatchObject({triggered: false});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(readRecord(first.record).reason).not.toBe('restore_superseded');
  expect(preparations(f)).toHaveLength(1);
  expect(forgotten).toEqual([]);
  // Someone clears the box: the step's text is gone, so it yields, and the replacement can't submit or join anything.
  f.draft('');
  f.advance(60_000);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  expect(readRecord(first.record)).toMatchObject({phase: 'ended', reason: 'restore_superseded'});
  expect(forgotten).toEqual([seat]);
  const replacement = send.mock.calls.find(([, text]) => String(text).startsWith('OpenRig automatic compaction preparation is now required.'));
  expect(replacement?.[2]).toMatchObject({preserveInput: true});
});

// The continuation's follow-on preparation is a new compaction: it needs a sample at or over the threshold like any other.
it('a continuation sent on a sample below the threshold starts no preparation; one at the threshold does', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  expect(await tick(first.e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  // Past the cooldown and the dedup window, the seat idle again with a small context.
  f.advance(60 * 60_000);
  f.busy(false);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 30}))).toMatchObject({triggered: true});
  expect(continuations(f)).toHaveLength(1);
  expect(preparations(f)).toHaveLength(1);
  f.advance(POLL);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 30}))).toMatchObject({triggered: false, reason: 'below_threshold'});
  expect(preparations(f)).toHaveLength(1);
});

it('a continuation sent on a sample at the threshold is followed by a new preparation', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  await tick(first.e);
  f.advance(60 * 60_000);
  f.busy(false);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 80}))).toEqual({triggered: true});
  expect(continuations(f)).toHaveLength(1);
  expect(preparations(f)).toHaveLength(2);
});

it('a continuation whose record can\'t be saved after it went is retried until it is, so a restart doesn\'t send it again', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  expect(await tick(first.e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  lock(dirname(first.record));
  await tick(first.e);
  expect(continuations(f)).toHaveLength(1);
  expect(readRecord(first.record)).toMatchObject({continuationOwed: true});
  expect(first.e.hasUnsavedRecord(seat)).toBe(true);
  unlock(dirname(first.record));
  first.e.reconcilePreparations();
  expect(readRecord(first.record).continuationOwed).toBeUndefined();
  expect(readRecord(first.record)).toMatchObject({continuationSentAt: expect.any(Number)});
  expect(first.e.hasUnsavedRecord(seat)).toBe(false);
  const restarted = f.daemon();
  for (let i = 0; i < 3; i++) await tick(restarted);
  expect(continuations(f)).toHaveLength(1);
});

it('an occupant the live resolver can\'t read at the yield poll is unknown, not the earlier occupant the delivery guard recorded', async () => {
  let unreadable = false;
  const f = fixture();
  const first = await compact(f, {resolveOccupantGeneration: () => unreadable ? null : 'generation-one'});
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  unreadable = true; // the guard still names generation-one
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(preparations(f)).toHaveLength(1);
});

it('a continuation pasted with its Enter lost, then confirmed late: the boundary step never submits or joins the notice', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  expect(await tick(first.e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  const tmux = (f.transport as unknown as {tmuxAdapter: {sendKeys: ReturnType<typeof vi.fn>}}).tmuxAdapter;
  tmux.sendKeys.mockImplementationOnce(async () => { throw new Error('tmux went away mid-Enter'); });
  await tick(first.e);
  expect(continuations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)?.lastDelivery).toMatchObject({stage: 'unconfirmed_continuation', sent: true});
  f.transcript.command(f.now() - 5_000); f.transcript.boundary(f.now());
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  for (let i = 0; i < 3; i++) { await tick(first.e); f.advance(POLL); }
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(boundaries(f)).toHaveLength(0);
  expect(continuations(f)).toHaveLength(1);
  // Cleared, the box takes the confirmed compaction's steps.
  f.draft('');
  for (let i = 0; i < 4; i++) await tick(first.e);
  expect(sequences(f)).toEqual({boundaries: 1, restores: 1, audits: 1});
});

// --- 5. Review round at 6d1052d21 --------------------------------------------------------------------------------------

async function continuationPastedEnterLost(f: F) {
  const first = await compact(f); ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  expect(await tick(first.e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  const tmux = (f.transport as unknown as {tmuxAdapter: {sendKeys: ReturnType<typeof vi.fn>}}).tmuxAdapter;
  tmux.sendKeys.mockImplementationOnce(async () => { throw new Error('tmux went away mid-Enter'); });
  await tick(first.e);
  expect(continuations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)?.lastDelivery).toMatchObject({stage: 'unconfirmed_continuation', sent: true});
  return first;
}

it('an unsent continuation whose text may be in the box: the follow-on preparation waits for an empty box, then goes with input preserved', async () => {
  const f = fixture(); const first = await continuationPastedEnterLost(f);
  const forgotten: string[] = [];
  const transport = f.transport as unknown as {forgetOwnLeftover?: (session: string) => void};
  const own = transport.forgetOwnLeftover?.bind(f.transport);
  transport.forgetOwnLeftover = (session) => { forgotten.push(session); own?.(session); };
  const send = vi.spyOn(f.transport, 'send');
  // No late confirmation; past the cooldown, the same conversation at the threshold.
  // The seat is working, so the continuation's retry can't go (send_failed).
  f.busy(true);
  f.advance(60 * 60_000);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90}))).toMatchObject({triggered: false});
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
  expect(forgotten).toEqual([]);
  // Someone clears the box: the continuation can no longer be submitted, so the new preparation goes, preserving input.
  f.draft('');
  f.advance(POLL);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90}))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  expect(forgotten).toEqual([seat]);
  const replacement = send.mock.calls.filter(([, text]) => String(text).startsWith('OpenRig automatic compaction preparation is now required.')).at(-1);
  expect(replacement?.[2]).toMatchObject({preserveInput: true});
  // A restart before that preparation goes keeps the rule from its record.
  expect(readRecord(join(dirname(first.e.getPreparationState(seat)!.mapPath), 'COMPACTION-STATE.json'))).toMatchObject({preserveInput: true});
});

it('an unsent continuation with a box that can\'t be read: no follow-on preparation, the notice stays owed', async () => {
  const f = fixture(); const first = await continuationPastedEnterLost(f);
  (f.transport as unknown as {capture: unknown}).capture = async () => ({ok: true, sessionName: seat, content: '', inputBox: {status: 'unknown'}});
  f.busy(true);
  f.advance(60 * 60_000);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90}))).toMatchObject({triggered: false});
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
});

it('a continuation never pasted still gives way to a preparation past its cooldown, as before', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  await tick(first.e);
  f.advance(60 * 60_000);
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90}))).toEqual({triggered: true});
  expect(continuations(f)).toHaveLength(0);
  expect(preparations(f)).toHaveLength(2);
});

// --- 6. Review round at 5a7a806f0 --------------------------------------------------------------------------------------

// A manual compaction retires a pasted continuation the same way: what it sends never submits or joins that notice.
for (const skipMap of [false, true]) {
  it(`a manual rig compact${skipMap ? ' --skip-map' : ''} over a pasted continuation preserves input and drops the notice's paste record`, async () => {
    const f = fixture(); const first = await continuationPastedEnterLost(f);
    const forgotten: string[] = [];
    const transport = f.transport as unknown as {forgetOwnLeftover?: (session: string) => void};
    const own = transport.forgetOwnLeftover?.bind(f.transport);
    transport.forgetOwnLeftover = (session) => { forgotten.push(session); own?.(session); };
    const send = vi.spyOn(f.transport, 'send');
    f.advance(POLL);
    const started = await first.e.triggerManualCompact({sessionName: seat, runtime: 'claude-code', usedPercentage: 30, sessionId: 'native-one', transcriptPath: f.transcript.path}, {skipMap, operatorInitiated: true});
    expect(started).not.toMatchObject({reason: 'already_in_progress'});
    await new Promise((r) => setTimeout(r, 0));
    expect(forgotten).toEqual([seat]);
    const firstSend = send.mock.calls.find(([, text]) => skipMap ? String(text).startsWith('/compact') : String(text).startsWith('OpenRig manual compaction was requested'));
    expect(firstSend, JSON.stringify(send.mock.calls.map(([, t]) => String(t).slice(0, 50)))).toBeDefined();
    expect(firstSend?.[2]).toMatchObject({preserveInput: true});
    expect(first.e.getOwedRestore(seat)?.stage).not.toBe('unconfirmed_continuation');
  });
}

// --- 7. With main's pending-restore threshold notice -------------------------------------------------------------------

it('a step pending over the threshold is reported within the bound, and past it a new preparation takes its place and settles that notice', async () => {
  const f = fixture();
  const reported: Array<{pendingOverThreshold?: {stage: string}}> = [];
  const ended = vi.fn();
  const first = await compact(f, {onRestoreDeliveryFailure: async (failure: {pendingOverThreshold?: {stage: string}}) => { reported.push(failure); }, onCompactionDebtEnded: ended});
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  f.advance(10 * 60_000);
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false});
  for (let i = 0; i < 6; i++) await Promise.resolve();
  expect(reported).toHaveLength(1);
  expect(reported[0]!.pendingOverThreshold).toMatchObject({stage: 'turn_boundary'});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(preparations(f)).toHaveLength(1);
  ended.mockClear();
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT);
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  for (let i = 0; i < 6; i++) await Promise.resolve();
  expect(preparations(f)).toHaveLength(2);
  const replacement = first.e.getPreparationState(seat)!.attemptId;
  expect(ended).toHaveBeenCalledWith(expect.objectContaining({reason: 'attempt_superseded', attemptId: replacement}));
  expect(reported).toHaveLength(1);
});

// --- 8. Review round at 29586ecd7 --------------------------------------------------------------------------------------

const suggestionBox = (f: F, confidence: 'high' | 'medium') => {
  (f.transport as unknown as {capture: unknown}).capture = async () => ({ok: true, sessionName: seat, content: 'suggested text', inputBox: {status: 'likely-suggestion', confidence}});
};

async function pastedStepPastBound(f: F, options = {}) {
  const first = await compact(f, options);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  const tmux = (f.transport as unknown as {tmuxAdapter: {sendKeys: ReturnType<typeof vi.fn>}}).tmuxAdapter;
  tmux.sendKeys.mockImplementationOnce(async () => { throw new Error('tmux went away mid-Enter'); });
  await tick(first.e);
  expect(first.e.getOwedRestore(seat)?.lastDelivery).toMatchObject({stage: 'turn_boundary', sent: true});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  return first;
}

for (const confidence of ['medium', 'high'] as const) {
  it(`the yield reads a ${confidence}-confidence suggestion as ${confidence === 'high' ? 'a clear box' : 'a box that may hold the step'}`, async () => {
    const f = fixture(); const first = await pastedStepPastBound(f);
    suggestionBox(f, confidence);
    const outcome = await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}));
    if (confidence === 'medium') {
      expect(outcome).toMatchObject({triggered: false});
      expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
      expect(preparations(f)).toHaveLength(1);
    } else {
      expect(outcome).toEqual({triggered: true});
      expect(preparations(f)).toHaveLength(2);
    }
  });

  it(`a pasted continuation's follow-on preparation reads a ${confidence}-confidence suggestion as ${confidence === 'high' ? 'clear' : 'not clear'}`, async () => {
    const f = fixture(); const first = await continuationPastedEnterLost(f);
    f.busy(true);
    f.advance(60 * 60_000);
    suggestionBox(f, confidence);
    await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90}));
    expect(preparations(f)).toHaveLength(confidence === 'high' ? 2 : 1);
    if (confidence === 'medium') expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
  });
}

it('a late-confirmed boundary step after a pasted continuation holds on a medium-confidence suggestion', async () => {
  const f = fixture(); const first = await continuationPastedEnterLost(f);
  f.transcript.command(f.now() - 5_000); f.transcript.boundary(f.now());
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  suggestionBox(f, 'medium');
  for (let i = 0; i < 3; i++) { await tick(first.e); f.advance(POLL); }
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(boundaries(f)).toHaveLength(0);
});

it('an occupant that becomes unknown while the yield reads the box: the step stays owed and nothing replaces it', async () => {
  let unreadable = false;
  const f = fixture();
  const ended = vi.fn();
  const first = await pastedStepPastBound(f, {resolveOccupantGeneration: () => unreadable ? null : 'generation-one', onCompactionDebtEnded: ended});
  ended.mockClear();
  // The box reads empty. The drain reads it first (its boundary step then finds the seat busy); during the yield's own read
  // the live occupant stops reading (the guard still names generation-one).
  let reads = 0;
  (f.transport as unknown as {capture: unknown}).capture = async () => { if (++reads >= 2) unreadable = true; return {ok: true, sessionName: seat, content: '', inputBox: {status: 'empty', confidence: 'high'}}; };
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toMatchObject({triggered: false});
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(preparations(f)).toHaveLength(1);
  expect(ended).not.toHaveBeenCalledWith(expect.objectContaining({reason: 'attempt_superseded'}));
});

it('a continuation that keeps failing opens no restore-delivery notice: it owes no restore', async () => {
  const f = fixture();
  const reported = vi.fn(async () => {});
  const first = await compact(f, {onRestoreDeliveryFailure: reported}); ranWithoutBoundary(f);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  expect(await tick(first.e)).toMatchObject({triggered: false, reason: 'no_compact_boundary'});
  f.prompt(true); // a permission prompt on screen: each try is refused
  for (let i = 0; i < 4; i++) { await tick(first.e); f.advance(POLL); }
  for (let i = 0; i < 6; i++) await Promise.resolve();
  expect(first.e.getOwedRestore(seat)?.lastDelivery).toMatchObject({stage: 'unconfirmed_continuation'});
  expect(first.e.getOwedRestore(seat)!.lastDelivery!.failures).toBeGreaterThanOrEqual(2);
  expect(reported).not.toHaveBeenCalled();
});

it('a paste-record cleanup that can\'t resolve the seat is retried on the next poll until it succeeds', async () => {
  const f = fixture(); const first = await pastedStepPastBound(f);
  f.draft('');
  const calls: string[] = [];
  let fail = true;
  const transport = f.transport as unknown as {forgetOwnLeftover?: (session: string) => boolean};
  const own = transport.forgetOwnLeftover?.bind(f.transport);
  transport.forgetOwnLeftover = (session) => { calls.push(session); if (fail) return false; return own?.(session) ?? true; };
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toEqual({triggered: true});
  expect(calls).toEqual([seat]);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining("couldn't drop the record of OpenRig's paste"), expect.anything());
  fail = false;
  f.advance(POLL);
  await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}));
  expect(calls).toEqual([seat, seat]);
  f.advance(POLL);
  await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95}));
  expect(calls).toEqual([seat, seat]);
});

it('forgetOwnLeftover falls back to the delivery guard\'s node when the seat record can\'t be read, and says false when neither resolves', () => {
  const f = fixture();
  const transport = f.transport as unknown as {getSessionMeta: () => unknown; ownLeftovers: Map<string, unknown>; tmuxAdapter: {deliveryGuard: {maybeTarget: (n: string) => unknown}}};
  transport.getSessionMeta = () => { throw new Error('database is locked'); };
  transport.ownLeftovers.set('node-one', {occupant: 'generation-one', text: 'pasted', pastedAt: f.now()});
  expect(f.transport.forgetOwnLeftover(seat)).toBe(true);
  expect(transport.ownLeftovers.has('node-one')).toBe(false);
  transport.ownLeftovers.set('node-one', {occupant: 'generation-one', text: 'pasted', pastedAt: f.now()});
  transport.tmuxAdapter.deliveryGuard.maybeTarget = () => null;
  expect(f.transport.forgetOwnLeftover(seat)).toBe(false);
  expect(transport.ownLeftovers.has('node-one')).toBe(true);
});

// --- 9. Review round at 3783f6f5c --------------------------------------------------------------------------------------

it('an observation that goes stale while the yield reads the box: the step stays owed and nothing replaces it', async () => {
  const f = fixture(); const first = await pastedStepPastBound(f);
  let stale = false, reads = 0;
  // The drain reads the box first (its boundary step then finds the seat busy); during the yield's own read the
  // conversation changes, so this poll's observation is no longer current.
  (f.transport as unknown as {capture: unknown}).capture = async () => { if (++reads >= 2) stale = true; return {ok: true, sessionName: seat, content: '', inputBox: {status: 'empty', confidence: 'high'}}; };
  expect(await first.e.maybeAutoCompact(conv(f, {usedPercentage: 95, isObservationCurrent: () => !stale}))).toMatchObject({triggered: false});
  expect(reads).toBeGreaterThanOrEqual(2);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'turn_boundary'});
  expect(preparations(f)).toHaveLength(1);
  expect(readRecord(first.record).reason).not.toBe('restore_superseded');
});

it('an observation that goes stale while the box of a pasted continuation is read: no follow-on preparation, the notice stays owed', async () => {
  const f = fixture(); const first = await continuationPastedEnterLost(f);
  f.busy(true);
  f.advance(60 * 60_000);
  let stale = false;
  (f.transport as unknown as {capture: unknown}).capture = async () => { stale = true; return {ok: true, sessionName: seat, content: '', inputBox: {status: 'empty', confidence: 'high'}}; };
  await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90, isObservationCurrent: () => !stale}));
  expect(stale).toBe(true);
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
});

it('a replacement whose folder could not be made leaves the earlier step owed, and its restore packet is claimed under the earlier attempt', async () => {
  const f = fixture(); const first = await owedPastBound(f);
  const root = join(f.home, 'denied-root'); mkdirSync(root); lock(root);
  f.policy.preparationRoot = join(root, 'maps');
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false, reason: 'preparation_directory_unavailable'});
  f.busy(false);
  packetClaims.length = 0;
  for (let i = 0; i < 3; i++) await tick(first.e);
  expect(restores(f)).toHaveLength(1);
  expect(packetClaims).toContain(first.attemptId);
  expect(packetClaims.every((id) => id === first.attemptId)).toBe(true);
});

it('an operator\'s unconfirmed /compact whose notice is recovered after a restart keeps its authority: it goes with automatic compaction off', async () => {
  const f = fixture();
  const e = f.daemon({lateCompactSignalWatchMs: 1});
  const outcome = await e.triggerManualCompact({sessionName: seat, runtime: 'claude-code', usedPercentage: 30, sessionId: 'native-one', transcriptPath: f.transcript.path}, {skipMap: true, operatorInitiated: true});
  expect(outcome).toMatchObject({triggered: true});
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT + 60_000);
  for (let i = 0; i < 2; i++) await tick(e);
  expect(continuations(f)).toHaveLength(0);
  expect(e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
  // Restart with automatic compaction turned off: the operator's own request still owes its notice.
  f.policy.enabled = false;
  f.busy(false);
  const restarted = f.daemon({lateCompactSignalWatchMs: 1});
  for (let i = 0; i < 3; i++) await tick(restarted);
  expect(continuations(f)).toHaveLength(1);
});

it('a yield over a --skip-map compaction that completed no map says the earlier attempt skipped its map, and asks nothing to be carried from one', async () => {
  const f = fixture();
  const e = f.daemon();
  expect(await e.triggerManualCompact({sessionName: seat, runtime: 'claude-code', usedPercentage: 30, sessionId: 'native-one', transcriptPath: f.transcript.path}, {skipMap: true, operatorInitiated: true})).toMatchObject({triggered: true});
  const earlier = e.getOwedRestore(seat)!;
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  expect(await e.maybeAutoCompact(conv(f, {usedPercentage: 95}))).toEqual({triggered: true});
  const request = preparations(f).at(-1)!;
  expect(request).toContain('skipped its restore map');
  expect(request).not.toContain('carry anything from it');
  expect(request).not.toContain(String(earlier.mapPath));
});

it('a replacement whose request never reached the seat: the next attempt still names the earlier map', async () => {
  const f = fixture(); const first = await owedPastBound(f);
  // A permission prompt comes up as the replacement is admitted: its request is refused before any write, every time.
  f.prompt(true);
  for (let i = 0; i < 4; i++) { await first.e.maybeAutoCompact(conv(f)); f.advance(POLL); }
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getPreparationState(seat)).toMatchObject({status: 'stopped'});
  // The prompt is answered; past the retry spacing, a fresh attempt asks for a map and names the earlier one.
  f.prompt(false);
  f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT);
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  expect(preparations(f).at(-1)).toContain(`attempt ${first.attemptId}`);
  expect(preparations(f).at(-1)).toContain(first.mapPath);
});

// --- 10. Read of the round at 3783f6f5c ------------------------------------------------------------------------------

it('a replacement whose request never reached the seat: with the live-conversation delay holding the next attempt, the attempt after the delay still names the earlier map', async () => {
  const f = fixture();
  let messaging = false;
  const lastConversationMessageAt = () => messaging ? {at: f.now() - 1_000, sender: 'alice@external', route: 'outbox_delivery' as const} : null;
  const first = await owedPastBound(f, {lastConversationMessageAt, liveConversationRecentMs: 60_000});
  (f.policy as unknown as {liveConversationMaxDelayMinutes: number}).liveConversationMaxDelayMinutes = 15;
  f.prompt(true);
  for (let i = 0; i < 4; i++) { await first.e.maybeAutoCompact(conv(f)); f.advance(POLL); }
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getPreparationState(seat)).toMatchObject({status: 'stopped'});
  f.prompt(false);
  f.advance(AUTO_RETRY_AFTER_STOP_MS_DEFAULT);
  // A person is talking to the seat: the opt-in delay holds the next attempt.
  messaging = true;
  expect(await first.e.maybeAutoCompact(conv(f))).toMatchObject({triggered: false, reason: 'live_conversation_delayed'});
  expect(preparations(f)).toHaveLength(1);
  // The conversation goes quiet; once it's no longer recent, the next attempt names the earlier one.
  messaging = false;
  f.advance(2 * 60_000);
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  expect(preparations(f).at(-1)).toContain(`attempt ${first.attemptId}`);
});

// --- 11. Review round at 4053644af ------------------------------------------------------------------------------------

it('an observation that goes stale while a never-pasted continuation is tried: no follow-on preparation begins', async () => {
  const f = fixture(); const first = await compact(f); ranWithoutBoundary(f);
  f.busy(true);
  f.advance(COMPACT_SIGNAL_WAIT_MS_DEFAULT);
  await tick(first.e);
  f.advance(60 * 60_000);
  // The continuation's send finds the seat busy; while it waits, the conversation changes.
  let stale = false;
  const transport = f.transport as unknown as {classifySendReadiness: () => Promise<unknown>};
  const busyRead = transport.classifySendReadiness;
  transport.classifySendReadiness = async () => { stale = true; return busyRead(); };
  await first.e.maybeAutoCompact(conv(f, {usedPercentage: 90, isObservationCurrent: () => !stale}));
  expect(stale).toBe(true);
  expect(preparations(f)).toHaveLength(1);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
});

/** An owed restore request, never written to the seat: the boundary went, then the seat stayed busy past the bound. */
async function owedRestorePastBound(f: F) {
  const first = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  await tick(first.e);
  expect(boundaries(f)).toHaveLength(1);
  f.busy(true);
  await tick(first.e);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'restore_prompt'});
  expect(restores(f)).toHaveLength(0);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  return first;
}

it('a restore request that never reached the seat, superseded by the yield: its packet claim is released', async () => {
  const f = fixture(); const first = await owedRestorePastBound(f);
  packetReleases.length = 0;
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(preparations(f)).toHaveLength(2);
  expect(packetReleases).toEqual([first.attemptId]);
});

it('a restore request that may have reached the seat keeps its packet claim when superseded: the agent may be using it', async () => {
  const f = fixture(); const first = await compact(f);
  f.signals.push({observedAt: f.now(), generation: 'generation-one'});
  await tick(first.e);
  // The restore request is pasted and its Enter is lost: it may be in the box, or may have gone.
  const tmux = (f.transport as unknown as {tmuxAdapter: {sendKeys: ReturnType<typeof vi.fn>}}).tmuxAdapter;
  tmux.sendKeys.mockImplementationOnce(async () => { throw new Error('tmux went away mid-Enter'); });
  await tick(first.e);
  expect(first.e.getOwedRestore(seat)?.lastDelivery).toMatchObject({stage: 'restore_prompt', sent: true});
  f.draft('');
  f.busy(true);
  f.advance(OWED_STAGE_YIELD_MS_DEFAULT + 60_000);
  packetReleases.length = 0;
  expect(await first.e.maybeAutoCompact(conv(f))).toEqual({triggered: true});
  expect(packetReleases).toEqual([]);
});

it('a manual compaction over a pasted continuation that can\'t begin leaves the notice owed, its paste still OpenRig\'s to finish', async () => {
  const f = fixture(); const first = await continuationPastedEnterLost(f);
  const forgotten: string[] = [];
  const transport = f.transport as unknown as {forgetOwnLeftover?: (session: string) => boolean};
  const own = transport.forgetOwnLeftover?.bind(f.transport);
  transport.forgetOwnLeftover = (session) => { forgotten.push(session); return own?.(session) ?? true; };
  const root = join(f.home, 'denied-root'); mkdirSync(root); lock(root);
  f.policy.preparationRoot = join(root, 'maps');
  f.advance(POLL);
  await first.e.triggerManualCompact({sessionName: seat, runtime: 'claude-code', usedPercentage: 30, sessionId: 'native-one', transcriptPath: f.transcript.path}, {operatorInitiated: true});
  await new Promise((r) => setTimeout(r, 0));
  expect(first.e.getPreparationState(seat)).toMatchObject({status: 'stopped'});
  expect(forgotten).toEqual([]);
  expect(first.e.getOwedRestore(seat)).toMatchObject({stage: 'unconfirmed_continuation'});
  expect(readRecord(first.record)).toMatchObject({continuationOwed: true});
});
