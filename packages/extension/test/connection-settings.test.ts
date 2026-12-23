import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { connectionPatchFromForm, needsReconnect } from '../src/shared/connection-settings.js';

const base = { bridgePort: 27841, token: 'aaa' };

describe('B1: saving settings only reconnects when the connection changed', () => {
  it('connected and no port or token change: does not drop the action in progress', () => {
    assert.equal(needsReconnect(base, { ...base }, 'connected'), false);
    assert.equal(needsReconnect(base, { ...base }, 'connecting'), false);
  });
  it('new port or token: reconnects', () => {
    assert.equal(needsReconnect(base, { ...base, bridgePort: 27842 }, 'connected'), true);
    assert.equal(needsReconnect(base, { ...base, token: 'bbb' }, 'connected'), true);
    assert.equal(needsReconnect(base, { ...base, token: 'bbb' }, 'connecting'), true);
  });
  it('connection down: tries again even without a change', () => {
    assert.equal(needsReconnect(base, { ...base }, 'disconnected'), true);
    assert.equal(needsReconnect(base, { ...base }, 'auth_error'), true);
  });
});

describe('B2: saving settings does not erase the paired token', () => {
  const form = { token: '', tokenEdited: false, port: '27841', portEdited: false, defaultPort: 27841 };
  it('an empty token field nobody edited does not go into the patch', () => {
    assert.deepEqual(connectionPatchFromForm(form), {});
  });
  it('an edited field goes in, without spaces; erasing on purpose also counts', () => {
    assert.deepEqual(connectionPatchFromForm({ ...form, token: ' abc ', tokenEdited: true }), { token: 'abc' });
    assert.deepEqual(connectionPatchFromForm({ ...form, tokenEdited: true }), { token: '' });
    assert.deepEqual(connectionPatchFromForm({ ...form, port: '27900', portEdited: true }), { bridgePort: 27900 });
    assert.deepEqual(connectionPatchFromForm({ ...form, port: 'x', portEdited: true }), { bridgePort: 27841 });
  });
});
