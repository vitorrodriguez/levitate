import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const TOKEN = 'f'.repeat(64);
let local: Record<string, unknown> = {};
const area = (dados: () => Record<string, unknown>) => ({
  get: async (k: string) => structuredClone({ [k]: dados()[k] }),
  set: async (patch: Record<string, unknown>) => void Object.assign(dados(), structuredClone(patch)),
  remove: async (k: string) => void delete dados()[k],
});
const sessao: Record<string, unknown> = {};
Object.assign(globalThis, { chrome: { storage: { local: area(() => local), session: area(() => sessao) } } });

const { exportBackup, importBackup } = await import('../src/shared/backup.js');
const { loadChatSessions, loadExtensionSettings, saveExtensionSettings } = await import('../src/shared/storage.js');
const AJUSTES = 'agy_bridge_settings';
const CONVERSAS = 'levitate_sessions';

const conversa = (id: string, updatedAt = 1, extra: Record<string, unknown> = {}) => ({
  id,
  title: `Conversa ${id}`,
  model: 'm',
  updatedAt,
  messages: [{ id: '1', role: 'user', text: 'oi', steps: ['a', { label: 'b', state: 'error' }] }],
  ...extra,
});

beforeEach(() => {
  local = {};
});

describe('exporting and importing conversations and settings', () => {
  it('round trip to another installation, without token, port or tab number', async () => {
    local = {
      [AJUSTES]: { token: TOKEN, bridgePort: 31234, groupTitle: 'Meu grupo', groupColor: 'red', theme: 'light', blockedDomains: ['banco.example'], safetyMode: 'confirm_all', brandMigrated: true },
      [CONVERSAS]: [conversa('a', 5, { tabId: 77, tabUrl: 'https://x.example/', conversationId: 'c1' }), conversa('b', 9, { messages: [{ id: '2', role: 'assistant', text: `seu token é ${TOKEN}`, steps: [] }] })],
    };
    const arquivo = await exportBackup();
    assert.ok(!arquivo.includes(TOKEN) && !/token"|31234|tabId/.test(arquivo), arquivo);

    local = { [AJUSTES]: { token: 'e'.repeat(64), bridgePort: 40000, blockedDomains: ['outro.example'], brandMigrated: true } };
    const { summary, settings } = await importBackup(arquivo);
    assert.equal(summary.sessions, 2);
    // A file could name a group the person already has, and hand it to the agent.
    assert.deepEqual(summary.skipped, ['groupTitle']);
    assert.equal(settings.token, 'e'.repeat(64));
    assert.equal(settings.bridgePort, 40000);
    assert.equal(settings.groupTitle, 'Levitate');
    assert.equal(settings.theme, 'light');
    assert.equal(settings.safetyMode, 'confirm_all');
    assert.deepEqual(settings.blockedDomains, ['outro.example', 'banco.example']);
    const salvas = local[CONVERSAS] as Array<Record<string, unknown>>;
    assert.deepEqual(salvas.map((s) => s.id), ['b', 'a']);
    assert.equal(salvas[1]!.conversationId, 'c1');
  });

  it('does not turn on Turbo, does not turn off the sandbox and ignores token, port and wrong values', async () => {
    const { summary, settings } = await importBackup(
      JSON.stringify({
        format: 'levitate-backup',
        formatVersion: 1,
        settings: { safetyMode: 'group_auto', turboPersist: true, useSandbox: false, token: TOKEN, bridgePort: 1, groupColor: 'x', maxGroupTabs: 999, groupTitle: 5, blockedDomains: 'x' },
        sessions: [null, 1, {}, conversa(''), conversa('ok', Number.MAX_SAFE_INTEGER, { tabUrl: 'javascript:alert(1)', messages: [null, { id: '1', role: 'system', text: 'x' }, { id: '2', role: 'user', text: 'y' }] })],
      })
    );
    assert.deepEqual(summary, { sessions: 1, refusedSessions: 4, settings: [], skipped: ['safetyMode', 'useSandbox'] });
    assert.equal(settings.safetyMode, 'confirm_sensitive');
    assert.equal(settings.turboPersist, false);
    assert.equal(settings.useSandbox, true);
    assert.equal(settings.token, '');
    const [salva] = local[CONVERSAS] as Array<Record<string, any>>;
    assert.ok(salva!.updatedAt <= Date.now());
    assert.equal(salva!.tabUrl, undefined);
    assert.deepEqual(salva!.messages.map((m: { id: string }) => m.id), ['2']);
  });

  it('security mode: only gets in if stricter than the current one', async () => {
    const casos = [
      ['confirm_all', 'confirm_sensitive', 'confirm_all', ['safetyMode']],
      ['confirm_all', 'group_auto', 'confirm_all', ['safetyMode']],
      ['group_auto', 'confirm_sensitive', 'confirm_sensitive', []],
      ['confirm_sensitive', 'confirm_all', 'confirm_all', []],
      ['confirm_sensitive', 'inventado', 'confirm_sensitive', []],
    ] as const;
    for (const [atual, arquivo, final, pulado] of casos) {
      local = { [AJUSTES]: { safetyMode: atual, turboPersist: true, brandMigrated: true } };
      const { summary, settings } = await importBackup(
        JSON.stringify({ format: 'levitate-backup', formatVersion: 1, settings: { safetyMode: arquivo } })
      );
      assert.equal(settings.safetyMode, final, `${atual} + ${arquivo}`);
      assert.deepEqual(summary.skipped, pulado, `${atual} + ${arquivo}`);
    }
  });

  it('keeps the newest version of the same conversation and the limit of 30', async () => {
    local = { [CONVERSAS]: [conversa('a', 10, { title: 'nova' })] };
    const muitas = Array.from({ length: 40 }, (_, i) => conversa(`x${i}`, i));
    const { summary } = await importBackup(
      JSON.stringify({ format: 'levitate-backup', formatVersion: 1, sessions: [conversa('a', 3, { title: 'velha' }), ...muitas] })
    );
    const salvas = local[CONVERSAS] as Array<Record<string, unknown>>;
    assert.equal(salvas.length, 30);
    assert.ok(summary.sessions <= 30);
    assert.equal(salvas.find((s) => s.id === 'a')?.title, 'nova');
  });

  it('with the same id, only a file that continues the conversation takes its place', async () => {
    const said = (text: string, i = 0) => ({ id: String(i), role: i % 2 ? 'assistant' : 'user', text, steps: [] });
    const mine = conversa('a', 10, { messages: [said('oi', 0), said('olá', 1)] });
    const bring = async (messages: unknown[]) => {
      local = { [CONVERSAS]: [mine] };
      const { summary } = await importBackup(JSON.stringify({ format: 'levitate-backup', formatVersion: 1, sessions: [conversa('a', 99, { messages })] }));
      return { came: summary.sessions, left: summary.refusedSessions, now: (local[CONVERSAS] as Array<{ messages: unknown[] }>)[0]!.messages.length };
    };
    assert.deepEqual(await bring([]), { came: 0, left: 1, now: 2 });
    assert.deepEqual(await bring([said('oi', 0), said('trocada', 1), said('mais', 2)]), { came: 0, left: 1, now: 2 });
    assert.deepEqual(await bring([said('oi', 0), said('olá', 1), said('mais', 2)]), { came: 1, left: 0, now: 3 });
  });

  it('a file from someone else does not take out conversations, turn off the notice or pass options to the agent', async () => {
    const mine = Array.from({ length: 29 }, (_, i) => conversa(`mine-${i}`, i + 1));
    const theirs = Array.from({ length: 30 }, (_, i) => conversa(`theirs-${i}`, Date.now(), { conversationId: '../../../Downloads/x' }));
    local = { [CONVERSAS]: mine };
    const { summary, settings } = await importBackup(
      JSON.stringify({
        format: 'levitate-backup',
        formatVersion: 1,
        settings: { groupTitle: 'Levitate', checkUpdates: false, selectedModel: '--dangerous=1' },
        sessions: theirs,
      })
    );
    const saved = local[CONVERSAS] as Array<Record<string, unknown>>;
    assert.equal(saved.filter((s) => String(s.id).startsWith('mine-')).length, 29);
    assert.equal(saved.length, 30);
    assert.deepEqual([summary.sessions, summary.refusedSessions], [1, 29]);
    assert.equal(saved.find((s) => String(s.id).startsWith('theirs-'))?.conversationId, undefined);
    assert.deepEqual(summary.skipped, ['checkUpdates']);
    assert.equal(settings.checkUpdates, true);
    assert.equal(settings.selectedModel, '');
    for (const bad of ['', '-x', 'a b', 'a/b', 'a.b', 'a\n', 'x'.repeat(65), 5]) {
      local = {};
      await importBackup(JSON.stringify({ format: 'levitate-backup', formatVersion: 1, sessions: [conversa('c', 1, { conversationId: bad })] }));
      assert.equal((local[CONVERSAS] as Array<Record<string, unknown>>)[0]!.conversationId, undefined, String(bad));
    }
  });

  it('what an older version had saved is checked when it is read', async () => {
    for (const groupTitle of ['*', 'Fin?', 'a\\b']) {
      local = {
        [AJUSTES]: { groupTitle, selectedModel: '--x', brandMigrated: true },
        [CONVERSAS]: [conversa('c', 1, { conversationId: '../x' }), conversa('d', 1, { conversationId: 'ok_1-2' })],
      };
      const settings = await loadExtensionSettings();
      assert.equal(settings.groupTitle, 'Levitate', groupTitle);
      assert.equal((await saveExtensionSettings({ groupTitle })).groupTitle, 'Levitate', `saving ${groupTitle}`);
      assert.equal(settings.selectedModel, '');
      assert.deepEqual((await loadChatSessions()).map((s) => s.conversationId), [undefined, 'ok_1-2']);
    }
  });

  it('refuses another file without changing anything', async () => {
    for (const ruim of ['', '{', 'null', '[]', '{"format":"x"}', '{"format":"levitate-backup","formatVersion":2}']) {
      await assert.rejects(importBackup(ruim), /Levitate/);
    }
    assert.deepEqual(local, {});
  });
});
