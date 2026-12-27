// #5053: what Claude Code's own transcript says became of a /compact. Lines in the shape and order Claude Code writes them:
// a compaction writes its compact_boundary, then the /compact command entry carrying the earlier time it was submitted.
import {afterEach, expect, it} from 'vitest';
import {mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compactBoundariesSince, compactEvidenceSince} from '../src/domain/compact-transcript-evidence.js';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, {recursive: true, force: true}); });
const iso = (ms: number) => new Date(ms).toISOString();
const T0 = Date.parse('2026-12-16T14:53:07.811Z');
const S = 'conversation-one';
const assistant = (ms: number, sessionId = S) => JSON.stringify({type: 'assistant', message: {role: 'assistant', content: [{type: 'text', text: 'working'}]}, timestamp: iso(ms), sessionId});
const command = (ms: number, sessionId = S) => JSON.stringify({type: 'user', message: {role: 'user', content: '<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>'}, timestamp: iso(ms), sessionId});
const boundary = (ms: number, sessionId = S, trigger = 'manual') => JSON.stringify({parentUuid: null, isSidechain: false, type: 'system', subtype: 'compact_boundary', content: 'Conversation compacted', level: 'info', compactMetadata: {trigger, preTokens: 600000, postTokens: 14000, durationMs: 84244}, timestamp: iso(ms), sessionId});
const mention = (ms: number) => JSON.stringify({type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 't', content: 'ran /compact earlier\n<command-name>/compact</command-name>'}]}, timestamp: iso(ms), sessionId: S});
function transcript(...lines: string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'compact-evidence-')); dirs.push(dir);
  const file = join(dir, `${S}.jsonl`); writeFileSync(file, lines.join('\n') + '\n'); return file;
}
const since = (file: string | null, opts: {maxBytes?: number; sessionId?: string | null} = {}) => compactEvidenceSince(file, T0, {sessionId: S, ...opts});

it('this attempt\'s compaction, in the order Claude Code writes it (boundary, then the earlier-stamped command): compacted at the boundary', () => {
  const file = transcript(assistant(T0 - 60_000), boundary(T0 + 90_000), command(T0 + 5_000), assistant(T0 + 100_000));
  expect(since(file)).toEqual({state: 'compacted', observedAt: T0 + 90_000});
});

it('the command after the write and no boundary after it: ran_without_boundary at the command time, which releases nothing by itself', () => {
  const file = transcript(assistant(T0 - 60_000), command(T0 + 5_000), assistant(T0 + 60_000), assistant(T0 + 600_000));
  expect(since(file)).toEqual({state: 'ran_without_boundary', observedAt: T0 + 5_000});
});

it('neither yet, read back past the write: not_run (queued, or still running)', () => {
  const file = transcript(assistant(T0 - 60_000), assistant(T0 + 60_000));
  expect(since(file)).toEqual({state: 'not_run'});
});

it('a boundary and command from before the write are not this compaction', () => {
  const file = transcript(command(T0 - 600_000), boundary(T0 - 500_000), assistant(T0 + 60_000));
  expect(since(file)).toEqual({state: 'not_run'});
});

it('a manual boundary after the write with no command of this attempt is not this compaction', () => {
  const file = transcript(command(T0 - 30_000), assistant(T0 - 20_000), boundary(T0 + 60_000));
  expect(since(file)).toEqual({state: 'not_run'});
});

it('Claude Code\'s own automatic compaction is not this attempt\'s', () => {
  expect(since(transcript(assistant(T0 - 60_000), boundary(T0 + 60_000, S, 'auto')))).toEqual({state: 'not_run'});
  expect(since(transcript(assistant(T0 - 60_000), boundary(T0 + 60_000, S, 'auto'), command(T0 + 5_000)))).toEqual({state: 'ran_without_boundary', observedAt: T0 + 5_000});
});

