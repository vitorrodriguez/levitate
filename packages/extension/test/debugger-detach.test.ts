import { before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const GROUP = 42;
const TAB = 7;
/** What Chrome itself knows. The extension keeps its own list, and the two must not disagree. */
const connected = new Set<number>();
let attachTakes = 0;
const listener = { addListener: () => {} };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

(globalThis as Record<string, unknown>).chrome = {
  tabGroups: { TAB_GROUP_ID_NONE: -1, onRemoved: listener, get: async (id: number) => ({ id }), query: async () => [{ id: GROUP, title: 'Levitate' }] },
  windows: { onRemoved: listener, onFocusChanged: listener, WINDOW_ID_NONE: -1, getAll: async () => [{ id: 1, focused: true }] },
  storage: {
    session: { get: async () => ({ agy_managed_group_id: GROUP }), set: async () => {}, remove: async () => {} },
    local: { get: async () => ({}), set: async () => {} },
  },
  tabs: {
    onActivated: listener,
    onRemoved: listener,
    get: async (id: number) => ({ id, url: 'https://shop.example/', groupId: GROUP, index: 0, windowId: 1, active: false }),
    query: async () => [],
  },
  debugger: {
    onEvent: listener,
    // Chrome calls it when someone else ends the connection, never when the extension itself does.
    onDetach: listener,
    attach: async ({ tabId }: { tabId: number }) => {
      if (connected.has(tabId)) throw new Error('Another debugger is already attached');
      connected.add(tabId);
      await wait(attachTakes);
    },
    detach: async ({ tabId }: { tabId: number }) => {
      if (!connected.delete(tabId)) throw new Error('Debugger is not attached');
    },
    getTargets: async () => {
      const targets = [...connected].map((tabId) => ({ tabId, attached: true }));
      await wait(attachTakes * 2);
      return targets;
    },
    sendCommand: async ({ tabId }: { tabId: number }) => {
      if (!connected.has(tabId)) throw new Error(`Debugger is not attached to the tab with id: ${tabId}.`);
      return {};
    },
  },
};

let cdp: typeof import('../src/background/debugger.js');
before(async () => {
  cdp = await import('../src/background/debugger.js');
});
const press = () => cdp.cdpPressKey(TAB, 'Tab');

describe('Stop: the next action on the same tab works', () => {
  beforeEach(async () => {
    attachTakes = 0;
    await cdp.detachAllDebuggers();
    connected.clear();
  });

  it('after a stop with the tab already connected', async () => {
    await press();
    await cdp.detachAllDebuggers();
    assert.equal(connected.size, 0);
    await press();
  });

  it('after a stop that fell while the tab was still connecting', async () => {
    attachTakes = 20;
    const stopped = press().catch(() => {});
    await wait(5);
    await cdp.detachAllDebuggers();
    await stopped;
    assert.equal(cdp.isDebuggerAttached(TAB), connected.has(TAB), 'the extension believes in a connection that is gone');
    await press();
  });

  it('a connection lost without notice costs one action, not all of them', async () => {
    await press();
    connected.clear();
    await assert.rejects(press(), /not attached/);
    await press();
  });
});
