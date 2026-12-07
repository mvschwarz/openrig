// Pairing over an attempt when a person's edit lands at a late moment: after the grant replaced the file but before its marker, while a
// failed entry write is rolled back, and when the previous file can't be read after it was chosen. Deterministic orderings through a
// node:fs seam; all bytes are invented.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const seam = { file: '', registry: '', armed: false, reads: 0,
  mode: '' as '' | 'before-marker' | 'rollback-edit' | 'rollback-control' | 'second-read-unavailable' };
const old = 'invented-old-grant\n', grant = 'invented-next-grant\n', person = 'PERSON EDIT DURING ATTEMPT\n';
vi.mock('node:fs', async original => {
  const real = await original<typeof import('node:fs')>();
  return { ...real,
    readFileSync: (p: import('node:fs').PathOrFileDescriptor, ...args: unknown[]) => {
      if (String(p) === seam.file && seam.mode === 'second-read-unavailable' && ++seam.reads === 2) {
        throw Object.assign(new Error('injected unavailable previous-file read'), { code: 'EACCES' });
      }
      if (String(p) === seam.file && seam.mode === 'before-marker' && seam.armed) {
        seam.armed = false; real.writeFileSync(seam.file, person);
      }
      return (real.readFileSync as (...a: unknown[]) => unknown)(p, ...args);
    },
    renameSync: (from: import('node:fs').PathLike, to: import('node:fs').PathLike) => {
      if (String(to) === seam.registry && (seam.mode === 'rollback-edit' || seam.mode === 'rollback-control')) {
        if (seam.mode === 'rollback-edit') real.writeFileSync(seam.file, person);
        throw Object.assign(new Error('injected registry replacement failure'), { code: 'EIO' });
      }
      const result = real.renameSync(from, to);
      if (String(to) === seam.file && seam.mode === 'before-marker') seam.armed = true;
      return result;
    },
  };
});

const { ReverseAttempts } = await import('../src/domain/hosts/reverse-attempt.js');
const { ReverseChannelHub } = await import('../src/domain/hosts/reverse-channel.js');
const { addHostEntry } = await import('../src/domain/hosts/hosts-registry-writer.js');
const { loadHostRegistry } = await import('../src/domain/hosts/hosts-registry-reader.js');
const { pairedTokenFileOf } = await import('../src/domain/hosts/paired-token.js');
const { removePairingTokenFile } = await import('../../cli/src/host-registry.js');
let home = '';
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
function paired() {
  mkdirSync(join(home, 'secrets'));
  writeFileSync(seam.file, old, { mode: 0o600 });
  writeFileSync(seam.file + '.paired', sha(old) + '\n', { mode: 0o600 });
  expect(addHostEntry({ id: 'owned-fixture', transport: 'reverse', bearer_file: seam.file }, seam.registry).ok).toBe(true);
}
const attempts = () => new ReverseAttempts(new ReverseChannelHub(), { home: () => home, registryPath: () => seam.registry });
function run(at: InstanceType<typeof ReverseAttempts>, attempt: unknown) {
  (at as unknown as { store(a: unknown, token: string): void }).store(attempt, grant.trim());
}
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'qa-f1-owned-'));
  Object.assign(seam, { file: join(home, 'secrets/host-owned-fixture.token'), registry: join(home, 'hosts.yaml'), armed: false, reads: 0, mode: '' });
});
afterEach(() => {
  seam.mode = '';
  rmSync(home, { recursive: true, force: true });
});

describe('pairing over an attempt: a person edit at a late moment', () => {
  it('retains a person edit made after grant replacement instead of claiming it in the marker', () => {
    paired(); const at = attempts(), a = at.create('owned-fixture', 'fixture-home');
    seam.mode = 'before-marker'; run(at, a); seam.mode = '';
    const registry = loadHostRegistry(seam.registry);
    expect(registry.ok).toBe(true);
    const entry = registry.ok ? registry.registry.reverseHosts!.find(e => e.id === 'owned-fixture')! : { id: 'owned-fixture', bearer_file: seam.file };
    const owned = pairedTokenFileOf(entry, home);
    const beforeForget = existsSync(seam.file) ? readFileSync(seam.file, 'utf8') : null;
    const selected = entry.bearer_file;
    const selectedBytes = selected && existsSync(selected) ? readFileSync(selected, 'utf8') : null;
    const removed = removePairingTokenFile(entry, home);
    const afterForget = existsSync(seam.file) ? readFileSync(seam.file, 'utf8') : null;
    const actual = { status: a.status, selectedBeside: selected !== seam.file, selectedBytes, markerClaimsPersonEdit: owned === seam.file, beforeForget, removed: removed?.removed ?? false, afterForget };
    expect(actual).toMatchObject({ status: 'approved', selectedBeside: true, selectedBytes: grant, markerClaimsPersonEdit: false, beforeForget: person, removed: true, afterForget: person });
  });

  it('retains a person edit that arrived before a failed registry write is rolled back', () => {
    paired(); const at = attempts(), a = at.create('owned-fixture', 'fixture-home');
    seam.mode = 'rollback-edit'; run(at, a); seam.mode = '';
    const actual = { status: a.status, bytesAfter: readFileSync(seam.file, 'utf8') };
    expect(actual).toEqual({ status: 'failed', bytesAfter: person });
  });

  it('control: restores the old grant when the registry write fails and no person edit intervenes', () => {
    paired(); const at = attempts(), a = at.create('owned-fixture', 'fixture-home');
    seam.mode = 'rollback-control'; run(at, a); seam.mode = '';
    const actual = { status: a.status, bytesAfter: readFileSync(seam.file, 'utf8'), marker: readFileSync(seam.file + '.paired', 'utf8').trim(), leftovers: readdirSync(join(home, 'secrets')).filter(f => /\.(tmp|restore)$/.test(f)) };
    expect(actual).toEqual({ status: 'failed', bytesAfter: old, marker: sha(old), leftovers: [] });
  });

  it('delivers beside when the previously owned path becomes unreadable after selection', () => {
    paired(); const at = attempts(), a = at.create('owned-fixture', 'fixture-home');
    seam.mode = 'second-read-unavailable'; run(at, a); seam.mode = '';
    const registry = loadHostRegistry(seam.registry);
    const entry = registry.ok ? registry.registry.reverseHosts!.find(e => e.id === 'owned-fixture') : undefined;
    const actual = { status: a.status, why: a.why, oldBytes: readFileSync(seam.file, 'utf8'), besideSelected: !!entry?.bearer_file && entry.bearer_file !== seam.file };
    expect(actual).toMatchObject({ status: 'approved', oldBytes: old, besideSelected: true });
  });
});