it('entries of another conversation are not this one\'s, in the same file or as the whole file', () => {
  const mixed = transcript(assistant(T0 - 60_000), boundary(T0 + 90_000, 'conversation-two'), command(T0 + 5_000, 'conversation-two'));
  expect(since(mixed)).toEqual({state: 'not_run'});
  const other = transcript(assistant(T0 - 60_000, 'conversation-two'), boundary(T0 + 90_000, 'conversation-two'), command(T0 + 5_000, 'conversation-two'));
  expect(since(other).state).toBe('unknown');
});

it('a file replaced or cut after the write (this conversation\'s entries start after it) is unknown, even with a pair in it', () => {
  const file = transcript(boundary(T0 + 90_000), command(T0 + 5_000), assistant(T0 + 100_000));
  expect(since(file).state).toBe('unknown');
});

it('a second /compact after this attempt\'s compaction doesn\'t undo it: compacted at its boundary', () => {
  const file = transcript(assistant(T0 - 60_000), boundary(T0 + 80_000), command(T0 + 1_000), command(T0 + 300_000));
  expect(since(file)).toEqual({state: 'compacted', observedAt: T0 + 80_000});
});

it('a partial tail that does not reach back to the write is unknown, never not_run or compacted', () => {
  const pad = Array.from({length: 400}, (_, i) => assistant(T0 + 1_000 + i));
  const file = transcript(assistant(T0 - 60_000), ...pad, boundary(T0 + 90_000), command(T0 + 5_000));
  expect(since(file, {maxBytes: 4_000}).state).toBe('unknown');
});

it('a tool result that mentions /compact is not the command', () => {
  const file = transcript(assistant(T0 - 60_000), mention(T0 + 5_000), assistant(T0 + 60_000));
  expect(since(file)).toEqual({state: 'not_run'});
});

it('no transcript, a file that cannot be read, or no conversation id is unknown', () => {
  expect(since(null).state).toBe('unknown');
  expect(since(join(tmpdir(), 'no-such-session.jsonl')).state).toBe('unknown');
  expect(since(transcript(assistant(T0 - 60_000), boundary(T0 + 90_000), command(T0 + 5_000)), {sessionId: null}).state).toBe('unknown');
});

it('a malformed line is skipped, not fatal', () => {
  const file = transcript(assistant(T0 - 60_000), '{not json', boundary(T0 + 95_000), command(T0 + 5_000));
  expect(since(file)).toEqual({state: 'compacted', observedAt: T0 + 95_000});
});

// Multi-GB transcripts: the read goes back in chunks until it reaches the /compact write, up to its cap, so a compaction
// followed by a long stretch of output, or by one very long line (a large tool result), is still found. A read that can't
// reach back within the cap stays unknown.
const bulk = (ms: number, bytes: number) => JSON.stringify({type: 'user', message: {role: 'user', content: [{type: 'tool_result', tool_use_id: 'big', content: 'x'.repeat(bytes)}]}, timestamp: iso(ms), sessionId: S});

it('a compaction followed by more output than one chunk holds is found: compacted, not unknown', () => {
  const later = Array.from({length: 12}, (_, i) => bulk(T0 + 100_000 + i, 1024 * 1024));
  const file = transcript(assistant(T0 - 60_000), boundary(T0 + 90_000), command(T0 + 5_000), ...later);
  expect(since(file)).toEqual({state: 'compacted', observedAt: T0 + 90_000});
});

it('one line longer than a chunk between the write and the boundary is read whole: compacted', () => {
  const file = transcript(assistant(T0 - 60_000), bulk(T0 + 2_000, 20 * 1024 * 1024), boundary(T0 + 90_000), command(T0 + 5_000));
  expect(since(file)).toEqual({state: 'compacted', observedAt: T0 + 90_000});
});

it('a long stretch with no boundary that reaches back to the write: not_run', () => {
  const later = Array.from({length: 12}, (_, i) => bulk(T0 + 100_000 + i, 1024 * 1024));
  const file = transcript(assistant(T0 - 60_000), ...later);
  expect(since(file)).toEqual({state: 'not_run'});
});

