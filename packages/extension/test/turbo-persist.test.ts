import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadExtensionSettings, resolveTurbo, saveExtensionSettings } from '../src/shared/storage.js';

const local = new Map<string, unknown>();
const sessao = new Map<string, unknown>();
const area = (m: Map<string, unknown>) => ({
  get: async (k: string) => (m.has(k) ? { [k]: structuredClone(m.get(k)) } : {}),
  set: async (o: Record<string, unknown>) => {
    for (const [k, v] of Object.entries(o)) m.set(k, structuredClone(v));
  },
  remove: async (k: string) => {
    m.delete(k);
  },
});
(globalThis as Record<string, unknown>).chrome = { storage: { local: area(local), session: area(sessao) } };
const fecharChrome = () => sessao.clear();
const gravadoPelaVersaoAntiga = (safetyMode: string) =>
  local.set('agy_bridge_settings', { safetyMode, token: 't', groupTitle: 'Levitate', brandMigrated: true });

describe('S11: turboPersist', () => {
  beforeEach(() => {
    local.clear();
    sessao.clear();
  });

  it('new installation: Turbo lasts until Chrome closes', async () => {
    assert.equal((await loadExtensionSettings()).safetyMode, 'confirm_sensitive');
    await saveExtensionSettings({ safetyMode: 'group_auto' });
    assert.equal((await loadExtensionSettings()).safetyMode, 'group_auto');
    fecharChrome();
    const depois = await loadExtensionSettings();
    assert.equal(depois.safetyMode, 'confirm_sensitive');
    assert.equal(depois.turboPersist, false, 'turning Turbo on must not look like an old installation');
  });

  it('follow the tab in use: off by default, and only `true` turns it on', async () => {
    assert.equal((await loadExtensionSettings()).followActiveTab, false);
    await saveExtensionSettings({ followActiveTab: true });
    fecharChrome();
    assert.equal((await loadExtensionSettings()).followActiveTab, true);
    local.set('agy_bridge_settings', { followActiveTab: 'sim', brandMigrated: true });
    assert.equal((await loadExtensionSettings()).followActiveTab, false);
  });

  it('new installation with "keep on": stays', async () => {
    await saveExtensionSettings({ safetyMode: 'group_auto', turboPersist: true });
    fecharChrome();
    assert.equal((await loadExtensionSettings()).safetyMode, 'group_auto');
  });

  it('whoever already used Turbo notices no difference, not even after saving another setting', async () => {
    gravadoPelaVersaoAntiga('group_auto');
    const s = await loadExtensionSettings();
    assert.deepEqual([s.safetyMode, s.turboPersist], ['group_auto', true]);
    await saveExtensionSettings({ selectedModel: 'x' });
    fecharChrome();
    assert.equal((await loadExtensionSettings()).safetyMode, 'group_auto');
  });

  it('whoever did not use Turbo migrates with the setting off', async () => {
    gravadoPelaVersaoAntiga('confirm_all');
    const s = await loadExtensionSettings();
    assert.deepEqual([s.safetyMode, s.turboPersist], ['confirm_all', false]);
  });

  it('regra pura', () => {
    assert.deepEqual(resolveTurbo({ safetyMode: 'group_auto', turboPersist: false }, true), {
      safetyMode: 'group_auto',
      turboPersist: false,
    });
    assert.deepEqual(resolveTurbo({ safetyMode: 'group_auto', turboPersist: false }, false), {
      safetyMode: 'confirm_sensitive',
      turboPersist: false,
    });
  });
});
