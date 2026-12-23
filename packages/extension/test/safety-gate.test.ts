import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SafetyGate, type ApprovalOutcome } from '../src/background/safety.js';
import type { ExtensionSettings } from '../src/shared/storage.js';

(globalThis as Record<string, unknown>).chrome = {
  action: { setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
};

describe('approval request', () => {
  it('no answer in two minutes counts as no', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const gate = new SafetyGate(() => {});
    const outcomes: ApprovalOutcome[] = [];
    void gate
      .checkAndAwaitApproval({
        tool: 'chrome_click',
        args: {},
        summary: 'Click "Pagar"',
        settings: { safetyMode: 'confirm_all' } as ExtensionSettings,
      })
      .then((o) => outcomes.push(o));
    const flush = () => new Promise((r) => setImmediate(r));

    t.mock.timers.tick(119_000);
    await flush();
    assert.equal(outcomes.length, 0);
    assert.equal(gate.getPendingRequests().length, 1);

    t.mock.timers.tick(1_000);
    await flush();
    assert.deepEqual(outcomes.map((o) => [o.approved, o.timedOut]), [[false, true]]);
    assert.equal(gate.getPendingRequests().length, 0, 'the expired request disappears from the panel');
  });
});