it('a stretch longer than the cap stays unknown', () => {
  const later = Array.from({length: 12}, (_, i) => bulk(T0 + 100_000 + i, 1024 * 1024));
  const file = transcript(assistant(T0 - 60_000), boundary(T0 + 90_000), command(T0 + 5_000), ...later);
  expect(since(file, {maxBytes: 6 * 1024 * 1024}).state).toBe('unknown');
});

it('compactBoundariesSince lists every compaction of this conversation after a time, manual and automatic', () => {
  const file = transcript(assistant(T0 - 60_000), boundary(T0 - 30_000), boundary(T0 + 90_000), command(T0 + 5_000),
    assistant(T0 + 200_000), boundary(T0 + 600_000, S, 'auto'), boundary(T0 + 700_000, 'conversation-two'), boundary(T0 + 900_000, S, 'auto'));
  expect(compactBoundariesSince(file, T0, {sessionId: S})).toEqual({state: 'read', boundaries: [
    {at: T0 + 90_000, trigger: 'manual'}, {at: T0 + 600_000, trigger: 'auto'}, {at: T0 + 900_000, trigger: 'auto'}]});
});

it('compactBoundariesSince is unknown, never a count, when the read does not reach back or the file cannot be read', () => {
  const later = Array.from({length: 12}, (_, i) => bulk(T0 + 100_000 + i, 1024 * 1024));
  const file = transcript(assistant(T0 - 60_000), boundary(T0 + 90_000), ...later);
  expect(compactBoundariesSince(file, T0, {sessionId: S, maxBytes: 6 * 1024 * 1024}).state).toBe('unknown');
  expect(compactBoundariesSince(join(tmpdir(), 'no-such-session.jsonl'), T0, {sessionId: S}).state).toBe('unknown');
  expect(compactBoundariesSince(file, T0, {sessionId: null}).state).toBe('unknown');
});

it('a command stamped exactly at the write, with its boundary across a read chunk\'s edge: the read goes on to the boundary', () => {
  const CHUNK = 4 * 1024 * 1024;
  const b = boundary(T0 + 90_000), c = command(T0);
  const filler = (bytes: number) => {
    const bare = JSON.stringify({type: 'assistant', pad: '', timestamp: iso(T0 + 100_000), sessionId: S});
    return JSON.stringify({type: 'assistant', pad: 'x'.repeat(bytes - bare.length), timestamp: iso(T0 + 100_000), sessionId: S});
  };
  // The last chunk starts in the middle of the boundary's line: it holds the command and what follows, nothing older.
  const tail = filler(CHUNK - Math.floor(b.length / 2) - (c.length + 1) - 1);
  const file = transcript(assistant(T0 - 60_000), b, c, tail);
  expect(since(file)).toEqual({state: 'compacted', observedAt: T0 + 90_000});
});

it('the same chunk edge at the byte cap: a command stamped exactly at the write can\'t show the read is complete, so it reads unknown', () => {
  const CHUNK = 4 * 1024 * 1024;
  const b = boundary(T0 + 90_000), c = command(T0);
  const filler = (bytes: number) => {
    const bare = JSON.stringify({type: 'assistant', pad: '', timestamp: iso(T0 + 100_000), sessionId: S});
    return JSON.stringify({type: 'assistant', pad: 'x'.repeat(bytes - bare.length), timestamp: iso(T0 + 100_000), sessionId: S});
  };
  const tail = filler(CHUNK - Math.floor(b.length / 2) - (c.length + 1) - 1);
  const file = transcript(assistant(T0 - 60_000), b, c, tail);
  expect(since(file, {maxBytes: CHUNK}).state).toBe('unknown');
  expect(compactBoundariesSince(file, T0, {sessionId: S, maxBytes: CHUNK})).toMatchObject({state: 'unknown'});
  // Read from the file's start, an entry at the write's own time is as far back as there is.
  expect(since(transcript(command(T0), assistant(T0 + 60_000)), {maxBytes: CHUNK})).toMatchObject({state: 'ran_without_boundary'});
});
