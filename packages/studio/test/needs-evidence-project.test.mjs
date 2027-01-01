// A decision's evidenceRef is project-relative ('missions/zines/…/next-design-proposal.md'),
// and Needs you read it as '(not available)' though the file exists. The card now resolves it inside the item's project folder, which the
// server names on demand (GET /api/places/needs/project-base?project=<id>: the project's project.yaml as a Files reference).
import test from 'node:test'; import assert from 'node:assert/strict'; import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path';
import { handle as needs } from '../server/places/needs.mjs'; import { _closeStores, _resetAgents } from '../server/places/lib/context.mjs';
import { projectDirOf } from '../server/places/work.mjs'; import { resolveFileReference } from '../server/file-reference.mjs';
const dirs = []; test.afterEach(() => { _closeStores(); _resetAgents(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const yaml = (id) => `apiVersion: openrig.project/v0alpha1\nschema: openrig.project/v0alpha1\nmetadata:\n  id: ${id}\n`;
function world() {
  const x = fs.mkdtempSync(path.join(os.tmpdir(), 'evproj-')); dirs.push(x);
  const proj = path.join(x, 'northwind'); fs.mkdirSync(path.join(proj, 'missions/zines/slices/01-product-research'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'project.yaml'), yaml('northwind'));
  fs.writeFileSync(path.join(proj, 'missions/zines/slices/01-product-research/next-design-proposal.md'), '# Proposal\n');
  return { x, proj };
}
const call = async (x, project, viewer = { owner: true, entityId: 'sam' }, rel = null) => {
  const d = async () => ({ status: 404, body: null }); let body;
  await needs({ method: 'GET', url: `http://x/api/places/needs/project-base?project=${encodeURIComponent(project)}${rel == null ? '' : `&path=${encodeURIComponent(rel)}`}` }, {}, { path: 'project-base', viewer, daemon: d,
    cfg: { daemon: `http://f-${path.basename(x)}`, dataDir: path.join(x, 'data'), daemonId: 'd-ev', roots: { work: x } }, json: (_r, _s, b) => { body = b; return true; } });
  return body;
};
test('the project folder by its recorded id; a project-relative evidence path then resolves inside it', async () => {
  const { x } = world();
  const r = await call(x, 'northwind');
  assert.deepEqual(r, { ok: true, file: { root: 'work', path: 'northwind/project.yaml' } });
  // The card's markdown resolves the evidence relative to that file's folder (the shell's file reference rule).
  assert.deepEqual(resolveFileReference({ work: x }, 'missions/zines/slices/01-product-research/next-design-proposal.md', { root: r.file.root, path: r.file.path }),
    { root: 'work', path: 'northwind/missions/zines/slices/01-product-research/next-design-proposal.md' });
  assert.equal((await call(x, 'nope')).ok, false, 'an unknown project names no folder');
  assert.equal((await call(x, '../etc')).ok, false, 'not an id');
});
test('two folders claiming one id: no folder (never a guess); a read needs no person', async () => {
  const { x } = world();
  const twin = path.join(x, 'copy'); fs.mkdirSync(twin); fs.writeFileSync(path.join(twin, 'project.yaml'), yaml('northwind'));
  assert.equal(await projectDirOf({ work: x }, 'northwind'), null);
  // Reading where a project's files are is a read: anyone admitted, a pick or none, gets the answer (never "Pick your name first").
  fs.mkdirSync(path.join(x, 'southwind')); fs.writeFileSync(path.join(x, 'southwind/project.yaml'), yaml('southwind'));
  assert.deepEqual(await call(x, 'southwind', { owner: false }), { ok: true, file: { root: 'work', path: 'southwind/project.yaml' } });
});

// the project folder first, then the old root rule. A root-relative path that opened before (not in the project) gets no base,
// so the card keeps today's link; a path that leaves the project gets none either.
test('with ?path=, a base only when that file is in the project; otherwise the root rule stands', async () => {
  const { x } = world();
  fs.mkdirSync(path.join(x, 'team-rig/missions/m'), { recursive: true }); fs.writeFileSync(path.join(x, 'team-rig/missions/m/PROOF.md'), '# Proof\n');
  const inProj = await call(x, 'northwind', undefined, 'missions/zines/slices/01-product-research/next-design-proposal.md');
  assert.deepEqual(inProj, { ok: true, file: { root: 'work', path: 'northwind/project.yaml' } });
  assert.equal((await call(x, 'northwind', undefined, 'team-rig/missions/m/PROOF.md')).ok, false, 'root-relative: no base, today\'s link');
  assert.deepEqual(resolveFileReference({ work: x }, 'team-rig/missions/m/PROOF.md'), { root: 'work', path: 'team-rig/missions/m/PROOF.md' }, 'which the root rule opens');
  assert.equal((await call(x, 'northwind', undefined, '../team-rig/missions/m/PROOF.md')).ok, false, 'leaving the project: no base');
  assert.equal((await call(x, 'northwind', undefined, 'missions/none.md')).ok, false, 'missing in the project: no base');
});

test('with ?path=, valid ..-prefixed files and folders inside the project resolve while outside escapes stay rejected', async () => {
  const { x, proj } = world();
  fs.writeFileSync(path.join(proj, '..notes.md'), '# Dotdot note\n');
  fs.mkdirSync(path.join(proj, '..docs'), { recursive: true });
  fs.writeFileSync(path.join(proj, '..docs', 'proposal.md'), '# Dotdot folder proposal\n');
  fs.writeFileSync(path.join(x, '..outside.md'), '# Outside project\n');
  fs.mkdirSync(path.join(x, 'northwind-other'), { recursive: true });
  fs.writeFileSync(path.join(x, 'northwind-other', 'secret.md'), '# Sibling project\n');

  assert.deepEqual(await call(x, 'northwind', undefined, '..notes.md'), { ok: true, file: { root: 'work', path: 'northwind/project.yaml' } });
  assert.deepEqual(await call(x, 'northwind', undefined, '..docs/proposal.md'), { ok: true, file: { root: 'work', path: 'northwind/project.yaml' } });
  assert.deepEqual(resolveFileReference({ work: x }, '..notes.md', { root: 'work', path: 'northwind/project.yaml' }), { root: 'work', path: 'northwind/..notes.md' });
  assert.equal((await call(x, 'northwind', undefined, '../..outside.md')).ok, false, 'parent ..outside file stays rejected');
  assert.equal((await call(x, 'northwind', undefined, '../northwind-other/secret.md')).ok, false, 'sibling prefix project stays rejected');
});
