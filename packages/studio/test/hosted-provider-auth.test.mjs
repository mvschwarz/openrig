import test from 'node:test';
import assert from 'node:assert/strict';
import { aboutOf } from '../server/host.mjs';
import { agentOf } from '../server/places/machines.mjs';

// Native retained Core inventories from two test machines.
test('home and remote agree that a ready lead with a provider auth error waits for sign-in', () => {
  for (const [runtime, app] of [['claude-code', 'claude'], ['codex', 'codex']]) {
    const node = { canonicalSessionName: 'workshop-lead@hosted', runtime, sessionStatus: 'running',
      startupStatus: 'ready', needsAttention: true, activityState: { display: 'idle' },
      agentActivity: { state: 'unknown', reason: 'provider_auth_error' } };
    const own = aboutOf(node), remote = agentOf(node, 'second');
    for (const projected of [own, remote]) {
      assert.deepEqual([projected.activity, projected.needsInput, projected.signinNeeded], ['needs-input', 'sign_in', app]);
    }
    const cleared = aboutOf({ ...node, needsAttention: false });
    assert.deepEqual([cleared.activity, cleared.signinNeeded], ['idle', null]);
  }
});
